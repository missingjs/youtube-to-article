import { env } from 'cloudflare:workers';
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createStore } from '../server/store';
import worker from '../server/index';
import { parseArticle } from '../server/content';
import { defaultGeminiModel } from '../shared/model-options';

const markdown = '# 标题\n\n导语\n\n## 同名\n正文一\n\n## 同名\n正文二';
const input = { source: 'sample' as const, url: '', requirements: '', model: defaultGeminiModel };

describe('文章存储与结构', () => {
  it('保留标题中的 C#，仅去除带空格的 Markdown 闭合标记', () => {
    const article = parseArticle('# C# 入门 #\r\n\r\n导语\r\n\r\n## 学习 C#\r\n正文');
    expect(article.title).toBe('C# 入门');
    expect(article.sections[0].title).toBe('学习 C#');
  });
  it('同名章节独立，代码块中的标题不构成新章节', () => {
    const result = parseArticle(markdown + '\n\n```md\n## 伪章节\n# 伪标题\n```');
    expect(result.sections.map(section => section.id)).toEqual(['section-1', 'section-2']);
    expect(result.sections[1].markdown).toContain('## 伪章节');
    expect(result.intro).toBe('# 标题\n\n导语');
  });

  it('完成写入原子化，迟到的检查点、失败与完成均不能改变终态', async () => {
    const store = createStore(env.DB);
    await store.createArticle('article', input, Date.now() + 10000);
    expect(await store.completeArticle('article', markdown)).toBe(true);
    expect(await store.savePartial('article', '迟到正文')).toBe(false);
    await store.failArticle('article', '迟到正文', '迟到错误');
    expect(await store.completeArticle('article', markdown + '\n\n## 第三章\n迟到章节')).toBe(false);
    expect((await store.getArticle('article'))?.markdown).toBe(markdown);
    expect((await store.getArticle('article'))?.sections).toHaveLength(2);
  });

  it('章节插入冲突时回滚完成状态，失败后不能插入任何章节', async () => {
    const store = createStore(env.DB);
    await store.createArticle('article', input, Date.now() + 10000);
    await env.DB.prepare("INSERT INTO sections VALUES ('article', 'section-1', 1, '占位', '正文')").run();
    await expect(store.completeArticle('article', markdown)).rejects.toThrow();
    expect((await store.getArticle('article'))?.status).toBe('generating');
    await env.DB.prepare('DELETE FROM sections').run();
    await store.failArticle('article', '', '失败');
    expect(await store.completeArticle('article', markdown)).toBe(false);
    expect(await env.DB.prepare('SELECT COUNT(*) FROM sections').first('COUNT(*)')).toBe(0);
  });

  it('定时清理收敛过期文章和租约，不影响有效任务', async () => {
    const store = createStore(env.DB);
    await store.createArticle('expired', input, Date.now() - 1000);
    await store.createArticle('active', input, Date.now() + 10000);
    await env.DB.prepare("INSERT INTO jobs VALUES ('transcript', 'expired', 'owner', 0)").run();
    const ctx = createExecutionContext();
    worker.scheduled(createScheduledController(), env, ctx);
    await waitOnExecutionContext(ctx);
    expect((await store.getArticle('expired'))?.status).toBe('failed');
    expect((await store.getArticle('active'))?.status).toBe('generating');
    expect(await env.DB.prepare('SELECT COUNT(*) FROM jobs').first('COUNT(*)')).toBe(0);
  });
});
