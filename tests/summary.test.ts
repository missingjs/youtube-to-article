import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app';
import { summarizeSection } from '../server/summaries';
import type { SummaryContext } from '../server/gemini';
import { defaultGeminiModel } from '../shared/model-options';
import { delay } from '../shared/timeout';
import { createStore } from '../server/store';
import { seedSummaryArticle, articleMarkdown, transcriptContent, summary } from './summary-fixture';
import { demoHeaders } from './access-fixture';

let contexts: ExecutionContext[];
beforeEach(() => { contexts = []; });
afterEach(async () => { await Promise.all(contexts.map(waitOnExecutionContext)); });
function context() { const ctx = createExecutionContext(); contexts.push(ctx); return ctx; }
async function request(app: ReturnType<typeof createApp>, articleId = 'article', sectionId = 'section-1', body?: string) {
  return app.fetch(new Request(`https://app.test/api/articles/${articleId}/sections/${sectionId}/summary`, { method: 'POST', body, headers: await demoHeaders() }), env, context());
}
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('章节总结接口', () => {
  it('使用服务端字幕、全文和章节及文章模型，返回固定六字段并持久保存', async () => {
    await seedSummaryArticle();
    const generate = vi.fn(async (input: SummaryContext) => {
      expect(input.transcript).toBe(transcriptContent);
      expect(input.markdown).toBe(articleMarkdown);
      expect(input.section).toEqual({ id: 'section-1', title: '讨论', markdown: '第一章内容。' });
      expect(input.model).toBe(defaultGeminiModel);
      return summary;
    });
    const log = vi.fn();
    const app = createApp({ generateSummary: generate, logSummary: log });
    const response = await app.fetch(new Request('https://app.test/api/articles/article/sections/section-1/summary', { method: 'POST', headers: await demoHeaders() }), {
      ...env, GEMINI_MODEL: 'gemini-3.8-flash',
    }, context());
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual(summary);
    const reopened = await (await app.request('/api/articles/article', {}, env)).json() as { summaries: Record<string, unknown> };
    expect(reopened.summaries['section-1']).toEqual(summary);
    const metadata = await env.DB.prepare('SELECT model, prompt_version FROM summaries').first();
    expect(metadata).toEqual({ model: defaultGeminiModel, prompt_version: 'summary-v1' });
    expect(log.mock.calls.map(([value]) => value.event)).toEqual(['start', 'success']);
    expect(JSON.stringify(log.mock.calls)).not.toContain(transcriptContent);
    expect(JSON.stringify(log.mock.calls)).not.toContain(articleMarkdown);
  });

  it('成功缓存跨 app 实例复用，密钥或上下文不再可用也无需重新调用模型', async () => {
    await seedSummaryArticle();
    const generator = vi.fn(async () => summary);
    expect((await request(createApp({ generateSummary: generator, logSummary: () => {} }))).status).toBe(200);
    await env.DB.prepare("UPDATE articles SET transcript_id = NULL WHERE id = 'article'").run();
    const log = vi.fn();
    const response = await request(createApp({ logSummary: log }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(summary);
    expect(generator).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.map(([value]) => value.event)).toEqual(['cache_hit']);
  });

  it('独立 app 请求合并同章节任务，只调用一次模型', async () => {
    await seedSummaryArticle();
    const started = deferred();
    const waiting = deferred();
    const gate = deferred();
    const generator = vi.fn(async () => { started.resolve(); await gate.promise; return summary; });
    const owner = request(createApp({ generateSummary: generator, summaryPollMs: 1, logSummary: () => {} }));
    await started.promise;
    const follower = request(createApp({ generateSummary: generator, summaryPollMs: 1, logSummary: entry => { if (entry.event === 'shared') waiting.resolve(); } }));
    await waiting.promise;
    gate.resolve();
    const results = await Promise.all([owner, follower]);
    for (const response of results) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(summary);
    }
    expect(generator).toHaveBeenCalledTimes(1);
  });

  it('同名的不同章节并发保存互不覆盖，不改写文章', async () => {
    const store = await seedSummaryArticle();
    const generator = vi.fn(async (input: SummaryContext) => ({ ...summary, What: input.section.id }));
    const app = createApp({ generateSummary: generator, logSummary: () => {} });
    const results = await Promise.all([request(app), request(app, 'article', 'section-2')]);
    expect(results.map(result => result.status)).toEqual([200, 200]);
    const article = await store.getArticle('article');
    expect(article?.summaries['section-1'].What).toBe('section-1');
    expect(article?.summaries['section-2'].What).toBe('section-2');
    expect(article?.markdown).toBe(articleMarkdown);
    expect(generator).toHaveBeenCalledTimes(2);
  });

  it('不存在的文章、章节及未完成文章被拒绝，前端不能提交全文覆盖上下文', async () => {
    await seedSummaryArticle();
    const generate = vi.fn(async () => summary);
    const app = createApp({ generateSummary: generate, logSummary: () => {} });
    expect((await request(app, 'missing')).status).toBe(404);
    expect((await request(app, 'article', 'missing')).status).toBe(404);
    expect((await request(app, 'article', 'section-1', JSON.stringify({ markdown: '伪造全文', transcript: '伪造字幕' }))).status).toBe(400);
    await env.DB.prepare("UPDATE articles SET status = 'failed' WHERE id = 'article'").run();
    expect((await request(app)).status).toBe(409);
    expect(generate).not.toHaveBeenCalled();
  });

  it('缺少上下文或密钥时返回明确错误，不保存失败缓存', async () => {
    await seedSummaryArticle();
    expect((await request(createApp({ logSummary: () => {} }))).status).toBe(503);
    await env.DB.prepare("UPDATE articles SET transcript_id = NULL WHERE id = 'article'").run();
    const generate = vi.fn(async () => summary);
    expect((await request(createApp({ generateSummary: generate, logSummary: () => {} }))).status).toBe(503);
    expect(generate).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) FROM summaries').first('COUNT(*)')).toBe(0);
  });

  it('非法结构和生成失败不缓存，错误与日志不包含内部信息，用户可重试', async () => {
    await seedSummaryArticle();
    const generate = vi.fn().mockRejectedValueOnce(new Error('AIza-sensitive-key'))
      .mockResolvedValueOnce({ Who: '' }).mockResolvedValueOnce(summary);
    const log = vi.fn();
    const app = createApp({ generateSummary: generate, logSummary: log });
    const first = await request(app);
    expect(first.status).toBe(502);
    expect(await first.text()).not.toContain('AIza');
    expect((await request(app)).status).toBe(502);
    expect(await env.DB.prepare('SELECT COUNT(*) FROM summaries').first('COUNT(*)')).toBe(0);
    expect((await request(app)).status).toBe(200);
    expect(JSON.stringify(log.mock.calls)).not.toContain('AIza');
    expect(generate).toHaveBeenCalledTimes(3);
  });

  it('超时恢复重试，忽略中止的迟到结果不能写入或清理新租约', async () => {
    const store = await seedSummaryArticle();
    const late = deferred();
    const returned = deferred();
    const old = createApp({ summaryTimeoutMs: 300, logSummary: () => {}, generateSummary: async () => {
      await late.promise; returned.resolve(); return { ...summary, Who: '迟到结果' };
    } });
    expect((await request(old)).status).toBe(504);
    await Promise.all(contexts.map(waitOnExecutionContext));
    expect(await store.getSummary('article', 'section-1')).toBeNull();
    const started = deferred();
    const release = deferred();
    const next = request(createApp({ logSummary: () => {}, generateSummary: async () => {
      started.resolve(); await release.promise; return { ...summary, Who: '新结果' };
    } }));
    await started.promise;
    const owner = await env.DB.prepare("SELECT owner_token FROM jobs WHERE kind = 'summary'").first('owner_token');
    late.resolve(); await returned.promise;
    await delay(1, new AbortController().signal);
    expect(await env.DB.prepare("SELECT owner_token FROM jobs WHERE kind = 'summary'").first('owner_token')).toBe(owner);
    expect(await store.getSummary('article', 'section-1')).toBeNull();
    release.resolve();
    expect((await next).status).toBe(200);
    expect((await store.getSummary('article', 'section-1'))?.Who).toBe('新结果');
  });

  it('发起者离开只取消自己的等待，共享任务继续服务其他请求', async () => {
    await seedSummaryArticle();
    const started = deferred();
    const waiting = deferred();
    const gate = deferred();
    let workSignal!: AbortSignal;
    const generate = vi.fn(async (_input: SummaryContext, signal: AbortSignal) => {
      workSignal = signal; started.resolve(); await gate.promise; return summary;
    });
    const abort = new AbortController();
    const reason = new Error('离开章节');
    const ownerContext = context();
    const owner = summarizeSection({ db: env.DB, articleId: 'article', sectionId: 'section-1', generate, signal: abort.signal,
      waitUntil: task => ownerContext.waitUntil(task), log: () => {}, pollMs: 1 });
    const rejected = expect(owner).rejects.toBe(reason);
    await started.promise;
    const followerContext = context();
    const follower = summarizeSection({ db: env.DB, articleId: 'article', sectionId: 'section-1', generate,
      waitUntil: task => followerContext.waitUntil(task), pollMs: 1, log: entry => { if (entry.event === 'shared') waiting.resolve(); } });
    await waiting.promise;
    abort.abort(reason); await rejected;
    expect(workSignal.aborted).toBe(false);
    gate.resolve();
    expect(await follower).toEqual(summary);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('保存失败不返回成功，恢复存储后可重试', async () => {
    await seedSummaryArticle();
    await env.DB.prepare("CREATE TRIGGER block_summary BEFORE INSERT ON summaries BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END").run();
    const app = createApp({ generateSummary: async () => summary, logSummary: () => {} });
    expect((await request(app)).status).toBe(502);
    expect(await createStore(env.DB).getSummary('article', 'section-1')).toBeNull();
    await env.DB.prepare('DROP TRIGGER block_summary').run();
    expect((await request(app)).status).toBe(200);
  });

  it('共享任务失效时明确失败，不在同次请求内启动重复生成', async () => {
    await seedSummaryArticle();
    await env.DB.prepare("INSERT INTO jobs VALUES ('summary', 'article/section-1', 'other', ?)").bind(Date.now() + 10000).run();
    const generate = vi.fn(async () => summary);
    let expire: Promise<unknown> | undefined;
    const app = createApp({ generateSummary: generate, summaryPollMs: 1, logSummary: entry => {
      if (entry.event === 'shared') expire = env.DB.prepare("UPDATE jobs SET deadline_at = 0 WHERE kind = 'summary'").run();
    } });
    expect((await request(app)).status).toBe(504);
    await expire;
    expect(generate).not.toHaveBeenCalled();
  });
});
