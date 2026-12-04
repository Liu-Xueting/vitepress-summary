// 本地开发用：把 api/chat.ts 包装成普通 http 服务，替代不可用的 vercel dev
// 用法：npm run api:dev
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

// 优先读 .env，避免被 vercel pull 生成的 .env.local 占位值覆盖
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const { default: handler } = await import('../api/chat.ts');

const PORT = Number(process.env.API_PORT ?? 3000);

const server = http.createServer(async (req, res) => {
  // Vercel 会自动解析 JSON body，本地补上同样的行为
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (raw) {
    try {
      req.body = JSON.parse(raw);
    } catch {
      req.body = undefined;
    }
  }
  req.query = {};

  // Vercel 提供的扩展方法
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (data) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(data));
    return res;
  };

  try {
    await handler(req, res);
  } catch (e) {
    console.error('handler 异常', e);
    if (!res.headersSent) res.statusCode = 500;
    res.end();
  }
});

server.listen(PORT, () => {
  console.log(`RAG API 已启动：http://localhost:${PORT}`);
  console.log(`健康检查：curl http://localhost:${PORT}/`);
});
