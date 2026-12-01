export type JobKind = 'transcript' | 'summary';
export type Lease = { kind: JobKind; key: string; owner: string; deadlineAt: number };

// 使用数据库时钟判定有效性，防止请求等待超时后，迟到的数据库操作重新取得租约。
export const databaseNow = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

export function createJobs(db: D1Database) {
  return {
    async acquire(lease: Lease): Promise<boolean> {
      const result = await db.prepare(`
        INSERT INTO jobs (kind, resource_key, owner_token, deadline_at)
        SELECT ?, ?, ?, ? WHERE ? > ${databaseNow}
        ON CONFLICT (kind, resource_key) DO UPDATE SET
          owner_token = excluded.owner_token, deadline_at = excluded.deadline_at
        WHERE jobs.deadline_at <= ${databaseNow}
      `).bind(lease.kind, lease.key, lease.owner, lease.deadlineAt, lease.deadlineAt).run();
      return result.meta.changes === 1;
    },
    async get(kind: JobKind, key: string): Promise<{ owner: string; deadlineAt: number } | null> {
      return db.prepare(`
        SELECT owner_token AS owner, deadline_at AS deadlineAt FROM jobs
        WHERE kind = ? AND resource_key = ?
      `).bind(kind, key).first();
    },
    async release(lease: Lease): Promise<void> {
      await db.prepare('DELETE FROM jobs WHERE kind = ? AND resource_key = ? AND owner_token = ?')
        .bind(lease.kind, lease.key, lease.owner).run();
    },
  };
}
