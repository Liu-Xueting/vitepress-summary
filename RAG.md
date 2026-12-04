# 博客 AI 问答（RAG）使用与部署说明

## 结构

```
docs/**/*.md              博客源文件
scripts/rag/build-rag.mjs 解析 + 分块 + 调 embedding，生成索引
rag/index.json            分块元数据（file/url/pageTitle/heading/text）
rag/vectors.f32.bin       与 chunks 同序的 L2 归一化 Float32 向量
api/chat.ts               Vercel 函数：检索 + 流式回答
docs/.vitepress/theme/    前端悬浮问答组件
vercel.json               只部署 api/ 与 rag/，不做前端构建
static/                   占位输出目录，避免 Vercel 要求前端产物
```

## 一、生成 / 更新向量索引

```bash
npm run rag:build
```

- 默认增量：按分块文本 sha1 复用旧向量，只请求新增或变化的块。
- `npm run rag:build -- --dry` 只看分块统计，不调接口。
- `npm run rag:build -- --full` 忽略缓存全量重建（换 embedding 模型时必须用它）。
- 密钥来自环境变量或项目根目录 `.env` 的 `QWEN_API_KEY`。
- 生成后提交 `rag/`，Vercel 会随 push 自动重新部署后端。

改完文章后记得重跑一次，否则回答用的是旧内容。

## 二、部署后端到 Vercel

1. Vercel 新建项目，导入本仓库，根目录保持仓库根。
2. 环境变量（Production）：


| 变量 | 值 |
| --- | --- |
| `QWEN_API_KEY` | 你的密钥 |
| `QWEN_BASE_URL` | `https://maas.qianwenaiapi.com/compatible-mode/v1` |
| `QWEN_EMBEDDING_MODEL` | `qwen3.7-text-embedding-flash` |
| `QWEN_CHAT_MODEL` | `qwen3.8-flash` |
| `SCORE_THRESHOLD` | `0.42`（越小越宽松） |
| `ALLOWED_ORIGINS` | `https://liu-xueting.github.io,https://ting.alexsun.top` |

> `ALLOWED_ORIGINS` 只填**协议 + 域名**，不带路径和末尾斜杠。浏览器发出的 `Origin` 头没有路径，写成 `https://liu-xueting.github.io/vitepress-summary/` 会让所有请求被 403 拒绝。

3. 部署后访问 `GET https://<你的域名>/api/chat` 应返回 `{ ok: true, chunks: 991 }`。

## 三、前端接入

1. 在 GitHub 仓库 `Settings > Secrets and variables > Actions > Variables` 新增 `RAG_API_URL`，值为 `https://<你的域名>/api/chat`。
2. 推送后 `deploy.yml` 会把它注入为 `VITE_RAG_API_URL` 参与构建。
3. 本地开发：`.env` 里设 `VITE_RAG_API_URL=http://localhost:3000/api/chat`。

## 四、本地联调

```bash
# 终端 1：本地跑后端函数（不依赖 vercel CLI）
npm run api:dev

# 终端 2：跑文档站
npm run dev
```

> 不要用 `vercel dev`：它会接管前端构建，并且会按 Vercel 项目设置里的 Install Command 执行，容易出现 `'yarn' 不是内部或外部命令`。`api:dev` 直接以 Node 加载 `api/chat.ts`，行为与线上一致。

## 限流与成本

- 单 IP 每 60 秒 20 次请求。
- 每次提问 1 次 embedding + 1 次对话调用。
- 检索到的片段若最高分低于 `SCORE_THRESHOLD`，直接拒答，不消耗对话 token。
