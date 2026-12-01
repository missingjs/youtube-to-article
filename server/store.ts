import type { Article, ArticleInput, ArticleListItem, Section, Summary } from '../shared/types';
import type { TranscriptSource } from '../shared/types';
import type { Lease } from './jobs';
import { databaseNow } from './jobs';
import { articlePromptVersion } from '../shared/model-options';
import { summaryPromptVersion } from '../shared/model-options';
import { articleTitle, parseArticle } from './content';

export type TranscriptRecord = {
  id: string;
  cacheKey: string;
  source: TranscriptSource;
  url: string | null;
  content: string;
  createdAt: string;
};

export function createStore(db: D1Database) {
  return {
    async getArticleTranscript(id: string): Promise<string | null> {
      const row = await db.prepare(`
        SELECT t.content FROM articles a JOIN transcripts t ON t.id = a.transcript_id
        WHERE a.id = ? AND a.status = 'complete'
      `).bind(id).first<{ content: string }>();
      return row?.content ?? null;
    },
    async getSummary(articleId: string, sectionId: string): Promise<Summary | null> {
      return db.prepare(`
        SELECT who AS Who, what AS What, when_text AS "When", where_text AS "Where", why AS Why, how AS How
        FROM summaries WHERE article_id = ? AND section_id = ?
      `).bind(articleId, sectionId).first<Summary>();
    },
    async saveSummary(articleId: string, sectionId: string, summary: Summary, model: string, lease: Lease): Promise<boolean> {
      const result = await db.prepare(`
        INSERT INTO summaries (article_id, section_id, who, what, when_text, where_text, why, how, model, prompt_version, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM jobs WHERE kind = 'summary' AND resource_key = ?
            AND owner_token = ? AND deadline_at > ${databaseNow}
        ) AND EXISTS (
          SELECT 1 FROM articles a JOIN sections s ON s.article_id = a.id
          WHERE a.id = ? AND s.id = ? AND a.status = 'complete' AND a.model = ?
        ) ON CONFLICT (article_id, section_id) DO NOTHING
      `).bind(articleId, sectionId, summary.Who, summary.What, summary.When, summary.Where, summary.Why, summary.How,
        model, summaryPromptVersion, new Date().toISOString(), lease.key, lease.owner, articleId, sectionId, model).run();
      return result.meta.changes === 1;
    },
    async createArticle(id: string, input: ArticleInput, deadlineAt: number): Promise<void> {
      const now = new Date().toISOString();
      await db.prepare(`
        INSERT INTO articles (id, source, url, requirements, model, prompt_version, status, created_at, updated_at, deadline_at)
        VALUES (?, ?, ?, ?, ?, ?, 'generating', ?, ?, ?)
      `).bind(id, input.source, input.url, input.requirements, input.model, articlePromptVersion, now, now, deadlineAt).run();
    },
    async setArticleTranscript(id: string, transcriptId: string): Promise<boolean> {
      const result = await db.prepare(`
        UPDATE articles SET transcript_id = ?, updated_at = ?
        WHERE id = ? AND status = 'generating' AND deadline_at > ${databaseNow}
      `).bind(transcriptId, new Date().toISOString(), id).run();
      return result.meta.changes === 1;
    },
    async savePartial(id: string, markdown: string): Promise<boolean> {
      const result = await db.prepare(`
        UPDATE articles SET markdown = ?, title = ?, updated_at = ?
        WHERE id = ? AND status = 'generating' AND deadline_at > ${databaseNow}
      `).bind(markdown, articleTitle(markdown), new Date().toISOString(), id).run();
      return result.meta.changes === 1;
    },
    async failArticle(id: string, markdown: string, error: string): Promise<void> {
      await db.prepare(`
        UPDATE articles SET status = 'failed', markdown = ?, title = ?, error = ?, updated_at = ?
        WHERE id = ? AND status = 'generating'
      `).bind(markdown, articleTitle(markdown), error, new Date().toISOString(), id).run();
    },
    async completeArticle(id: string, markdown: string): Promise<boolean> {
      const { title, sections } = parseArticle(markdown);
      const token = crypto.randomUUID();
      const result = await db.batch([
        db.prepare(`
          UPDATE articles SET markdown = ?, title = ?, status = 'complete', error = NULL,
            completion_token = ?, updated_at = ?
          WHERE id = ? AND status = 'generating' AND deadline_at > ${databaseNow}
        `).bind(markdown, title, token, new Date().toISOString(), id),
        ...sections.map((section, index) => db.prepare(`
          INSERT INTO sections (article_id, id, position, title, markdown)
          SELECT ?, ?, ?, ?, ? WHERE EXISTS (
            SELECT 1 FROM articles WHERE id = ? AND completion_token = ? AND status = 'complete'
          )
        `).bind(id, section.id, index + 1, section.title, section.markdown, id, token)),
      ]);
      return result[0].meta.changes === 1;
    },
    async getArticle(id: string): Promise<Article | null> {
      const row = await db.prepare(`
        SELECT id, url, source, title, status, created_at AS createdAt,
          requirements, model, markdown, error FROM articles WHERE id = ?
      `).bind(id).first<Omit<Article, 'intro' | 'sections' | 'summaries'>>();
      if (!row) return null;
      let sections: Section[] = [];
      const summaries: Record<string, Summary> = {};
      if (row.status === 'complete') {
        sections = (await db.prepare('SELECT id, title, markdown FROM sections WHERE article_id = ? ORDER BY position')
          .bind(id).all<Section>()).results;
        const saved = await db.prepare(`
          SELECT section_id, who AS Who, what AS What, when_text AS WhenValue,
            where_text AS WhereValue, why AS Why, how AS How FROM summaries WHERE article_id = ?
        `).bind(id).all<{ section_id: string; Who: string; What: string; WhenValue: string; WhereValue: string; Why: string; How: string }>();
        for (const summary of saved.results) summaries[summary.section_id] = {
          Who: summary.Who, What: summary.What, When: summary.WhenValue,
          Where: summary.WhereValue, Why: summary.Why, How: summary.How,
        };
      }
      return { ...row, intro: row.status === 'complete' ? parseArticle(row.markdown).intro : '', sections, summaries };
    },
    async expireArticles(): Promise<void> {
      await db.prepare(`
        UPDATE articles SET status = 'failed', error = '本次生成已超时或中断，请重新生成。', updated_at = ?
        WHERE status = 'generating' AND deadline_at <= ${databaseNow}
      `).bind(new Date().toISOString()).run();
    },
    async cleanExpiredJobs(): Promise<void> {
      await db.prepare(`DELETE FROM jobs WHERE deadline_at <= ${databaseNow}`).run();
      await db.prepare(`DELETE FROM usage_counters WHERE expires_at <= ${databaseNow}`).run();
    },
    async getTranscript(key: string): Promise<TranscriptRecord | null> {
      return db.prepare(`
        SELECT id, cache_key AS cacheKey, source, video_url AS url, content, created_at AS createdAt
        FROM transcripts WHERE cache_key = ?
      `).bind(key).first<TranscriptRecord>();
    },
    async saveTranscript(record: TranscriptRecord, lease?: Lease): Promise<void> {
      const fields = [record.id, record.cacheKey, record.source, record.url, record.content, record.createdAt];
      if (lease) {
        await db.prepare(`
          INSERT INTO transcripts (id, cache_key, source, video_url, content, created_at)
          SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (
            SELECT 1 FROM jobs WHERE kind = ? AND resource_key = ?
              AND owner_token = ? AND deadline_at > ${databaseNow}
          ) ON CONFLICT (cache_key) DO NOTHING
        `).bind(...fields, lease.kind, lease.key, lease.owner).run();
      } else {
        await db.prepare(`
          INSERT INTO transcripts (id, cache_key, source, video_url, content, created_at)
          VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (cache_key) DO NOTHING
        `).bind(...fields).run();
      }
    },
    async checkReady(): Promise<void> {
      // 同时验证 binding、数据库查询以及迁移后的业务表。
      await db.prepare('SELECT id, completion_token FROM articles LIMIT 1').all();
      await db.prepare('SELECT count FROM usage_counters LIMIT 1').all();
    },
    async listArticles(): Promise<ArticleListItem[]> {
      const { results } = await db.prepare(`
        SELECT id, url, source,
          COALESCE(NULLIF(title, ''), '未完成的文章') AS title,
          status, created_at AS createdAt
        FROM articles
        ORDER BY created_at DESC, id DESC
        LIMIT 30
      `).all<ArticleListItem>();
      return results;
    },
  };
}
