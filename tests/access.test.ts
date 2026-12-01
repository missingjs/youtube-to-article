import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app';
import { requireGenerationAccess, reserveGeneration } from '../server/access';
import type { Bindings } from '../server/config';
import { seedSummaryArticle, summary } from './summary-fixture';
import { demoHeaders, testDemoPassword } from './access-fixture';
import { readSSE } from '../shared/sse';

let contexts: ExecutionContext[];
beforeEach(() => { contexts = []; });
afterEach(async () => { await Promise.all(contexts.map(waitOnExecutionContext)); });
async function call(app: ReturnType<typeof createApp>, path: string, init: RequestInit = {}, bindings: Bindings = env) {
  const ctx = createExecutionContext(); contexts.push(ctx);
  return app.fetch(new Request(`https://app.test${path}`, init), bindings, ctx);
}
const configured = (overrides: Partial<Bindings> = {}): Bindings => ({ ...env, ...overrides });
const client = (ip = '192.0.2.1', headers: Record<string, string> = {}) => new Request('https://app.test/api/articles', { headers: { 'CF-Connecting-IP': ip, ...headers } });
const markdown = '# 标题\n\n导语\n\n## 章节\n正文';

describe('演示访问', () => {
  it('匿名可阅读共享历史、文章和已有总结，不公开口令或凭据', async () => {
    await seedSummaryArticle();
    const app = createApp({ generateSummary: async () => summary, logSummary: () => {} });
    const generated = await call(app, '/api/articles/article/sections/section-1/summary', { method: 'POST', headers: await demoHeaders() });
    expect(generated.status).toBe(200);
    const response = await call(app, '/api/articles/article');
    const article = await response.json() as { summaries: Record<string, unknown> };
    expect(article.summaries['section-1']).toEqual(summary);
    expect((await call(app, '/api/articles')).status).toBe(200);
    const policy = await call(app, '/api/access');
    expect(policy.headers.get('Cache-Control')).toBe('no-store');
    const text = await policy.text();
    expect(JSON.parse(text).configured).toBe(true);
    expect(text.includes(testDemoPassword)).toBe(false);
    expect(text).not.toContain('token');
  });

  it('未配置或过短口令时拒绝生成，口令和鉴权都不能省略', async () => {
    const generate = vi.fn(async function* () { yield markdown; });
    const app = createApp({ generateArticle: generate });
    for (const password of [undefined, '', 'short']) {
      const bindings = configured({ DEMO_PASSWORD: password });
      const response = await call(app, '/api/articles', { method: 'POST', body: '{}' }, bindings);
      expect(response.status).toBe(503);
      expect((await (await call(app, '/api/access', {}, bindings)).json() as { configured: boolean }).configured).toBe(false);
    }
    expect((await call(app, '/api/articles', { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await call(app, '/api/articles/article/sections/section-1/summary', { method: 'POST' })).status).toBe(401);
    expect(generate).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) FROM articles').first('COUNT(*)')).toBe(0);
  });

  it('正确口令获取签名凭据，支持中文口令；修改凭据或轮换口令均失效', async () => {
    const password = '这是只用于测试的中文演示口令';
    const bindings = configured({ DEMO_PASSWORD: password });
    const app = createApp();
    const response = await call(app, '/api/access/unlock', { method: 'POST', body: JSON.stringify({ password }) }, bindings);
    expect(response.status).toBe(200);
    const value = await response.json() as { token: string; expiresAt: number };
    expect(value.token.includes(password)).toBe(false);
    expect(value.expiresAt).toBeGreaterThan(Date.now());
    const headers = { Authorization: `Bearer ${value.token}` };
    await expect(requireGenerationAccess(client('192.0.2.1', headers), bindings, 'article')).resolves.toBeUndefined();
    const tampered = value.token.replace(/^v1\.\d+/, 'v1.9999999999');
    await expect(requireGenerationAccess(client('192.0.2.2', { Authorization: `Bearer ${tampered}` }), bindings, 'article')).rejects.toMatchObject({ status: 401 });
    await expect(requireGenerationAccess(client('192.0.2.3', headers), configured({ DEMO_PASSWORD: 'another-demo-password' }), 'article')).rejects.toMatchObject({ status: 401 });
    const expired = value.token.replace(/^v1\.\d+/, 'v1.1000000000');
    await expect(requireGenerationAccess(client('192.0.2.4', { Authorization: `Bearer ${expired}` }), bindings, 'article')).rejects.toMatchObject({ status: 401 });
  });

  it('口令验证频率受限，错误不回显输入内容', async () => {
    const app = createApp();
    const bindings = configured({ UNLOCK_RATE_LIMIT: '2' });
    for (let i = 0; i < 2; i++) {
      const response = await call(app, '/api/access/unlock', { method: 'POST', body: JSON.stringify({ password: 'wrong-private-input' }) }, bindings);
      expect(response.status).toBe(401);
      expect(await response.text()).not.toContain('wrong-private-input');
    }
    const limited = await call(app, '/api/access/unlock', { method: 'POST', body: JSON.stringify({ password: testDemoPassword }) }, bindings);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('不接受公开 HTTP 地址上的口令提交', async () => {
    const app = createApp();
    const response = await app.request('http://app.test/api/access/unlock', { method: 'POST', body: JSON.stringify({ password: testDemoPassword }) }, env);
    expect(response.status).toBe(403);
  });
});

describe('分钟和每日额度', () => {
  it('相同 IP 跨实例严格限频，不同 IP 独立，数据库中不保存原始 IP', async () => {
    const bindings = configured({ ARTICLE_RATE_LIMIT: '2' });
    const headers = await demoHeaders();
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => requireGenerationAccess(client('192.0.2.21', headers), bindings, 'article')));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(2);
    await expect(requireGenerationAccess(client('192.0.2.22', headers), bindings, 'article')).resolves.toBeUndefined();
    const rows = await env.DB.prepare('SELECT subject, count FROM usage_counters').all();
    expect(JSON.stringify(rows.results)).not.toContain('192.0.2.');
  });

  it('伪造 X-Forwarded-For 不能避开 CF 连接 IP 限制', async () => {
    const bindings = configured({ ARTICLE_RATE_LIMIT: '1' });
    const auth = await demoHeaders();
    await requireGenerationAccess(client('192.0.2.31', { ...auth, 'X-Forwarded-For': '198.51.100.1' }), bindings, 'article');
    await expect(requireGenerationAccess(client('192.0.2.31', { ...auth, 'X-Forwarded-For': '198.51.100.2' }), bindings, 'article')).rejects.toMatchObject({ status: 429 });
  });

  it('全站每日额度原子预留，不同种类分别计数', async () => {
    const bindings = configured({ DAILY_ARTICLE_LIMIT: '3', DAILY_SUMMARY_LIMIT: '1' });
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => reserveGeneration(bindings, 'article')));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(3);
    await expect(reserveGeneration(bindings, 'article')).rejects.toMatchObject({ status: 429 });
    await expect(reserveGeneration(bindings, 'summary')).resolves.toBeUndefined();
    await expect(reserveGeneration(bindings, 'summary')).rejects.toMatchObject({ status: 429 });
  });

  it('文章额度耗尽时不创建文章，也不获取字幕或启动模型', async () => {
    const generate = vi.fn(async function* () { yield markdown; });
    const transcript = vi.fn(async () => '字幕');
    const app = createApp({ generateArticle: generate, getTranscript: transcript });
    const response = await call(app, '/api/articles', { method: 'POST', headers: await demoHeaders(), body: JSON.stringify({ url: 'https://youtu.be/xRh2sVcNXQ8' }) }, configured({ DAILY_ARTICLE_LIMIT: '0' }));
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(generate).not.toHaveBeenCalled(); expect(transcript).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) FROM articles').first('COUNT(*)')).toBe(0);
  });

  it('真实生成路径失败后不返还每日额度，后续请求不再调用模型', async () => {
    const generate = vi.fn(async function* () { throw new Error('upstream unavailable'); yield markdown; });
    const app = createApp({ generateArticle: generate });
    const bindings = configured({ DAILY_ARTICLE_LIMIT: '1' });
    const init = { method: 'POST', headers: await demoHeaders(), body: JSON.stringify({ source: 'sample' }) };
    const first = await call(app, '/api/articles', init, bindings);
    const stream = await first.text();
    expect(stream).toContain('"type":"error"');
    const second = await call(app, '/api/articles', init, bindings);
    expect(second.status).toBe(429);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await env.DB.prepare("SELECT count FROM usage_counters WHERE scope = 'article-day'").first('count')).toBe(1);
  });

  it('额度存储故障时拒绝请求，不启动上游调用', async () => {
    const generate = vi.fn(async function* () { yield markdown; });
    await env.DB.prepare('DROP TABLE usage_counters').run();
    const response = await call(createApp({ generateArticle: generate }), '/api/articles', {
      method: 'POST', headers: await demoHeaders(), body: JSON.stringify({ source: 'sample' }),
    });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('usage_counters');
    expect(generate).not.toHaveBeenCalled();
  });

  it('总结命中缓存或共享任务不重复占用每日额度，额度耗尽仍可读已有结果', async () => {
    await seedSummaryArticle();
    const generate = vi.fn(async () => summary);
    const app = createApp({ generateSummary: generate, summaryPollMs: 1, logSummary: () => {} });
    const path = '/api/articles/article/sections/section-1/summary';
    const bindings = configured({ DAILY_SUMMARY_LIMIT: '1' });
    const auth = await demoHeaders();
    const responses = await Promise.all(Array.from({ length: 4 }, () => call(app, path, { method: 'POST', headers: auth }, bindings)));
    expect(responses.map(response => response.status)).toEqual([200, 200, 200, 200]);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await env.DB.prepare("SELECT count FROM usage_counters WHERE scope = 'summary-day'").first('count')).toBe(1);
    expect((await call(app, '/api/articles/article/sections/section-2/summary', { method: 'POST', headers: auth }, bindings)).status).toBe(429);
    expect((await call(app, path, { method: 'POST', headers: auth }, configured({ DAILY_SUMMARY_LIMIT: '0' }))).status).toBe(200);
    expect((await call(app, '/api/articles/article')).status).toBe(200);
  });

  it('开关关闭或配置无效时拒绝新调用，保留公开读取', async () => {
    await seedSummaryArticle();
    const bindings = configured({ GENERATION_ENABLED: 'false' });
    await expect(reserveGeneration(bindings, 'article')).rejects.toMatchObject({ status: 503 });
    await expect(reserveGeneration(configured({ DAILY_ARTICLE_LIMIT: '-1' }), 'article')).rejects.toMatchObject({ status: 503 });
    expect((await call(createApp(), '/api/articles/article', {}, bindings)).status).toBe(200);
  });

  it('UTC 日期切换使用独立桶，旧计数不影响新一天', async () => {
    const old = Math.floor(Date.now() / 86400000) - 1;
    await env.DB.prepare("INSERT INTO usage_counters VALUES ('article-day', ?, 'global', 999, ?)").bind(old, Date.now() + 10000).run();
    await expect(reserveGeneration(configured({ DAILY_ARTICLE_LIMIT: '1' }), 'article')).resolves.toBeUndefined();
    await expect(reserveGeneration(configured({ DAILY_ARTICLE_LIMIT: '1' }), 'article')).rejects.toMatchObject({ status: 429 });
  });

  it('有效凭据能完成受保护的流式生成', async () => {
    const app = createApp({ generateArticle: async function* () { yield markdown; } });
    const response = await call(app, '/api/articles', { method: 'POST', headers: await demoHeaders(), body: JSON.stringify({ source: 'sample' }) });
    expect(response.status).toBe(200);
    let complete = false;
    for await (const message of readSSE(response.body!)) {
      if (JSON.parse(message.data).type === 'done') complete = true;
    }
    expect(complete).toBe(true);
  });
});
