import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HOST = '127.0.0.1';
const PORT = 8765;
const MODEL = 'qwen3:4b';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-6-luna';
const OLLAMA = 'http://127.0.0.1:11434';
const OPENAI_RESPONSES = 'https://api.openai.com/v1/responses';
const ROOT = dirname(fileURLToPath(import.meta.url));
const BROWSER_DIST = join(ROOT, '..', 'frontEnd', 'dist', 'local-chat', 'browser');
const MAX_BODY = 96 * 1024;
const MAX_MESSAGES = 40;
const MAX_CONTENT = 12_000;
const openAiKey = () => process.env.OPENAI_API_KEY?.trim() || '';

function json(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(value));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('请求内容过大'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('请求内容不是有效 JSON'), { status: 400 });
  }
}

function validMessages(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_MESSAGES) return false;
  return value.every((item) => item &&
    ['system', 'user', 'assistant'].includes(item.role) &&
    typeof item.content === 'string' &&
    item.content.length > 0 && item.content.length <= MAX_CONTENT);
}

async function status(res) {
  let available = false;
  try {
    const response = await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (response.ok) {
      const data = await response.json();
      available = Array.isArray(data.models) && data.models.some((item) =>
        item.name === MODEL || item.model === MODEL || item.name?.startsWith(`${MODEL}:`));
    }
  } catch { /* local Ollama is optional when GPT mode is selected */ }
  json(res, 200, {
    available,
    model: MODEL,
    providers: {
      ollama: { available, model: MODEL },
      openai: { configured: Boolean(openAiKey()), model: OPENAI_MODEL },
    },
  });
}

async function chat(req, res) {
  const contentType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    return json(res, 415, { error: '请求必须使用 application/json。' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (error) {
    return json(res, error.status || 400, { error: error.message });
  }
  if (!validMessages(body?.messages)) {
    return json(res, 400, { error: `messages 需包含 1–${MAX_MESSAGES} 条有效消息，每条不超过 ${MAX_CONTENT} 个字符` });
  }
  const provider = body.provider ?? 'ollama';
  if (provider !== 'ollama' && provider !== 'openai') {
    return json(res, 400, { error: 'provider 仅支持 ollama 或 openai' });
  }
  const apiKey = openAiKey();
  if (provider === 'openai' && !apiKey) {
    return json(res, 503, { error: 'GPT 模式尚未配置。请在后端环境中设置 OPENAI_API_KEY。' });
  }

  const upstreamController = new AbortController();
  let clientGone = false;
  const onClose = () => {
    if (!res.writableEnded) {
      clientGone = true;
      upstreamController.abort(new Error('客户端已断开'));
    }
  };
  res.on('close', onClose);

  let upstream;
  try {
    const common = { method: 'POST', signal: AbortSignal.any([upstreamController.signal, AbortSignal.timeout(120_000)]) };
    if (provider === 'openai') {
      upstream = await fetch(OPENAI_RESPONSES, {
        ...common,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: OPENAI_MODEL,
          input: body.messages,
          stream: true,
          store: false,
          reasoning: { effort: 'none' },
          max_output_tokens: 2048,
        }),
      });
    } else {
      upstream = await fetch(`${OLLAMA}/api/chat`, {
        ...common,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: MODEL, messages: body.messages, stream: true, think: true }),
      });
    }
  } catch (error) {
    res.off('close', onClose);
    if (clientGone) return;
    return json(res, 502, { error: provider === 'openai' ? '无法连接 OpenAI API。' : '无法连接本地 Ollama。' });
  }
  if (!upstream.ok) {
    if (provider === 'openai') {
      await upstream.body?.cancel().catch(() => {});
      res.off('close', onClose);
      if (clientGone) return;
      return json(res, 502, { error: `OpenAI 请求失败（HTTP ${upstream.status}）。请检查 API 配置后重试。` });
    }
    const detail = (await upstream.text()).slice(0, 2000);
    res.off('close', onClose);
    if (clientGone) return;
    return json(res, 502, { error: detail || `Ollama 返回 ${upstream.status}` });
  }

  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'x-content-type-options': 'nosniff',
    'x-accel-buffering': 'no',
  });
  try {
    if (upstream.body) {
      const reader = upstream.body.getReader();
      if (provider === 'ollama') await relayOllama(reader, res, () => clientGone);
      else await relayOpenAI(reader, res, () => clientGone);
    }
  } catch (error) {
    if (!clientGone && !res.destroyed) writeNdjson(res, { error: provider === 'openai' ? 'OpenAI 流式响应中断，请重试。' : '本地模型流式响应中断，请重试。' });
  } finally {
    res.off('close', onClose);
    if (!clientGone && !res.destroyed) res.end();
  }
}

function writeNdjson(res, value) {
  if (!res.destroyed) res.write(`${JSON.stringify(value)}\n`);
}

async function relayOllama(reader, res, isClientGone) {
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    if (!isClientGone() && !res.destroyed) res.write(Buffer.from(value));
  }
}

async function relayOpenAI(reader, res, isClientGone) {
  const decoder = new TextDecoder();
  let pending = '';
  let finished = false;
  const handleEvent = (block) => {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') return;
    let event;
    try { event = JSON.parse(data); } catch { return; }
    switch (event.type) {
      case 'response.output_text.delta':
        if (typeof event.delta === 'string' && !isClientGone()) writeNdjson(res, { message: { content: event.delta } });
        break;
      case 'response.completed':
        finished = true;
        writeNdjson(res, { done: true });
        break;
      case 'response.incomplete':
        finished = true;
        writeNdjson(res, { error: 'OpenAI 响应未能完整生成，请重试或缩短输入。', done: true });
        break;
      case 'response.failed':
      case 'error':
        finished = true;
        writeNdjson(res, { error: 'OpenAI 生成失败，请检查配置后重试。', done: true });
        break;
    }
  };
  while (true) {
    const { done, value } = await reader.read();
    pending += decoder.decode(value || new Uint8Array(), { stream: !done });
    let match;
    while ((match = /\r?\n\r?\n/.exec(pending)) !== null) {
      const boundary = match.index;
      const block = pending.slice(0, boundary);
      pending = pending.slice(boundary + match[0].length);
      handleEvent(block);
    }
    if (done) break;
    if (isClientGone()) return;
  }
  if (pending.trim()) handleEvent(pending);
  if (!finished && !isClientGone()) writeNdjson(res, { error: 'OpenAI 流式响应意外结束，请重试。' });
}

const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, `http://${HOST}`).pathname;
  if (req.method === 'GET' && pathname === '/api/status') return status(res);
  if (req.method === 'POST' && pathname === '/api/chat') return chat(req, res);
  const staticFile = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (req.method === 'GET' && (pathname === '/' || /^[a-zA-Z0-9._-]+\.(?:js|css|ico|png|svg|webmanifest)$/.test(pathname.slice(1)))) {
    try {
      const content = await readFile(join(BROWSER_DIST, staticFile));
      const type = staticFile.endsWith('.html') ? 'text/html; charset=utf-8' :
        staticFile.endsWith('.css') ? 'text/css; charset=utf-8' :
        staticFile.endsWith('.svg') ? 'image/svg+xml' :
        staticFile.endsWith('.ico') ? 'image/x-icon' :
        staticFile.endsWith('.png') ? 'image/png' :
        staticFile.endsWith('.webmanifest') ? 'application/manifest+json' : 'text/javascript; charset=utf-8';
      res.writeHead(200, { 'content-type': type, 'cache-control': staticFile === 'index.html' ? 'no-cache' : 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' });
      return res.end(content);
    } catch {
      return json(res, 500, { error: '无法读取页面文件' });
    }
  }
  json(res, 404, { error: '未找到此路径' });
});

server.listen(PORT, HOST, () => {
  console.log(`Local chat ready at http://${HOST}:${PORT}`);
});

server.on('error', (error) => {
  console.error(`Server failed: ${error.message}`);
  process.exitCode = 1;
});
