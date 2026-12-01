-- 每次原子完成使用独立标识，使迟到的完成请求不能为终态文章插入章节。
ALTER TABLE articles ADD COLUMN completion_token TEXT;
