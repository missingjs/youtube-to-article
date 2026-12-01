import { afterEach, describe, expect, it, vi } from 'vitest';
import { authorizedFetch, hasAccessToken, setAccessToken, subscribeAccess } from '../src/access';

afterEach(() => { setAccessToken(''); vi.restoreAllMocks(); });

describe('页面内存访问凭据', () => {
  it('只向本应用 API 附加凭据，保留其他请求头', async () => {
    setAccessToken('test-token');
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }));
    await authorizedFetch('/api/articles', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    const headers = new Headers(request.mock.calls[0][1]?.headers);
    expect(headers.get('Authorization')).toBe('Bearer test-token');
    expect(headers.get('Content-Type')).toBe('application/json');
    await expect(authorizedFetch('https://other.test/api/articles')).rejects.toThrow('本应用 API');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('退出或凭据失效会清除内存状态，并通知页面显示解锁入口', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeAccess(listener);
    setAccessToken('test-token'); expect(hasAccessToken()).toBe(true);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ error: '过期' }, { status: 401 }));
    await authorizedFetch('/api/articles', { method: 'POST' });
    expect(hasAccessToken()).toBe(false); expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});
