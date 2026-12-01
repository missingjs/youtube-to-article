import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

async function insertArticle() {
  await env.DB.prepare(`
    INSERT INTO articles (
      id, source, model, prompt_version, status, created_at, updated_at, deadline_at
    ) VALUES ('article', 'sample', 'test-model', 'v1', 'generating', '2026-12-01', '2026-12-01', 0)
  `).run();
}

describe('数据库迁移与约束', () => {
  it('拒绝非法文章状态和不存在的字幕引用', async () => {
    await insertArticle();
    await expect(env.DB.prepare("UPDATE articles SET status = 'invalid' WHERE id = 'article'").run()).rejects.toThrow();
    await expect(env.DB.prepare("UPDATE articles SET transcript_id = 'missing' WHERE id = 'article'").run()).rejects.toThrow();
  });

  it('批处理失败回滚整组写入，不留下半完成章节', async () => {
    await insertArticle();
    await expect(env.DB.batch([
      env.DB.prepare("INSERT INTO sections VALUES ('article', 'section-1', 1, '第一章', '正文')"),
      env.DB.prepare("INSERT INTO sections VALUES ('article', 'section-2', 1, '第二章', '正文')"),
    ])).rejects.toThrow();
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM sections').first('count')).toBe(0);
  });

  it('不同章节并发保存总结互不覆盖，同章节不允许重复结果', async () => {
    await insertArticle();
    await env.DB.batch([1, 2].map(position => env.DB.prepare(
      'INSERT INTO sections VALUES (?, ?, ?, ?, ?)',
    ).bind('article', `section-${position}`, position, `章节 ${position}`, '正文')));

    const summary = (section: string) => env.DB.prepare(`
      INSERT INTO summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind('article', section, '人物', '事件', '时间', '地点', '原因', '方式', 'test-model', 'v1', '2026-12-01');

    await Promise.all([summary('section-1').run(), summary('section-2').run()]);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM summaries').first('count')).toBe(2);
    await expect(summary('section-1').run()).rejects.toThrow();
    await expect(summary('missing-section').run()).rejects.toThrow();
  });
});
