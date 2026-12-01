export type SSEMessage = { event: string; data: string };

/** 按行解析，不能假定网络块与 UTF-8 字符、换行或 SSE 事件对齐。 */
export async function* readSSE(body: ReadableStream<Uint8Array>, signal?: AbortSignal, maxEventChars = 8 * 1024 * 1024): AsyncGenerator<SSEMessage> {
  signal?.throwIfAborted();
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let buffer = '';
  let data: string[] = [];
  let event = 'message';
  let eventSize = 0;
  const onAbort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      while (true) {
        const index = buffer.search(/[\r\n]/);
        if (index < 0 || (!done && buffer[index] === '\r' && index === buffer.length - 1)) break;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + (buffer[index] === '\r' && buffer[index + 1] === '\n' ? 2 : 1));
        if (line === '') {
          if (data.length) yield { event, data: data.join('\n') };
          data = []; event = 'message'; eventSize = 0;
        } else if (!line.startsWith(':')) {
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          const raw = colon < 0 ? '' : line.slice(colon + 1);
          const value = raw.startsWith(' ') ? raw.slice(1) : raw;
          if (field === 'event') event = value;
          if (field === 'data') { data.push(value); eventSize += value.length; }
        }
        if (eventSize > maxEventChars) throw new Error('流式事件过大。');
      }
      if (buffer.length > maxEventChars) throw new Error('流式事件过大。');
      signal?.throwIfAborted();
      if (done) {
        if (data.length || (buffer && !buffer.startsWith(':'))) throw new Error('数据流未完整结束。');
        break;
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
