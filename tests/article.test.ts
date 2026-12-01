import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app';
import { createStore } from '../server/store';
import type { StreamEvent } from '../shared/types';
import { readSSE } from '../shared/sse';
import { delay } from '../shared/timeout';
import { defaultGeminiModel } from '../shared/model-options';
import { demoHeaders } from './access-fixture';

const first = '# 测试文章\n\n导语。\n\n## 第一章\n\n第一段。';
const second = '\n\n## 第二章\n\n第二段。';
let ctx: ExecutionContext;
beforeEach(() => { ctx = createExecutionContext(); });
afterEach(async () => { await waitOnExecutionContext(ctx); });

async function post(app: ReturnType<typeof createApp>, input: unknown = { source: 'sample' }) {
  return app.fetch(new Request('https://app.test/api/articles', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...await demoHeaders() }, body: JSON.stringify(input),
  }), env, ctx);
}
async function events(response: Response) {
  const values: StreamEvent[] = [];
  for await (const value of readSSE(response.body!)) {
    if (value.event !== 'heartbeat') values.push(JSON.parse(value.data));
  }
  return values;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const completeGenerator = async function* () { yield first; yield second; };

describe('文章生成 API', () => {
  it('正文实际增量输出，生成未结束时即可读取 delta，完成后持久化并可重新读取', async () => {
    const gate = deferred();
    const provider = vi.fn();
    const generator = vi.fn(async function* (transcript: string, requirements: string, _signal: AbortSignal, model: string) {
      expect(transcript.length).toBeGreaterThan(0);
      expect(requirements).toBe('面向开发者');
      expect(model).toBe('gemini-3.6-flash');
      yield first;
      await gate.promise;
      yield second;
    });
    const app = createApp({ generateArticle: generator, getTranscript: provider, checkpointMs: 0 });
    const response = await post(app, { source: 'sample', requirements: ' 面向开发者 ', model: 'gemini-3.6-flash' });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const iterator = readSSE(response.body!);
    const observed: StreamEvent[] = [];
    let id = '';
    while (true) {
      const { value } = await iterator.next();
      const event = JSON.parse(value!.data) as StreamEvent;
      observed.push(event);
      if (event.type === 'created') id = event.id;
      if (event.type === 'delta') break;
    }
    expect(observed.at(-1)).toEqual({ type: 'delta', text: first });
    expect((await createStore(env.DB).getArticle(id))?.status).toBe('generating');
    gate.resolve();
    for await (const value of iterator) observed.push(JSON.parse(value.data));
    const done = observed.at(-1);
    expect(done?.type).toBe('done');
    const savedResponse = await app.request(`/api/articles/${id}`, {}, env);
    const saved = await savedResponse.json() as Record<string, unknown>;
    expect(savedResponse.status).toBe(200);
    expect(saved.status).toBe('complete');
    expect(saved.model).toBe('gemini-3.6-flash');
    expect(saved.markdown).toBe(first + second);
    expect(saved.sections).toHaveLength(2);
    expect(saved).not.toHaveProperty('transcript');
    expect(saved).not.toHaveProperty('transcript_id');
    expect(provider).not.toHaveBeenCalled();
    expect((await env.DB.prepare('SELECT transcript_id FROM articles WHERE id = ?').bind(id).first())?.transcript_id).toBeTruthy();
  });

  it('同一视频生成独立文章，复用字幕，保存所选模型而非之后的环境配置', async () => {
    const provider = vi.fn(async () => '字幕全文');
    const app = createApp({ generateArticle: completeGenerator, getTranscript: provider });
    for (const url of ['https://youtu.be/xRh2sVcNXQ8?t=10', 'https://www.youtube.com/watch?v=xRh2sVcNXQ8']) {
      expect((await events(await post(app, { url }))).at(-1)?.type).toBe('done');
    }
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await env.DB.prepare('SELECT COUNT(*) FROM articles').first('COUNT(*)')).toBe(2);
    expect(await env.DB.prepare('SELECT COUNT(*) FROM transcripts').first('COUNT(*)')).toBe(1);
    const row = await env.DB.prepare('SELECT id FROM articles LIMIT 1').first<{ id: string }>();
    const response = await app.request(`/api/articles/${row!.id}`, {}, { ...env, GEMINI_MODEL: 'gemini-3.8-flash' });
    expect((await response.json() as { model: string }).model).toBe(defaultGeminiModel);
  });

  it('失败保留部分正文，错误不泄漏内部诊断，成功字幕仍可复用', async () => {
    const app = createApp({
      generateArticle: async function* () { yield first; throw new Error('AIza-sensitive-key'); },
      getTranscript: async () => '完整字幕',
    });
    const result = await events(await post(app, { url: 'https://youtu.be/xRh2sVcNXQ8' }));
    expect(result.at(-1)).toMatchObject({ type: 'error' });
    const row = await env.DB.prepare('SELECT status, markdown, error FROM articles').first();
    expect(row?.status).toBe('failed');
    expect(row?.markdown).toBe(first);
    expect(row?.error).not.toContain('AIza');
    expect(await env.DB.prepare('SELECT COUNT(*) FROM transcripts').first('COUNT(*)')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) FROM sections').first('COUNT(*)')).toBe(0);
  });

  it('读取端停止会终止本次文章并保存已收到正文', async () => {
    const gate = deferred();
    const app = createApp({ generateArticle: async function* () { yield first; await gate.promise; yield second; } });
    const response = await post(app);
    const iterator = readSSE(response.body!);
    while (true) {
      const { value } = await iterator.next();
      if ((JSON.parse(value!.data) as StreamEvent).type === 'delta') break;
    }
    await iterator.return(undefined);
    for (let i = 0; i < 100; i++) {
      const row = await env.DB.prepare('SELECT status, markdown FROM articles').first();
      if (row?.status === 'failed') { expect(row.markdown).toBe(first); gate.resolve(); return; }
      await delay(5, new AbortController().signal);
    }
    gate.resolve();
    throw new Error('取消后文章没有收敛为失败');
  });

  it('生成器不响应中止时仍按总截止时间结束，迟到内容不改变失败状态', async () => {
    const gate = deferred();
    const app = createApp({ articleTimeoutMs: 150, generateArticle: async function* () { yield first; await gate.promise; yield second; } });
    const result = await events(await post(app));
    expect(result.at(-1)).toMatchObject({ type: 'error', message: '文章生成超时，请重新生成。' });
    gate.resolve();
    await delay(5, new AbortController().signal);
    const row = await env.DB.prepare('SELECT status, markdown FROM articles').first();
    expect(row?.status).toBe('failed');
    expect(row?.markdown).toBe(first);
    expect(await env.DB.prepare('SELECT COUNT(*) FROM sections').first('COUNT(*)')).toBe(0);
  });

  it.each(['没有章节', '# 标题\n\n## 空章节'])('无有效结构时失败：%s', async markdown => {
    const app = createApp({ generateArticle: async function* () { yield markdown; } });
    expect((await events(await post(app))).at(-1)?.type).toBe('error');
    expect(await env.DB.prepare('SELECT status FROM articles').first('status')).toBe('failed');
  });

  it('输出超过存储预算时保留此前正文，不将截断结果标为成功', async () => {
    const app = createApp({ maxOutputBytes: new TextEncoder().encode(first).byteLength, generateArticle: completeGenerator });
    expect((await events(await post(app))).at(-1)?.type).toBe('error');
    expect(await env.DB.prepare('SELECT markdown FROM articles').first('markdown')).toBe(first);
    expect(await env.DB.prepare('SELECT status FROM articles').first('status')).toBe('failed');
  });

  it.each([null, [], { source: 'invalid' }, { source: 'sample', model: 'invalid' }, { source: 'sample', requirements: 'a'.repeat(4001) }, { url: 'https://example.com' }])('输入错误在流开始前拒绝', async input => {
    const generator = vi.fn(completeGenerator);
    const response = await post(createApp({ generateArticle: generator }), input);
    expect(response.status).toBe(400);
    expect(await env.DB.prepare('SELECT COUNT(*) FROM articles').first('COUNT(*)')).toBe(0);
    expect(generator).not.toHaveBeenCalled();
  });

  it('超大请求、非法 JSON、缺少模型密钥分别给出明确错误', async () => {
    const app = createApp();
    expect((await post(app, { source: 'sample', extra: 'a'.repeat(17000) })).status).toBe(413);
    expect((await app.request('/api/articles', { method: 'POST', body: '{', headers: await demoHeaders() }, env)).status).toBe(400);
    expect((await post(app)).status).toBe(503);
    expect((await app.request('/api/articles/missing', {}, env)).status).toBe(404);
  });
});
