import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranscriptLoader, sampleCacheKey } from '../server/transcript-cache';
import { createStore } from '../server/store';

const url = 'https://www.youtube.com/watch?v=xRh2sVcNXQ8';
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

let ctx: ExecutionContext;
beforeEach(() => { ctx = createExecutionContext(); });
afterEach(async () => { await waitOnExecutionContext(ctx); });
const request = () => ({ waitUntil: (task: Promise<unknown>) => ctx.waitUntil(task) });

describe('字幕缓存与并发', () => {
  it('样例不访问上游，使用独立版本键，可跨 loader 读取持久结果', async () => {
    const provider = vi.fn();
    const first = await createTranscriptLoader(env.DB, provider)({ source: 'sample' }, request());
    const again = await createTranscriptLoader(env.DB, provider)({ source: 'sample', url }, request());
    expect(first.content.length).toBeGreaterThan(0);
    expect(first.cacheKey).toBe(sampleCacheKey);
    expect(first.url).toBeNull();
    expect(again.id).toBe(first.id);
    expect(provider).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) FROM jobs').first('COUNT(*)')).toBe(0);
  });

  it('同一视频不同链接共用成功缓存，缓存不依赖 API 密钥或进程内状态', async () => {
    const provider = vi.fn(async () => '真实字幕');
    const one = await createTranscriptLoader(env.DB, provider)({ source: 'youtube', url: 'https://youtu.be/xRh2sVcNXQ8?t=40' }, request());
    const unavailable = vi.fn(async () => { throw new Error('未配置密钥'); });
    const two = await createTranscriptLoader(env.DB, unavailable)({ source: 'youtube', url }, request());
    expect(one.id).toBe(two.id);
    expect(two.url).toBe(url);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it('两个独立 loader 并发等待同一视频，仅发起一次获取', async () => {
    const started = deferred<void>();
    const gate = deferred<string>();
    const waiting = deferred<void>();
    const provider = vi.fn(async () => { started.resolve(); return gate.promise; });
    const owner = createTranscriptLoader(env.DB, provider, { pollMs: 1 })({ source: 'youtube', url }, request());
    await started.promise;
    const follower = createTranscriptLoader(env.DB, provider, { pollMs: 1 })({ source: 'youtube', url }, {
      ...request(), onStatus: () => waiting.resolve(),
    });
    await waiting.promise;
    gate.resolve('共享字幕');
    const [first, second] = await Promise.all([owner, follower]);
    expect(first.id).toBe(second.id);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('请求发起者取消等待不主动中止共享工作，其他等待者仍读取成功结果', async () => {
    const started = deferred<void>();
    const waiting = deferred<void>();
    const gate = deferred<string>();
    let workSignal!: AbortSignal;
    const provider = vi.fn(async (_url: string, signal: AbortSignal) => {
      workSignal = signal;
      started.resolve();
      return gate.promise;
    });
    const abort = new AbortController();
    const reason = new Error('离开页面');
    const owner = createTranscriptLoader(env.DB, provider)({ source: 'youtube', url }, { ...request(), signal: abort.signal });
    const rejected = expect(owner).rejects.toBe(reason);
    await started.promise;
    const follower = createTranscriptLoader(env.DB, provider, { pollMs: 1 })({ source: 'youtube', url }, {
      ...request(), onStatus: () => waiting.resolve(),
    });
    await waiting.promise;
    abort.abort(reason);
    await rejected;
    expect(workSignal.aborted).toBe(false);
    gate.resolve('保留的共享结果');
    expect((await follower).content).toBe('保留的共享结果');
  });

  it('失败和空字幕不缓存、不替换成样例，下一次调用可重试', async () => {
    const provider = vi.fn()
      .mockRejectedValueOnce(new Error('上游不可用'))
      .mockResolvedValueOnce('  ')
      .mockResolvedValueOnce('重试成功');
    const load = createTranscriptLoader(env.DB, provider);
    await expect(load({ source: 'youtube', url }, request())).rejects.toThrow('上游不可用');
    await expect(load({ source: 'youtube', url }, request())).rejects.toThrow('未获取到字幕');
    expect(await createStore(env.DB).getTranscript(url)).toBeNull();
    expect(await createStore(env.DB).getTranscript(sampleCacheKey)).toBeNull();
    expect((await load({ source: 'youtube', url }, request())).content).toBe('重试成功');
  });

  it('超时后可重试，忽略中止信号的旧结果不能覆盖新缓存', async () => {
    const started = deferred<void>();
    const late = deferred<string>();
    const load = createTranscriptLoader(env.DB, async () => {
      started.resolve();
      return late.promise;
    }, { timeoutMs: 150 });
    const first = load({ source: 'youtube', url }, request());
    const failed = expect(first).rejects.toMatchObject({ status: 504 });
    await started.promise;
    await failed;
    await waitOnExecutionContext(ctx);
    const success = await createTranscriptLoader(env.DB, async () => '新结果')({ source: 'youtube', url }, request());
    late.resolve('过期结果');
    await Promise.resolve();
    expect((await createStore(env.DB).getTranscript(url))?.id).toBe(success.id);
    expect((await createStore(env.DB).getTranscript(url))?.content).toBe('新结果');
  });

  it('等待中的共享任务失效时明确失败，不在同次请求内重新获取', async () => {
    await env.DB.prepare("INSERT INTO jobs VALUES ('transcript', ?, 'other', ?)").bind(url, Date.now() + 10_000).run();
    const provider = vi.fn();
    const load = createTranscriptLoader(env.DB, provider, { pollMs: 1 });
    const task = load({ source: 'youtube', url }, {
      ...request(), onStatus: async () => { await env.DB.prepare('UPDATE jobs SET deadline_at = 0').run(); },
    });
    await expect(task).rejects.toMatchObject({ status: 504 });
    expect(provider).not.toHaveBeenCalled();
  });

  it('无效 URL 和已取消的请求不会调用上游', async () => {
    const provider = vi.fn();
    const load = createTranscriptLoader(env.DB, provider);
    await expect(load({ source: 'youtube', url: 'https://example.com' }, request())).rejects.toMatchObject({ status: 400 });
    const abort = new AbortController();
    abort.abort(new Error('已取消'));
    await expect(load({ source: 'youtube', url }, { ...request(), signal: abort.signal })).rejects.toThrow('已取消');
    expect(provider).not.toHaveBeenCalled();
  });
});
