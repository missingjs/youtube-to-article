import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import { createStore } from './store';
import { ServiceError } from './errors';
import { parseArticleInput } from './content';
import { resolveModel } from './config';
import type { Bindings } from './config';
import { geminiModels } from '../shared/model-options';
import { createArticleGenerator, createSummaryGenerator } from './gemini';
import type { ArticleGenerator, SummaryGenerator } from './gemini';
import { createSupadataClient } from './transcript';
import type { TranscriptProvider } from './transcript';
import { generateAndSaveArticle } from './articles';
import { summarizeSection } from './summaries';
import type { SummaryLog } from './summaries';
import { accessPolicy, requireGenerationAccess, reserveGeneration, unlockDemo } from './access';

export function createApp(options: {
  generateArticle?: ArticleGenerator;
  getTranscript?: TranscriptProvider;
  articleTimeoutMs?: number;
  checkpointMs?: number;
  maxOutputBytes?: number;
  generateSummary?: SummaryGenerator;
  summaryTimeoutMs?: number;
  summaryPollMs?: number;
  logSummary?: (entry: SummaryLog) => void;
} = {}) {
  const app = new Hono<{ Bindings: Bindings }>();

  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.use('/api/*', bodyLimit({ maxSize: 16 * 1024, onError: c => c.json({ error: '请求内容过长。' }, 413) }));

  app.get('/api/health', async (c) => {
    try {
      await createStore(c.env.DB).checkReady();
      return c.json({ ok: true as const });
    } catch {
      return c.json({ error: '数据库尚未就绪，请检查连接和数据库迁移。' }, 503);
    }
  });

  app.get('/api/articles', async (c) => {
    await createStore(c.env.DB).expireArticles();
    return c.json(await createStore(c.env.DB).listArticles());
  });

  app.get('/api/models', c => c.json({ models: geminiModels, defaultModel: resolveModel(undefined, c.env.GEMINI_MODEL) }));

  app.get('/api/access', c => c.json(accessPolicy(c.env)));
  app.post('/api/access/unlock', async c => {
    let value: unknown;
    try { value = await c.req.json(); } catch { return c.json({ error: '请求 JSON 格式错误。' }, 400); }
    const password = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>).password : undefined;
    return c.json(await unlockDemo(c.req.raw, c.env, password));
  });

  app.get('/api/articles/:id', async c => {
    const store = createStore(c.env.DB);
    await store.expireArticles();
    const article = await store.getArticle(c.req.param('id'));
    return article ? c.json(article) : c.json({ error: '文章不存在。' }, 404);
  });

  app.post('/api/articles', async c => {
    await requireGenerationAccess(c.req.raw, c.env, 'article');
    let value: unknown;
    try { value = await c.req.json(); } catch { return c.json({ error: '请求 JSON 格式错误。' }, 400); }
    const input = parseArticleInput(value, c.env.GEMINI_MODEL);
    if (!options.generateArticle && !c.env.GEMINI_API_KEY?.trim()) {
      return c.json({ error: '文章生成服务尚未配置，请联系部署者。' }, 503);
    }
    await reserveGeneration(c.env, 'article');
    const id = crypto.randomUUID();
    const deadlineAt = Date.now() + (options.articleTimeoutMs ?? 300_000);
    await createStore(c.env.DB).createArticle(id, input, deadlineAt);
    const response = streamSSE(c, async stream => {
      const controller = new AbortController();
      const abort = () => { controller.abort(); if (!stream.aborted) stream.abort(); };
      stream.onAbort(abort);
      c.req.raw.signal.addEventListener('abort', abort, { once: true });
      if (c.req.raw.signal.aborted) abort();
      let heartbeatBusy = false;
      const heartbeat = setInterval(() => {
        if (heartbeatBusy || controller.signal.aborted) return;
        heartbeatBusy = true;
        void stream.writeSSE({ event: 'heartbeat', data: '{}' }).catch(abort).finally(() => { heartbeatBusy = false; });
      }, 15_000);
      try {
        const task = generateAndSaveArticle({
          db: c.env.DB, id, input, deadlineAt, signal: controller.signal,
          waitUntil: task => c.executionCtx.waitUntil(task),
          send: async event => {
            controller.signal.throwIfAborted();
            await stream.writeSSE({ data: JSON.stringify(event) });
            controller.signal.throwIfAborted();
          },
          generate: options.generateArticle ?? createArticleGenerator({ apiKey: c.env.GEMINI_API_KEY }),
          transcript: options.getTranscript ?? createSupadataClient({ apiKey: c.env.SUPADATA_API_KEY }),
          checkpointMs: options.checkpointMs, maxOutputBytes: options.maxOutputBytes,
        });
        c.executionCtx.waitUntil(task.catch(() => {}));
        await task;
      } finally {
        clearInterval(heartbeat);
        c.req.raw.signal.removeEventListener('abort', abort);
      }
    });
    response.headers.set('Cache-Control', 'no-store');
    return response;
  });

  app.post('/api/articles/:id/sections/:sectionId/summary', async c => {
    await requireGenerationAccess(c.req.raw, c.env, 'summary');
    if ((await c.req.text()).trim()) return c.json({ error: '章节总结只接受文章和章节标识，请勿提交正文。' }, 400);
    const summary = await summarizeSection({
      db: c.env.DB, articleId: c.req.param('id'), sectionId: c.req.param('sectionId'),
      generate: options.generateSummary ?? createSummaryGenerator({ apiKey: c.env.GEMINI_API_KEY }),
      waitUntil: task => c.executionCtx.waitUntil(task), signal: c.req.raw.signal,
      timeoutMs: options.summaryTimeoutMs, pollMs: options.summaryPollMs, log: options.logSummary,
      beforeGenerate: () => reserveGeneration(c.env, 'summary'),
    });
    return c.json(summary);
  });

  app.all('/api/*', (c) => c.json({ error: '接口不存在。' }, 404));
  app.all('/api', (c) => c.json({ error: '接口不存在。' }, 404));
  app.notFound((c) => c.env.ASSETS.fetch(c.req.raw));
  app.onError((error, c) => {
    if (error instanceof ServiceError) {
      if (error.retryAfter) c.header('Retry-After', String(error.retryAfter));
      return c.json({ error: error.message }, error.status);
    }
    return c.json({ error: '服务发生错误，请稍后重试。' }, 500);
  });

  return app;
}
