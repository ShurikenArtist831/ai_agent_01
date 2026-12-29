export function openAiRequestBody(model, messages) {
  return {
    model,
    input: messages,
    stream: true,
    store: false,
    reasoning: { effort: 'none' },
    max_output_tokens: 2048,
  };
}

export async function* readOpenAiEvents(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let finished = false;

  const parseBlock = (block) => {
    const data = block.split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!data || data === '[DONE]') return undefined;
    let event;
    try { event = JSON.parse(data); } catch { return undefined; }
    switch (event.type) {
      case 'response.output_text.delta':
        return typeof event.delta === 'string' ? { kind: 'delta', text: event.delta } : undefined;
      case 'response.completed':
        finished = true;
        return { kind: 'done' };
      case 'response.incomplete':
        finished = true;
        return { kind: 'error', message: 'OpenAI 响应未能完整生成，请重试或缩短输入。' };
      case 'response.failed':
      case 'error':
        finished = true;
        return { kind: 'error', message: 'OpenAI 生成失败，请检查配置后重试。' };
      default:
        return undefined;
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      pending += decoder.decode(value || new Uint8Array(), { stream: !done });
      let match;
      while ((match = /\r?\n\r?\n/.exec(pending)) !== null) {
        const block = pending.slice(0, match.index);
        pending = pending.slice(match.index + match[0].length);
        const parsed = parseBlock(block);
        if (parsed) yield parsed;
      }
      if (done) break;
    }
    if (pending.trim()) {
      const parsed = parseBlock(pending);
      if (parsed) yield parsed;
    }
    if (!finished) yield { kind: 'error', message: 'OpenAI 流式响应意外结束，请重试。' };
  } finally {
    reader.releaseLock();
  }
}
