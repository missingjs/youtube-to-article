import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createJobs } from '../server/jobs';
import type { Lease } from '../server/jobs';
import { seedSummaryArticle, summary } from './summary-fixture';

const lease = (owner: string): Lease => ({ kind: 'summary', key: 'article/section-1', owner, deadlineAt: Date.now() + 10000 });

describe('总结写入的数据库约束', () => {
  it('错误 owner、过期租约和旧任务都不能写入成功缓存', async () => {
    const store = await seedSummaryArticle();
    const article = (await store.getArticle('article'))!;
    const jobs = createJobs(env.DB);
    const old = lease('old');
    await jobs.acquire(old);
    expect(await store.saveSummary(article.id, 'section-1', summary, article.model, lease('wrong'))).toBe(false);
    await env.DB.prepare('UPDATE jobs SET deadline_at = 0').run();
    expect(await store.saveSummary(article.id, 'section-1', summary, article.model, old)).toBe(false);
    await jobs.acquire(lease('new'));
    expect(await store.saveSummary(article.id, 'section-1', summary, article.model, old)).toBe(false);
    expect(await store.getSummary(article.id, 'section-1')).toBeNull();
    expect(await store.saveSummary(article.id, 'section-1', summary, article.model, lease('new'))).toBe(true);
    expect(await store.saveSummary(article.id, 'section-1', { ...summary, Who: '覆盖尝试' }, article.model, lease('new'))).toBe(false);
    expect((await store.getSummary(article.id, 'section-1'))?.Who).toBe(summary.Who);
  });

  it('模型不匹配或文章不完整时拒绝保存', async () => {
    const store = await seedSummaryArticle();
    const jobs = createJobs(env.DB);
    const job = lease('owner');
    await jobs.acquire(job);
    expect(await store.saveSummary('article', 'section-1', summary, 'other-model', job)).toBe(false);
    const article = (await store.getArticle('article'))!;
    await env.DB.prepare("UPDATE articles SET status = 'failed' WHERE id = 'article'").run();
    expect(await store.saveSummary('article', 'section-1', summary, article.model, job)).toBe(false);
    expect(await store.getSummary('article', 'section-1')).toBeNull();
  });
});
