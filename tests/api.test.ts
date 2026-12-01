import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createApp } from '../server/app';

describe('Worker API 与 D1', () => {
  it('迁移后健康检查就绪，历史为空', async () => {
    const response = await exports.default.fetch('https://app.test/api/health');
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ ok: true });

    const history = await exports.default.fetch('https://app.test/api/articles');
    expect(history.status).toBe(200);
    expect(await history.json()).toEqual([]);
  });

  it('数据库缺少业务表时报告不可用', async () => {
    // 只修改本测试的本地隔离数据库，下一项测试会重新迁移。
    await env.DB.prepare('ALTER TABLE articles RENAME TO unavailable_articles').run();
    const response = await exports.default.fetch('https://app.test/api/health');
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: '数据库尚未就绪，请检查连接和数据库迁移。' });
  });

  it('写入 D1 后能经 API 读取最近 30 条，时间相同按 ID 排序，不暴露正文', async () => {
    await env.DB.batch(Array.from({ length: 32 }, (_, index) => {
      const id = String(index).padStart(2, '0');
      return env.DB.prepare(`
        INSERT INTO articles (
          id, source, model, prompt_version, title, markdown, status,
          created_at, updated_at, deadline_at
        ) VALUES (?, 'sample', 'test-model', 'v1', ?, 'private body', 'failed', ?, ?, 0)
      `).bind(id, index === 31 ? '' : `文章 ${id}`, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    }));

    const response = await exports.default.fetch('https://app.test/api/articles');
    const items = await response.json() as Array<Record<string, unknown>>;
    expect(response.status).toBe(200);
    expect(items).toHaveLength(30);
    expect(items[0]).toEqual({
      id: '31', url: '', source: 'sample', title: '未完成的文章',
      status: 'failed', createdAt: '2026-12-01T00:00:00.000Z',
    });
    expect(items.at(-1)?.id).toBe('02');
    expect(items.every(item => !('markdown' in item) && !('transcript' in item))).toBe(true);
  });

  it('未知 API 和不支持的方法返回 JSON 404，不回退到页面', async () => {
    for (const [path, method] of [['/api/missing', 'GET'], ['/api/health', 'POST'], ['/api', 'GET']]) {
      const response = await exports.default.fetch(`https://app.test${path}`, { method });
      expect(response.status).toBe(404);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(await response.json()).toEqual({ error: '接口不存在。' });
    }
  });

  it('存储异常不向用户返回底层错误或密钥', async () => {
    const app = createApp();
    const response = await app.request('/api/articles', {}, {
      ...env,
      DB: { prepare() { throw new Error('credential-secret'); } } as unknown as D1Database,
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: '服务发生错误，请稍后重试。' });
  });
});
