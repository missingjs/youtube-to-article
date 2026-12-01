import { describe, expect, it, vi } from 'vitest';
import { requestSummary } from '../src/summary-request';
import { summary } from './summary-fixture';

const signal = () => new AbortController().signal;

describe('浏览器章节总结请求', () => {
  it('只携带路径标识，不提交全文、模型或请求体', async () => {
    const request: typeof fetch = vi.fn(async () => Response.json(summary));
    expect(await requestSummary('article/id', 'section/id', signal(), { fetch: request })).toEqual(summary);
    expect(request).toHaveBeenCalledWith('/api/articles/article%2Fid/sections/section%2Fid/summary', expect.objectContaining({ method: 'POST' }));
    const init = vi.mocked(request).mock.calls[0][1];
    expect(init).not.toHaveProperty('body');
    expect(init).not.toHaveProperty('headers');
  });

  it('等待上限覆盖忽略信号的 fetch，超时后可发起新请求', async () => {
    await expect(requestSummary('a', 's', signal(), { timeoutMs: 20, fetch: () => new Promise(() => {}) })).rejects.toThrow('等待超时');
    expect(await requestSummary('a', 's', signal(), { fetch: async () => Response.json(summary) })).toEqual(summary);
  });

  it('等待上限覆盖卡住的响应体，并取消本地流读取', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    await expect(requestSummary('a', 's', signal(), { timeoutMs: 20, fetch: async () => new Response(body) })).rejects.toThrow('等待超时');
    expect(cancel).toHaveBeenCalled();
  });

  it('切换文章可取消浏览器等待', async () => {
    const abort = new AbortController();
    const reason = new Error('离开文章');
    const task = requestSummary('a', 's', abort.signal, { fetch: () => new Promise(() => {}) });
    abort.abort(reason);
    await expect(task).rejects.toBe(reason);
  });

  it('显示服务端错误并拒绝格式错误和过大响应', async () => {
    await expect(requestSummary('a', 's', signal(), { fetch: async () => Response.json({ error: '章节总结超时，请重试。' }, { status: 504 }) })).rejects.toThrow('章节总结超时');
    await expect(requestSummary('a', 's', signal(), { fetch: async () => Response.json({ Who: '人物' }) })).rejects.toThrow('格式不完整');
    await expect(requestSummary('a', 's', signal(), { fetch: async () => new Response('<html>error</html>') })).rejects.toThrow('响应格式异常');
    await expect(requestSummary('a', 's', signal(), { fetch: async () => new Response('x'.repeat(1024 * 1024 + 1)) })).rejects.toThrow('内容过大');
  });
});
