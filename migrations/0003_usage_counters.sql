CREATE TABLE usage_counters (
  scope TEXT NOT NULL,
  bucket INTEGER NOT NULL,
  subject TEXT NOT NULL,
  count INTEGER NOT NULL CHECK (count > 0),
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (scope, bucket, subject)
);
CREATE INDEX usage_expiration ON usage_counters(expires_at);
