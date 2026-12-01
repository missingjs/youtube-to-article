import sample from '../fixtures/transcript.json';
import type { TranscriptSource } from '../shared/types';
import { delay, OperationTimeoutError, withDeadline } from '../shared/timeout';
import { youtubeUrl } from './content';
import { ServiceError } from './errors';
import { createJobs } from './jobs';
import type { Lease } from './jobs';
import { createStore } from './store';
import type { TranscriptRecord } from './store';
import { transcriptText } from './transcript';
import type { TranscriptProvider } from './transcript';

export const sampleCacheKey = 'sample:v1';

type LoadOptions = {
  signal?: AbortSignal;
  deadlineAt?: number;
  waitUntil: (task: Promise<unknown>) => void;
  onStatus?: (message: string) => void | Promise<void>;
};

export function createTranscriptLoader(db: D1Database, provider: TranscriptProvider, options: {
  timeoutMs?: number;
  pollMs?: number;
} = {}) {
  const store = createStore(db);
  const jobs = createJobs(db);

  return async (input: { source: TranscriptSource; url?: string }, request: LoadOptions): Promise<TranscriptRecord> => {
    request.signal?.throwIfAborted();
    if (input.source !== 'youtube' && input.source !== 'sample') throw new ServiceError('字幕来源无效。', 400);
    const url = input.source === 'youtube' ? youtubeUrl(input.url ?? '') : null;
    const key = url ?? sampleCacheKey;
    const deadlineAt = Math.min(request.deadlineAt ?? Infinity, Date.now() + (options.timeoutMs ?? 120_000));
    const record = (content: string): TranscriptRecord => ({
      id: crypto.randomUUID(), cacheKey: key, source: input.source, url,
      content, createdAt: new Date().toISOString(),
    });

    try {
      return await withDeadline(deadlineAt, async signal => {
        const cached = await store.getTranscript(key);
        signal.throwIfAborted();
        if (cached) {
          await request.onStatus?.('已复用保存的字幕。');
          return cached;
        }
        if (input.source === 'sample') {
          await store.saveTranscript(record(transcriptText(sample)));
          signal.throwIfAborted();
          return (await store.getTranscript(key))!;
        }

        const lease: Lease = { kind: 'transcript', key, owner: crypto.randomUUID(), deadlineAt };
        const acquired = await jobs.acquire(lease);
        if (signal.aborted) {
          if (acquired) await jobs.release(lease);
          signal.throwIfAborted();
        }
        if (acquired) {
          // 任务不继承单个浏览器的取消信号；Worker 生命周期仍由 waitUntil 的平台限制约束。
          const task = withDeadline(deadlineAt, async workSignal => {
            const existing = await store.getTranscript(key);
            workSignal.throwIfAborted();
            if (existing) return existing;
            const content = transcriptText({ content: await provider(url!, workSignal) });
            workSignal.throwIfAborted();
            await store.saveTranscript(record(content), lease);
            workSignal.throwIfAborted();
            const saved = await store.getTranscript(key);
            if (!saved) throw new ServiceError('字幕任务已失效，请重试。', 504);
            return saved;
          }).finally(() => jobs.release(lease));
          request.waitUntil(task.catch(() => {}));
          return await task;
        }

        await request.onStatus?.('该视频字幕正在获取，等待共享结果…');
        while (true) {
          // 同一条查询读取缓存和租约，以免跨两次读取误判刚保存并释放的任务。
          const state = await db.prepare(`
            SELECT
              EXISTS (SELECT 1 FROM transcripts WHERE cache_key = ?) AS ready,
              (SELECT deadline_at FROM jobs WHERE kind = 'transcript' AND resource_key = ?) AS deadlineAt
          `).bind(key, key).first<{ ready: number; deadlineAt: number | null }>();
          signal.throwIfAborted();
          if (state?.ready) return (await store.getTranscript(key))!;
          if (!state?.deadlineAt || state.deadlineAt <= Date.now()) {
            throw new ServiceError('共享字幕任务失败或已超时，请重试。', 504);
          }
          await delay(options.pollMs ?? 3000, signal);
        }
      }, request.signal);
    } catch (error) {
      if (error instanceof OperationTimeoutError) throw new ServiceError('字幕获取超时，请重试。', 504);
      throw error;
    }
  };
}
