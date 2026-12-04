// Vercel Serverless 函数：基于博客内容的 RAG 问答接口
// 仅使用 Node 内置模块与全局 fetch，无 npm 依赖
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// ---- 最小请求/响应类型：完全自包含，不继承 node:http ----
// Vercel 构建时的类型检查不保证能解析 @types/node 的 http 声明，
// 继承 ServerResponse 会让 setHeader / end / statusCode 全部丢失。
interface VercelRequest {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  query: Record<string, string | string[]>;
  body: unknown;
  on(event: 'close', listener: () => void): void;
}

interface VercelResponse {
  statusCode: number;
  headersSent: boolean;
  setHeader(name: string, value: string | number | readonly string[]): void;
  flushHeaders?: () => void;
  write(chunk: string): boolean;
  end(chunk?: string): void;
  status(code: number): VercelResponse;
  json(data: unknown): VercelResponse;
}

export const config = { maxDuration: 60 };

// ---- 环境变量 ----
const API_KEY = process.env.QWEN_API_KEY ?? '';
const BASE_URL = (process.env.QWEN_BASE_URL ?? 'https://maas.qianwenaiapi.com/compatible-mode/v1').replace(/\/+$/, '');
const EMBEDDING_MODEL = process.env.QWEN_EMBEDDING_MODEL ?? 'qwen3.7-text-embedding-flash';
const CHAT_MODEL = process.env.QWEN_CHAT_MODEL ?? 'qwen3.8-flash';
const SCORE_THRESHOLD = Number(process.env.SCORE_THRESHOLD ?? '0.42') || 0.42;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? 'https://liu-xueting.github.io,https://ting.alexsun.top')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// ---- 数据类型 ----
interface Chunk {
  id: string;
  file: string;
  url: string;
  pageTitle: string;
  heading: string;
  text: string;
}

interface RagIndex {
  version: string;
  model: string;
  dim: number;
  generatedAt: string;
  chunks: Chunk[];
}

// ---- RAG 数据懒加载单例 ----
let ragData: { index: RagIndex; vectors: Float32Array } | null = null;

function loadRagData(): { index: RagIndex; vectors: Float32Array } {
  if (ragData) return ragData;
  const dir = join(process.cwd(), 'rag');
  const indexPath = join(dir, 'index.json');
  const binPath = join(dir, 'vectors.f32.bin');
  if (!existsSync(indexPath) || !existsSync(binPath)) {
    throw new Error('RAG 数据文件不存在（rag/index.json 或 rag/vectors.f32.bin）');
  }
  const index = JSON.parse(readFileSync(indexPath, 'utf-8')) as RagIndex;
  const buf = readFileSync(binPath);
  // Buffer 的 byteOffset 可能不是 4 的倍数，先 slice 出对齐的内存再包 Float32Array
  const aligned = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const vectors = new Float32Array(aligned);
  ragData = { index, vectors };
  return ragData;
}

// ---- 简单限流：同一 IP 每 60 秒最多 20 次 ----
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;
const rateMap = new Map<string, number[]>();

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  // Map 过大时清理一次过期条目
  if (rateMap.size > 5000) {
    for (const [k, ts] of rateMap) {
      const recent = ts.filter((t) => now - t < RATE_WINDOW_MS);
      if (recent.length === 0) rateMap.delete(k);
      else rateMap.set(k, recent);
    }
  }
  const timestamps = (rateMap.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (timestamps.length >= RATE_LIMIT) {
    rateMap.set(ip, timestamps);
    return true;
  }
  timestamps.push(now);
  rateMap.set(ip, timestamps);
  return false;
}

function getClientIp(req: VercelRequest): string {
  const xff = req.headers['x-forwarded-for'];
  const first = Array.isArray(xff) ? xff[0] : xff;
  return (first ?? '').split(',')[0].trim() || 'unknown';
}

// ---- CORS ----
function getOrigin(req: VercelRequest): string {
  const o = req.headers.origin;
  return Array.isArray(o) ? (o[0] ?? '') : (o ?? '');
}

// 本地开发：允许任意端口的 localhost（Origin 由浏览器保证，外部站点无法伪造）
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

function corsHeaders(origin: string): Record<string, string> | null {
  // 无 Origin（curl、服务端调用）放行，浏览器跨域必须命中白名单
  if (!origin) return {};
  if (!LOCAL_ORIGIN.test(origin) && !ALLOWED_ORIGINS.includes(origin)) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}

// ---- SSE 帧输出 ----
function writeFrame(res: VercelResponse, payload: Record<string, unknown>): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

// ---- Qwen API 调用 ----
async function qwenFetch(path: string, body: unknown, signal: AbortSignal): Promise<Response> {
  return fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify(body),
    signal,
  });
}

// 调 embeddings 接口获取问题向量并 L2 归一化
async function embedQuestion(question: string, signal: AbortSignal): Promise<number[]> {
  const resp = await qwenFetch('/embeddings', { model: EMBEDDING_MODEL, input: question }, signal);
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`向量接口调用失败（${resp.status}）：${text.slice(0, 300)}`);
  }
  const data = (await resp.json()) as { data: { embedding: number[] }[] };
  const vec = data.data?.[0]?.embedding;
  if (!vec || vec.length === 0) throw new Error('向量接口返回数据为空');
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  return vec.map((v) => v / norm);
}

// 余弦检索：返回 top 6（含分数），分数即点积
function searchTopK(query: number[], topK: number): { chunk: Chunk; score: number }[] {
  const { index, vectors } = loadRagData();
  const dim = index.dim;
  const results: { chunk: Chunk; score: number }[] = [];
  for (let i = 0; i < index.chunks.length; i++) {
    let dot = 0;
    const base = i * dim;
    for (let j = 0; j < dim; j++) dot += query[j] * vectors[base + j];
    results.push({ chunk: index.chunks[i], score: dot });
  }
  results.sort((a, b) => b.score - a.score);
  return results.slice(0, topK);
}

// 拼接检索上下文，总长控制在 6000 字符以内
function buildContext(hits: { chunk: Chunk; score: number }[]): string {
  let context = '';
  for (let i = 0; i < hits.length; i++) {
    const part = `[${i + 1}] ${hits[i].chunk.pageTitle} > ${hits[i].chunk.heading}\n${hits[i].chunk.text}\n\n`;
    if (context.length + part.length > 6000) break;
    context += part;
  }
  return context;
}

const REFUSAL_TEXT = '在我收录的博客内容里没有找到和这个问题相关的资料。你可以换个说法，或者直接看看左侧目录里的相关章节。';

const SYSTEM_PROMPT = [
  '你是一个博客内容问答助手，只能依据下面给定的博客片段回答问题。',
  '如果片段不足以回答，请明确说明没有找到相关内容。',
  '回答要简洁，使用 Markdown 格式。',
  '引用片段内容时，在句末标注 [1] [2] 这样的编号。',
  '不要编造片段里没有的内容。',
].join('\n');

// 逐行解析上游 SSE，转发 delta.content
async function relayUpstreamStream(upstream: Response, res: VercelResponse, hits: { chunk: Chunk; score: number }[]): Promise<void> {
  if (!upstream.body) throw new Error('上游响应无内容');
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;
  // 上游 body 是 Web ReadableStream，按行切分自行解析
  for await (const chunk of upstream.body as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx = buffer.indexOf('\n');
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf('\n');
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') {
        finished = true;
        break;
      }
      try {
        const json = JSON.parse(payload) as { choices: { delta: { content?: string } }[] };
        const text = json.choices?.[0]?.delta?.content;
        if (text) writeFrame(res, { type: 'delta', text });
      } catch {
        // 忽略无法解析的行
      }
    }
    if (finished) break;
  }
  // 结束：去重后最多 4 条来源
  const seen = new Set<string>();
  const sources: { title: string; heading: string; url: string }[] = [];
  for (const { chunk } of hits) {
    const key = `${chunk.url}#${chunk.heading}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push({ title: chunk.pageTitle, heading: chunk.heading, url: chunk.url });
    if (sources.length >= 4) break;
  }
  writeFrame(res, { type: 'sources', sources });
  writeFrame(res, { type: 'done' });
  res.end();
}

// ---- 主处理函数 ----
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  const origin = getOrigin(req);
  const cors = corsHeaders(origin);

  // OPTIONS 预检
  if (req.method === 'OPTIONS') {
    if (!cors) {
      res.statusCode = 403;
      res.end();
      return;
    }
    for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);
    res.statusCode = 204;
    res.end();
    return;
  }

  // GET 健康检查（仅当无 query 时）
  if (req.method === 'GET') {
    const hasQuery = Object.keys(req.query ?? {}).length > 0;
    if (!hasQuery) {
      try {
        const { index } = loadRagData();
        res.status(200).json({ ok: true, chunks: index.chunks.length });
      } catch {
        res.status(503).json({ ok: false, chunks: 0 });
      }
      return;
    }
  }

  // CORS 校验：非预检请求也需要来源在允许列表
  if (!cors) {
    res.status(403).json({ error: '来源不在允许列表中' });
    return;
  }
  for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);

  // 限流
  if (isRateLimited(getClientIp(req))) {
    res.status(429).json({ error: '请求过于频繁，请稍后再试' });
    return;
  }

  // method 校验
  if (req.method !== 'POST') {
    res.status(405).json({ error: '仅支持 POST 请求' });
    return;
  }

  // question 校验：非空字符串，超 500 字符截断
  const rawQuestion = (req.body as { question?: unknown })?.question;
  if (typeof rawQuestion !== 'string' || rawQuestion.trim().length === 0) {
    res.status(400).json({ error: 'question 必须是非空字符串' });
    return;
  }
  const question = rawQuestion.trim().slice(0, 500);

  // SSE 响应头
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  // 客户端断开时中止上游请求
  const abort = new AbortController();
  req.on('close', () => abort.abort());

  try {
    // 读取 RAG 数据（不存在则 503）
    let hits: { chunk: Chunk; score: number }[];
    try {
      const queryVec = await embedQuestion(question, abort.signal);
      hits = searchTopK(queryVec, 6);
    } catch (e) {
      const msg = e instanceof Error ? e.message : '未知错误';
      // 数据文件缺失单独归类为 503
      if (msg.includes('RAG 数据文件不存在')) {
        res.statusCode = 503;
        writeFrame(res, { type: 'error', message: '知识库暂不可用，请稍后再试' });
        res.end();
        return;
      }
      throw e;
    }

    // 低于阈值：拒答分支（不调 LLM），仍按 SSE 帧流式输出
    if (hits.length === 0 || hits[0].score < SCORE_THRESHOLD) {
      writeFrame(res, { type: 'delta', text: REFUSAL_TEXT });
      writeFrame(res, { type: 'sources', sources: [] });
      writeFrame(res, { type: 'done' });
      res.end();
      return;
    }

    // 调 LLM 流式问答
    const upstream = await qwenFetch(
      '/chat/completions',
      {
        model: CHAT_MODEL,
        stream: true,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: `以下是检索到的博客片段：\n\n${buildContext(hits)}\n\n用户问题：${question}` },
        ],
      },
      abort.signal
    );

    if (!upstream.ok) {
      const body = await upstream.text();
      writeFrame(res, { type: 'error', message: `问答服务暂时不可用（${upstream.status}）：${body.slice(0, 300)}` });
      res.end();
      return;
    }

    await relayUpstreamStream(upstream, res, hits);
  } catch (e) {
    // 客户端主动断开导致的 abort 不再写错误帧
    if (e instanceof Error && e.name === 'AbortError') {
      res.end();
      return;
    }
    const msg = e instanceof Error ? e.message : '服务内部错误';
    try {
      writeFrame(res, { type: 'error', message: `服务出错：${msg}` });
      res.end();
    } catch {
      // 响应已关闭，忽略
    }
  }
}
