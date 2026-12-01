import { describe, expect, it } from 'vitest';
import { readSSE } from '../shared/sse';

function body(text: string) {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({ start(controller) { for (const byte of bytes) controller.enqueue(new Uint8Array([byte])); controller.close(); } });
}
async function collect(text: string) {
  const values = [];
  for await (const value of readSSE(body(text))) values.push(value);
  return values;
}

describe('SSE 解码', () => {
  it('处理拆分的中文、CRLF、注释、多行 data 和独立心跳', async () => {
    expect(await collect(': 注释\r\nevent: heartbeat\r\ndata: {}\r\n\r\ndata: 中文\r\ndata: 第二行\r\n\r\n')).toEqual([
      { event: 'heartbeat', data: '{}' }, { event: 'message', data: '中文\n第二行' },
    ]);
  });
  it('未完整结束的帧报错', async () => { await expect(collect('data: {"value":')).rejects.toThrow('未完整结束'); });
  it('事件大小有上限', async () => {
    const iterator = readSSE(body(`data: ${'x'.repeat(33)}\n\n`), undefined, 32);
    await expect(iterator.next()).rejects.toThrow('过大');
  });
});
