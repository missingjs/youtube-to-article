import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createJobs } from '../server/jobs';
import type { Lease } from '../server/jobs';
import { createStore } from '../server/store';

const makeLease = (owner: string): Lease => ({
  kind: 'transcript', key: 'video', owner, deadlineAt: Date.now() + 10_000,
});

describe('D1 任务租约', () => {
  it('并发取得同一资源只有一个持有者，过期后可接管', async () => {
    const jobs = createJobs(env.DB);
    const results = await Promise.all([jobs.acquire(makeLease('one')), jobs.acquire(makeLease('two'))]);
    expect(results.filter(Boolean)).toHaveLength(1);
    await env.DB.prepare('UPDATE jobs SET deadline_at = 0').run();
    expect(await jobs.acquire(makeLease('new'))).toBe(true);
    expect((await jobs.get('transcript', 'video'))?.owner).toBe('new');
  });

  it('旧任务释放不能删除新租约，已过期的请求不能取得租约', async () => {
    const jobs = createJobs(env.DB);
    const old = makeLease('old');
    await jobs.acquire(old);
    await env.DB.prepare('UPDATE jobs SET deadline_at = 0').run();
    await jobs.acquire(makeLease('new'));
    await jobs.release(old);
    expect((await jobs.get('transcript', 'video'))?.owner).toBe('new');
    expect(await jobs.acquire({ ...makeLease('late'), key: 'other', deadlineAt: Date.now() - 1 })).toBe(false);
  });

  it('写入必须同时满足租约未过期和 owner 一致', async () => {
    const jobs = createJobs(env.DB);
    const store = createStore(env.DB);
    const lease = makeLease('owner');
    const record = {
      id: 'transcript', cacheKey: 'video', source: 'youtube' as const, url: 'https://youtu.be/xRh2sVcNXQ8',
      content: '字幕', createdAt: new Date().toISOString(),
    };
    await jobs.acquire(lease);
    await store.saveTranscript(record, { ...lease, owner: 'wrong' });
    expect(await store.getTranscript('video')).toBeNull();
    await env.DB.prepare('UPDATE jobs SET deadline_at = 0').run();
    await store.saveTranscript(record, lease);
    expect(await store.getTranscript('video')).toBeNull();
    await jobs.acquire(makeLease('new'));
    await store.saveTranscript(record, lease);
    expect(await store.getTranscript('video')).toBeNull();
    await store.saveTranscript(record, makeLease('new'));
    expect((await store.getTranscript('video'))?.content).toBe('字幕');
  });
});
