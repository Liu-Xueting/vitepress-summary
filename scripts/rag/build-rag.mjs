// 构建站点 RAG 向量索引：
// 1. 解析 docs/**/*.md -> 清洗、分块
// 2. 调用 embedding API 生成向量（支持按 id 缓存增量）
// 3. 写出 rag/index.json + rag/vectors.f32.bin
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

// 本地开发时从 .env 读取密钥（CI 中通过环境变量注入）
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const DOCS_DIR = path.join(ROOT, 'docs');
const RAG_DIR = path.join(ROOT, 'rag');
const INDEX_FILE = path.join(RAG_DIR, 'index.json');
const VEC_FILE = path.join(RAG_DIR, 'vectors.f32.bin');

const HOST = 'https://liu-xueting.github.io';
const BASE = '/vitepress-summary/';
const DEFAULT_MODEL = 'qwen3.7-text-embedding-flash';
const DEFAULT_BASE_URL = 'https://maas.qianwenaiapi.com/compatible-mode/v1';
const DIM = 1024;
const MAX_CHUNK = 1200;      // 单块最大字符数
const OVERLAP = 100;         // 超长切块时的重叠字符
const MIN_CHUNK = 100;       // 低于此长度的块并入上一块
const MIN_TEXT = 60;         // 低于此长度的块直接丢弃（目录页之类的噪声）
const BATCH = 10;            // 每批调用条数
const CONCURRENCY = 3;       // 最大并发

// ---------- 命令行参数 ----------
const args = process.argv.slice(2);
const isDry = args.includes('--dry');
const isFull = args.includes('--full');
const modelArg = args.find((a) => a.startsWith('--model='));
const MODEL = modelArg ? modelArg.slice('--model='.length) : DEFAULT_MODEL;

if (!isDry && !process.env.QWEN_API_KEY) {
  console.error('错误：缺少环境变量 QWEN_API_KEY（--dry 模式无需密钥）');
  process.exit(1);
}

// ---------- 收集 markdown 文件 ----------
function collectMdFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '.vitepress' || entry.name === 'public' || entry.name === 'node_modules') continue;
      out.push(...collectMdFiles(full));
    } else if (entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

// docs/a/b.md -> 'a/b'；docs/a/b/index.md -> 'a/b/'
function fileToRoute(mdPath) {
  const rel = path.relative(DOCS_DIR, mdPath).replaceAll('\\', '/');
  if (rel.endsWith('/index.md')) return rel.slice(0, -'/index.md'.length) + '/';
  return rel.slice(0, -'.md'.length);
}

// ---------- 清洗 ----------
function cleanMarkdown(src) {
  let text = src;

  // 统一换行为 \n（否则 \r 残留会影响标题切分等正则）
  text = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');

  // 去掉 frontmatter（--- 包裹块）
  text = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');

  // 去掉文档演示用的 Vue 代码块
  text = text.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
  text = text.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
  text = text.replace(/^\s*import\s+.*from\s+['"].*['"]\s*;?\s*$/gm, '');

  // 删除 mermaid 代码块（无检索价值）
  text = text.replace(/```mermaid[\s\S]*?```/g, '');

  // 容器标记：删 ::: 类型行，标题并入正文
  text = text.replace(/:::\s*(tip|warning|danger|info|details|code-group|vue-repl)\s*(.*)/g,
    (_m, _type, title) => (title ? `[提示] ${title}` : ''));
  text = text.replace(/^:::\s*$/gm, '');

  // tabs 组件标记
  text = text.replace(/^:::\s*(code-group|vue-repl)[\s\S]*?^:::$/gm, '');
  text = text.replace(/^\s*@tab\s+.*$/gm, '');
  text = text.replace(/^\s*\[\[toc\]\]\s*$/gim, '');

  // 徽章组件标记（VitePress 常用 <Badge text="..." /> 之类）
  text = text.replace(/<Badge[^>]*\/>/gi, '');
  text = text.replace(/<(badge|Version|Deprecated)[^>]*\/?>/gi, '');

  // 图片：只保留 alt 文本
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');

  // HTML 标签：去掉标签但保留内部文字
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, '');

  // 代码块：mermaid 已删，其余改成 「代码：」 前缀 + 内容
  text = text.replace(/```(\w*)[^\n]*\n([\s\S]*?)```/g, (_m, lang, code) => {
    const tag = lang ? `（${lang}）` : '';
    return `代码${tag}：\n${code}`.trimEnd();
  });

  // 行内代码 / 链接
  text = text.replace(/`([^`]+)`/g, '$1');
  text = text.replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1');

  // 清理多余空行
  text = text.replace(/[ \t]+$/gm, '');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

// ---------- 解析标题与页面名 ----------
function parseMeta(src) {
  const titleFm = src.match(/^---[\s\S]*?^title:\s*(?:"([^"]*)"|'([^']*)'|(\S+))/m);
  const fmTitle = titleFm ? (titleFm[1] || titleFm[2] || titleFm[3]) : null;
  const h1 = src.match(/^#\s+(.+)$/m);
  return { fmTitle: fmTitle && fmTitle.trim(), h1Title: h1 ? h1[1].trim() : null };
}

// ---------- 分块 ----------
// 按 ##/### 标题切块，单块超长按段落再切（带重叠）
function chunkContent(text) {
  const lines = text.split('\n');
  const sections = []; // { heading, body }
  let cur = { heading: '', body: [] };

  for (const line of lines) {
    const m = line.match(/^(#{2,3})\s+(.+)$/);
    if (m) {
      // 一级标题不算小节标题，跳过；##/### 开新块
      if (cur.body.join('').trim() || cur.heading) sections.push({ ...cur, body: cur.body.join('\n').trim() });
      cur = { heading: m[2].trim(), body: [] };
    } else if (/^#\s+/.test(line)) {
      continue; // 跳过一级标题行
    } else {
      cur.body.push(line);
    }
  }
  if (cur.body.join('').trim() || cur.heading) sections.push({ ...cur, body: cur.body.join('\n').trim() });

  const chunks = [];
  for (const sec of sections) {
    if (!sec.body) continue;
    if (sec.body.length <= MAX_CHUNK) {
      chunks.push({ heading: sec.heading, text: sec.body });
    } else {
      // 超长：先按段落切，单个段落仍超限时按行硬切，带 OVERLAP 重叠
      const paras = [];
      for (const p of sec.body.split(/\n\s*\n/)) {
        if (p.length <= MAX_CHUNK) {
          paras.push(p);
          continue;
        }
        // 超长段落（常见于长代码块）：按行累积硬切
        let piece = '';
        for (const line of p.split('\n')) {
          // 单行也超限时按字符切
          let rest = line;
          while (rest.length > MAX_CHUNK) {
            if (piece) {
              paras.push(piece);
              piece = '';
            }
            paras.push(rest.slice(0, MAX_CHUNK));
            rest = rest.slice(MAX_CHUNK);
          }
          if (piece && (piece + '\n' + rest).length > MAX_CHUNK) {
            paras.push(piece);
            piece = rest;
          } else {
            piece = piece ? piece + '\n' + rest : rest;
          }
        }
        if (piece.trim()) paras.push(piece);
      }
      let buf = '';
      for (const p of paras) {
        if (buf && (buf + '\n\n' + p).length > MAX_CHUNK) {
          chunks.push({ heading: sec.heading, text: buf.trim() });
          buf = buf.slice(-OVERLAP) + '\n\n' + p;
        } else {
          buf = buf ? buf + '\n\n' + p : p;
        }
      }
      if (buf.trim()) chunks.push({ heading: sec.heading, text: buf.trim() });
    }
  }

  // 过短块并入上一块（同文件相邻且同上级标题）
  const merged = [];
  for (const c of chunks) {
    const prev = merged[merged.length - 1];
    if (prev && prev.heading === c.heading && c.text.length < MIN_CHUNK) {
      prev.text = prev.text + '\n' + c.text;
    } else {
      merged.push({ ...c });
    }
  }
  // 纯空白块和过短的目录型噪声丢弃
  return merged.filter((c) => c.text.trim().length >= MIN_TEXT);
}

// ---------- 主流程 ----------
const files = collectMdFiles(DOCS_DIR).sort();
const chunks = []; // { id, file, url, pageTitle, heading, text }

for (const f of files) {
  const raw = fs.readFileSync(f, 'utf8');
  const { fmTitle, h1Title } = parseMeta(raw);
  const baseName = path.basename(f, '.md');
  const pageTitle = fmTitle || h1Title || baseName;
  const route = fileToRoute(f);
  const url = HOST + BASE + route;
  const relFile = path.relative(DOCS_DIR, f).split(path.sep).join('/');
  const cleaned = cleanMarkdown(raw);
  for (const c of chunkContent(cleaned)) {
    const id = crypto.createHash('sha1').update(c.text).digest('hex').slice(0, 16);
    chunks.push({ id, file: relFile, url, pageTitle, heading: c.heading, text: c.text });
  }
}

// 统计信息
const lens = chunks.map((c) => c.text.length);
const totalChars = lens.reduce((a, b) => a + b, 0);
console.log(`文件数: ${files.length}`);
console.log(`块数: ${chunks.length}`);
console.log(`平均块长: ${lens.length ? Math.round(totalChars / lens.length) : 0} 字符`);
console.log(`最大块长: ${lens.length ? Math.max(...lens) : 0} 字符`);
console.log(`总字符数: ${totalChars}`);

if (isDry) {
  // 打印前 3 个块供人工检查
  console.log('--- 前 3 个块 ---');
  for (const c of chunks.slice(0, 3)) {
    console.log(JSON.stringify(c, null, 2));
  }
  process.exit(0);
}

// ---------- 向量获取（增量复用 + API 调用） ----------
function loadCache() {
  // 返回 id -> 向量数组 的映射；读旧 index.json + vectors.f32.bin 按旧顺序还原
  if (isFull || !fs.existsSync(INDEX_FILE) || !fs.existsSync(VEC_FILE)) return new Map();
  try {
    const old = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
    const dim = old.dim || DIM;
    const buf = fs.readFileSync(VEC_FILE);
    const vecs = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
    const map = new Map();
    old.chunks.forEach((c, i) => {
      if (c.id && vecs.length >= (i + 1) * dim) {
        map.set(c.id, Array.from(vecs.slice(i * dim, (i + 1) * dim)));
      }
    });
    console.log(`缓存复用：已有 ${map.size} 条向量`);
    return map;
  } catch (e) {
    console.warn('读取缓存失败，将全量重建：', e.message);
    return new Map();
  }
}

async function callEmbedding(batchTexts, apiKey) {
  // 单批调用，带 3 次指数退避重试
  const base = (process.env.QWEN_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  for (let attempt = 0; attempt <= 3; attempt++) {
    if (attempt > 0) {
      const wait = 1000 * 2 ** (attempt - 1); // 1s/2s/4s
      await new Promise((r) => setTimeout(r, wait));
      console.log(`重试第 ${attempt} 次（等待 ${wait}ms）`);
    }
    try {
      const res = await fetch(base + '/embeddings', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: MODEL, input: batchTexts }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      const json = await res.json();
      // 按 index 排序并校验维度
      const data = [...json.data].sort((a, b) => a.index - b.index);
      if (data.length !== batchTexts.length) throw new Error(`返回条数不匹配：${data.length} != ${batchTexts.length}`);
      return data.map((d) => {
        if (d.embedding.length !== DIM) throw new Error(`向量维度错误：${d.embedding.length} != ${DIM}`);
        return d.embedding;
      });
    } catch (e) {
      if (attempt === 3) throw new Error(`embedding 调用失败（已重试 3 次）：${e.message}`);
      console.warn(`批处理失败：${e.message}`);
    }
  }
}

function l2Normalize(vec) {
  // L2 归一化，后端直接点积算余弦
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm === 0) return vec;
  return vec.map((v) => v / norm);
}

const apiKey = process.env.QWEN_API_KEY;
const cache = loadCache();
const needIdx = [];
chunks.forEach((c, i) => {
  if (cache.has(c.id)) needIdx.push(i);
});
const todo = chunks.map((c, i) => ({ i, text: c.text })).filter(({ i }) => !cache.has(chunks[i].id));
console.log(`新块 ${todo.length} 个，复用缓存 ${needIdx.length} 个`);

// 分批 + 限并发
const batches = [];
for (let i = 0; i < todo.length; i += BATCH) batches.push(todo.slice(i, i + BATCH));
let done = 0;
let failed = false;
const workers = Array.from({ length: Math.min(CONCURRENCY, batches.length) }, async () => {
  while (batches.length) {
    if (failed) return;
    const batch = batches.shift();
    try {
      const vecs = await callEmbedding(batch.map((b) => b.text), apiKey);
      batch.forEach((b, j) => {
        cache.set(chunks[b.i].id, vecs[j]);
        done++;
        if (done % 10 === 0 || done === todo.length) console.log(`已处理 ${done}/${todo.length} 块`);
      });
    } catch (e) {
      failed = true;
      console.error(e.message);
    }
  }
});
await Promise.all(workers);
if (failed) {
  console.error('存在失败批次，中止写入，避免向量与 chunk 错位');
  process.exit(1);
}

// ---------- 写文件 ----------
fs.mkdirSync(RAG_DIR, { recursive: true });

const allVecs = chunks.map((c) => {
  const v = cache.get(c.id);
  if (!v) throw new Error(`缺少向量：id=${c.id} file=${c.file}`);
  return l2Normalize(v);
});

const flat = new Float32Array(chunks.length * DIM);
allVecs.forEach((v, i) => flat.set(v, i * DIM));
fs.writeFileSync(VEC_FILE, Buffer.from(flat.buffer));

const index = {
  version: 1,
  model: MODEL,
  dim: DIM,
  generatedAt: new Date().toISOString(),
  chunks: chunks.map(({ id, file, url, pageTitle, heading, text }) => ({ id, file, url, pageTitle, heading, text })),
};
fs.writeFileSync(INDEX_FILE, JSON.stringify(index));

console.log(`完成：${chunks.length} 块 -> ${INDEX_FILE}`);
console.log(`向量文件：${VEC_FILE}（${fs.statSync(VEC_FILE).size} 字节）`);
