import { openAiRequestBody, readOpenAiEvents } from '../shared/openai.mjs';

const OPENAI_URL = 'https://api.openai.com/v1/responses';
const DEFAULT_MODEL = 'gpt-6-luna';
const MAX_BODY = 96 * 1024;
const MAX_MESSAGES = 40;
const MAX_CONTENT = 12_000;

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers },
  });
}

function challenge() {
  return new Response('Authentication required', {
    status: 401,
    headers: { 'www-authenticate': 'Basic realm="Local AI Chat", charset="UTF-8"', 'cache-control': 'no-store' },
  });
}

async function sameSecret(candidate, expected) {
  const encoder = new TextEncoder();
  const [candidateHash, expectedHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(candidate)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  const left = new Uint8Array(candidateHash);
  const right = new Uint8Array(expectedHash);
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index];
  return difference === 0;
}

async function authorized(request, env) {
  const password = env.APP_ACCESS_PASSWORD;
  if (!password || password.trim().length < 5) return json({ error: 'Worker access is not configured. Set an APP_ACCESS_PASSWORD secret with at least 5 characters.' }, 503);
  const header = request.headers.get('authorization') || '';
  if (!header.startsWith('Basic ')) return challenge();
  try {
    const decoded = new TextDecoder().decode(Uint8Array.from(atob(header.slice(6)), (char) => char.charCodeAt(0)));
    const separator = decoded.indexOf(':');
    if (separator < 0 || decoded.slice(0, separator) !== 'chat') return challenge();
    if (!await sameSecret(decoded.slice(separator + 1), password)) return challenge();
    return undefined;
  } catch {
    return challenge();
  }
}

async function readJsonLimited(request) {
  const chunks = [];
  let size = 0;
  const reader = request.body?.getReader();
  if (!reader) throw Object.assign(new Error('请求内容为空'), { status: 400 });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) throw Object.assign(new Error('请求内容过大'), { status: 413 });
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw Object.assign(new Error('请求内容不是有效 JSON'), { status: 400 }); }
}

function validMessages(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_MESSAGES && value.every((item) =>
    item && ['system', 'user', 'assistant'].includes(item.role) && typeof item.content === 'string' &&
    item.content.length > 0 && item.content.length <= MAX_CONTENT);
}

function ndjson(value) { return new TextEncoder().encode(`${JSON.stringify(value)}\n`); }

async function localQwenStatus(env) {
  const token = env.LOCAL_QWEN_BRIDGE_TOKEN?.trim() || '';
  if (!env.LOCAL_QWEN || token.length < 32) return { available: false, model: 'qwen3:4b', transport: 'vpc-service', bridge_configured: false };
  try {
    const response = await env.LOCAL_QWEN.fetch('http://127.0.0.1:8766/api/status', {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(1800),
    });
    if (!response.ok) return { available: false, model: 'qwen3:4b', transport: 'vpc-service', bridge_configured: true };
    const result = await response.json();
    return { available: Boolean(result.available), model: result.model || 'qwen3:4b', transport: 'vpc-service', bridge_configured: true };
  } catch {
    return { available: false, model: 'qwen3:4b', transport: 'vpc-service', bridge_configured: true };
  }
}

async function forwardLocalQwen(request, env, messages) {
  const token = env.LOCAL_QWEN_BRIDGE_TOKEN?.trim() || '';
  if (!env.LOCAL_QWEN || token.length < 32) return json({ error: '家中本地千问连接未配置或当前离线。' }, 503);
  let upstream;
  try {
    upstream = await env.LOCAL_QWEN.fetch('http://127.0.0.1:8766/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/x-ndjson', authorization: `Bearer ${token}` },
      body: JSON.stringify({ provider: 'ollama', messages }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(125_000)]),
    });
  } catch {
    return request.signal.aborted ? new Response(null, { status: 499 }) : json({ error: '家中本地千问连接离线或不可达。' }, 503);
  }
  if (!upstream.ok || !upstream.body) {
    await upstream.body?.cancel().catch(() => {});
    return json({ error: '家中本地千问连接离线或请求失败。' }, 503);
  }
  return new Response(upstream.body, {
    status: 200,
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-content-type-options': 'nosniff',
    },
  });
}

async function chat(request, env) {
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return json({ error: '请求必须使用 application/json。' }, 415);
  }
  let body;
  try { body = await readJsonLimited(request); }
  catch (error) { return json({ error: error.message }, error.status || 400); }
  if (!validMessages(body?.messages)) return json({ error: `messages 需包含 1–${MAX_MESSAGES} 条有效消息，每条不超过 ${MAX_CONTENT} 个字符` }, 400);
  const provider = body.provider ?? 'openai';
  if (provider === 'ollama') return forwardLocalQwen(request, env, body.messages);
  if (provider !== 'openai') return json({ error: 'provider 仅支持 ollama 或 openai。' }, 400);

  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) return json({ error: 'GPT 服务尚未配置。请在 Worker secrets 中设置 OPENAI_API_KEY。' }, 503);
  const model = env.OPENAI_MODEL?.trim() || DEFAULT_MODEL;
  const controller = new AbortController();
  const abortWithRequest = () => controller.abort();
  request.signal.addEventListener('abort', abortWithRequest, { once: true });

  let upstream;
  try {
    upstream = await fetch(OPENAI_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(openAiRequestBody(model, body.messages)),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]),
    });
  } catch {
    request.signal.removeEventListener('abort', abortWithRequest);
    if (request.signal.aborted) return new Response(null, { status: 499 });
    return json({ error: '无法连接 OpenAI API。' }, 502);
  }
  if (!upstream.ok || !upstream.body) {
    await upstream.body?.cancel().catch(() => {});
    request.signal.removeEventListener('abort', abortWithRequest);
    return json({ error: `OpenAI 请求失败（HTTP ${upstream.status}）。请检查 API 配置后重试。` }, 502);
  }

  let cancelled = false;
  const output = new ReadableStream({
    async start(streamController) {
      try {
        for await (const event of readOpenAiEvents(upstream.body)) {
          if (cancelled) break;
          if (event.kind === 'delta') streamController.enqueue(ndjson({ message: { content: event.text } }));
          else if (event.kind === 'error') streamController.enqueue(ndjson({ error: event.message, done: true }));
          else if (event.kind === 'done') streamController.enqueue(ndjson({ done: true }));
        }
        if (!cancelled) streamController.close();
      } catch {
        if (!cancelled) {
          streamController.enqueue(ndjson({ error: 'OpenAI 流式响应中断，请重试。' }));
          streamController.close();
        }
      } finally {
        request.signal.removeEventListener('abort', abortWithRequest);
      }
    },
    cancel() {
      cancelled = true;
      controller.abort();
    },
  });
  return new Response(output, {
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-content-type-options': 'nosniff',
    },
  });
}

export default {
  async fetch(request, env) {
    const denied = await authorized(request, env);
    if (denied) return denied;
    const url = new URL(request.url);
    if (url.pathname === '/api/status' && request.method === 'GET') {
      const model = env.OPENAI_MODEL?.trim() || DEFAULT_MODEL;
      const configured = Boolean(env.OPENAI_API_KEY?.trim());
      const localQwen = await localQwenStatus(env);
      return json({
        deployment: 'cloud',
        available: localQwen.available,
        model: localQwen.model,
        providers: {
          ollama: localQwen,
          openai: { configured, model },
        },
      });
    }
    if (url.pathname === '/api/chat' && request.method === 'POST') return chat(request, env);
    if (url.pathname.startsWith('/api/')) return json({ error: '未找到此 API 路径' }, 404);
    return env.ASSETS.fetch(request);
  },
};
