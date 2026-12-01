import type { Summary } from '../shared/types';
import { parseSummary } from '../shared/summary';
import { delay, OperationTimeoutError, withDeadline } from '../shared/timeout';
import { createStore } from './store';
import { createJobs } from './jobs';
import type { Lease } from './jobs';
import { ServiceError } from './errors';
import type { SummaryGenerator } from './gemini';

export type SummaryLog = {
  scope: 'summary'; event: 'start' | 'success' | 'failure' | 'timeout' | 'cache_hit' | 'shared';
  articleId: string; sectionId: string; elapsedMs: number;
  errorCategory?: 'timeout' | 'generation_or_storage';
};

export async function summarizeSection(options: {
  db: D1Database; articleId: string; sectionId: string; generate: SummaryGenerator;
  waitUntil: (task: Promise<unknown>) => void; signal?: AbortSignal;
  timeoutMs?: number; pollMs?: number; log?: (entry: SummaryLog) => void;
  beforeGenerate?: () => Promise<void>;
}): Promise<Summary> {
  const start = Date.now();
  const deadlineAt = start + (options.timeoutMs ?? 90_000);
  const store = createStore(options.db);
  const jobs = createJobs(options.db);
  const key = `${options.articleId}/${options.sectionId}`;
  let owned = false;
  const log = (event: SummaryLog['event'], errorCategory?: SummaryLog['errorCategory']) => {
    const entry: SummaryLog = {
      scope: 'summary', event, articleId: options.articleId, sectionId: options.sectionId,
      elapsedMs: Date.now() - start, ...(errorCategory ? { errorCategory } : {}),
    };
    try { (options.log ?? (value => console.info(JSON.stringify(value))))(entry); } catch { /* 诊断不能影响业务结果。 */ }
  };

  try {
    return await withDeadline(deadlineAt, async signal => {
      const article = await store.getArticle(options.articleId);
      signal.throwIfAborted();
      if (!article) throw new ServiceError('文章不存在。', 404);
      if (article.status !== 'complete') throw new ServiceError('请等待文章完整生成后再总结。', 409);
      const section = article.sections.find(section => section.id === options.sectionId);
      if (!section) throw new ServiceError('章节不存在。', 404);
      const cached = await store.getSummary(options.articleId, options.sectionId);
      signal.throwIfAborted();
      if (cached) { log('cache_hit'); return cached; }
      const lease: Lease = { kind: 'summary', key, owner: crypto.randomUUID(), deadlineAt };
      const acquired = await jobs.acquire(lease);
      if (signal.aborted) {
        if (acquired) await jobs.release(lease);
        signal.throwIfAborted();
      }
      if (acquired) {
        owned = true;
        const task = withDeadline(deadlineAt, async workSignal => {
          const existing = await store.getSummary(options.articleId, options.sectionId);
          workSignal.throwIfAborted();
          if (existing) { log('cache_hit'); return existing; }
          const transcript = await store.getArticleTranscript(article.id);
          workSignal.throwIfAborted();
          if (!transcript?.trim()) throw new ServiceError('文章上下文不完整，请联系部署者。', 503);
          await options.beforeGenerate?.();
          workSignal.throwIfAborted();
          log('start');
          const value = await options.generate({ transcript, markdown: article.markdown, section, model: article.model }, workSignal);
          workSignal.throwIfAborted();
          let summary: Summary;
          try { summary = parseSummary(value); } catch { throw new ServiceError('模型返回的总结格式不完整或内容过长，请重试。', 502); }
          await store.saveSummary(article.id, section.id, summary, article.model, lease);
          workSignal.throwIfAborted();
          const saved = await store.getSummary(article.id, section.id);
          if (!saved) throw new ServiceError('章节总结任务已失效，请重试。', 504);
          log('success');
          return saved;
        }).catch(error => {
          const timeout = error instanceof OperationTimeoutError || (error instanceof ServiceError && error.status === 504);
          log(timeout ? 'timeout' : 'failure', timeout ? 'timeout' : 'generation_or_storage');
          throw error;
        }).finally(() => jobs.release(lease));
        options.waitUntil(task.catch(() => {}));
        return task;
      }

      log('shared');
      while (true) {
        const state = await options.db.prepare(`
          SELECT EXISTS (SELECT 1 FROM summaries WHERE article_id = ? AND section_id = ?) AS ready,
            (SELECT deadline_at FROM jobs WHERE kind = 'summary' AND resource_key = ?) AS deadlineAt
        `).bind(article.id, section.id, key).first<{ ready: number; deadlineAt: number | null }>();
        signal.throwIfAborted();
        if (state?.ready) return (await store.getSummary(article.id, section.id))!;
        if (!state?.deadlineAt || state.deadlineAt <= Date.now()) throw new ServiceError('共享章节总结失败或已超时，请重试。', 504);
        await delay(options.pollMs ?? 3000, signal);
      }
    }, options.signal);
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason;
    if (error instanceof OperationTimeoutError) {
      if (!owned) log('timeout', 'timeout');
      throw new ServiceError('章节总结超时，请重试。', 504);
    }
    if (error instanceof ServiceError) {
      if (!owned && error.status === 504) log('timeout', 'timeout');
      throw error;
    }
    if (!owned) log('failure', 'generation_or_storage');
    throw new ServiceError('章节总结生成或保存失败，请稍后重试。', 502);
  }
}
