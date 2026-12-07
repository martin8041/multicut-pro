-- Apply once to a database initialized with the original schema.sql.
-- For a new database, apply schema.sql instead.
ALTER TABLE sessions ADD COLUMN checked_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN store_id TEXT;
ALTER TABLE sessions ADD COLUMN product_id TEXT;
ALTER TABLE sessions ADD COLUMN variant_id TEXT;
CREATE INDEX IF NOT EXISTS sessions_instance ON sessions (license_id, instance_id);

CREATE TABLE IF NOT EXISTS license_installs (
  key_hash TEXT NOT NULL,
  machine TEXT NOT NULL,
  instance_id TEXT,
  PRIMARY KEY (key_hash, machine)
);
INSERT OR IGNORE INTO license_installs (key_hash, machine, instance_id)
SELECT l.key_hash, s.machine, s.instance_id FROM sessions s
JOIN licenses l ON l.id = s.license_id
WHERE l.source = 'ls' AND s.machine IS NOT NULL AND s.instance_id IS NOT NULL
ORDER BY s.created_at DESC, s.rowid DESC;

ALTER TABLE jobs ADD COLUMN reserved_s REAL NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN measured_s REAL;
ALTER TABLE jobs ADD COLUMN lease TEXT;
ALTER TABLE jobs ADD COLUMN audio_key TEXT;
ALTER TABLE jobs ADD COLUMN result_key TEXT;
ALTER TABLE jobs ADD COLUMN request_id TEXT;
UPDATE jobs SET reserved_s = est_s * CASE WHEN kind = 'sounds' THEN 0.25 ELSE 1 END;
UPDATE jobs SET audio_key = 'audio/' || id WHERE status <> 'uploading';
UPDATE jobs SET result_key = 'result/' || id WHERE status = 'done';
CREATE INDEX IF NOT EXISTS jobs_heartbeat ON jobs (status, heartbeat_at);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_request ON jobs (license_id, request_id) WHERE request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS job_objects (key TEXT PRIMARY KEY, delete_at INTEGER);
INSERT OR IGNORE INTO job_objects (key, delete_at)
SELECT 'audio/' || id, CASE WHEN status IN ('queued','running') THEN NULL ELSE 0 END FROM jobs;
INSERT OR IGNORE INTO job_objects (key, delete_at)
SELECT 'result/' || id, CASE WHEN status = 'done' THEN updated_at + 604800000 ELSE 0 END
FROM jobs WHERE status IN ('done','failed','cancelled');
CREATE INDEX IF NOT EXISTS job_objects_due ON job_objects (delete_at) WHERE delete_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS reports_created ON reports (created_at);
CREATE INDEX IF NOT EXISTS events_t ON events (t);
CREATE INDEX IF NOT EXISTS rate_day ON rate (day);
