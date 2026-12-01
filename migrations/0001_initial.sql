CREATE TABLE transcripts (
  id TEXT PRIMARY KEY NOT NULL,
  cache_key TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL CHECK (source IN ('youtube', 'sample')),
  video_url TEXT,
  content TEXT NOT NULL CHECK (length(trim(content)) > 0),
  created_at TEXT NOT NULL
);

CREATE TABLE articles (
  id TEXT PRIMARY KEY NOT NULL,
  transcript_id TEXT REFERENCES transcripts(id),
  source TEXT NOT NULL CHECK (source IN ('youtube', 'sample')),
  url TEXT NOT NULL DEFAULT '',
  requirements TEXT NOT NULL DEFAULT '' CHECK (length(requirements) <= 4000),
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  markdown TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('generating', 'complete', 'failed')),
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deadline_at INTEGER NOT NULL
);

CREATE INDEX articles_history ON articles(created_at DESC, id DESC);
CREATE INDEX articles_expiration ON articles(status, deadline_at);
CREATE INDEX articles_transcript ON articles(transcript_id);

CREATE TABLE sections (
  article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 1),
  title TEXT NOT NULL,
  markdown TEXT NOT NULL,
  PRIMARY KEY (article_id, id),
  UNIQUE (article_id, position)
);

CREATE TABLE summaries (
  article_id TEXT NOT NULL,
  section_id TEXT NOT NULL,
  who TEXT NOT NULL CHECK (length(trim(who)) > 0),
  what TEXT NOT NULL CHECK (length(trim(what)) > 0),
  when_text TEXT NOT NULL CHECK (length(trim(when_text)) > 0),
  where_text TEXT NOT NULL CHECK (length(trim(where_text)) > 0),
  why TEXT NOT NULL CHECK (length(trim(why)) > 0),
  how TEXT NOT NULL CHECK (length(trim(how)) > 0),
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (article_id, section_id),
  FOREIGN KEY (article_id, section_id) REFERENCES sections(article_id, id) ON DELETE CASCADE
);

CREATE TABLE jobs (
  kind TEXT NOT NULL CHECK (kind IN ('transcript', 'summary')),
  resource_key TEXT NOT NULL,
  owner_token TEXT NOT NULL,
  deadline_at INTEGER NOT NULL,
  PRIMARY KEY (kind, resource_key)
);

CREATE INDEX jobs_expiration ON jobs(deadline_at);
