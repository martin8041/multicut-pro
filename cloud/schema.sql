-- MultiCut Cloud: licenses, per-machine sessions, monthly usage, jobs.
-- Apply: wrangler d1 execute multicut --file schema.sql [--local]

CREATE TABLE IF NOT EXISTS licenses (
  id          INTEGER PRIMARY KEY,
  key_hash    TEXT UNIQUE NOT NULL,   -- sha256(license key); the key itself is never stored
  plan        TEXT NOT NULL,          -- key into PLANS (src/plans.js)
  status      TEXT NOT NULL,          -- active | inactive | expired | disabled (Lemon Squeezy's)
  source      TEXT NOT NULL,          -- 'ls' (Lemon Squeezy) | 'admin' (comp / test keys)
  checked_at  INTEGER NOT NULL,       -- legacy field; validation now lives in sessions
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,       -- sha256(session token)
  license_id  INTEGER NOT NULL,
  instance_id TEXT,                   -- Lemon Squeezy activation instance (one per machine)
  machine     TEXT,
  created_at  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  checked_at  INTEGER NOT NULL DEFAULT 0, -- 0: unverified; -1: denied
  store_id    TEXT,
  product_id  TEXT,
  variant_id  TEXT
);
CREATE INDEX IF NOT EXISTS sessions_instance ON sessions (license_id, instance_id);

-- A NULL instance_id marks a first activation whose provider outcome is pending.
CREATE TABLE IF NOT EXISTS license_installs (
  key_hash    TEXT NOT NULL,
  machine     TEXT NOT NULL,
  instance_id TEXT,
  PRIMARY KEY (key_hash, machine)
);

-- One row per license per billing month ('2026-11'). reserved_s holds the
-- estimated length of jobs that are uploading / queued / running, so a
-- burst of jobs can't overshoot the quota.
CREATE TABLE IF NOT EXISTS usage (
  license_id  INTEGER NOT NULL,
  period      TEXT NOT NULL,
  used_s      REAL NOT NULL DEFAULT 0,
  reserved_s  REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (license_id, period)
);

CREATE TABLE IF NOT EXISTS jobs (
  id           TEXT PRIMARY KEY,
  license_id   INTEGER NOT NULL,
  period       TEXT NOT NULL,
  kind         TEXT NOT NULL,         -- transcribe | sounds
  status       TEXT NOT NULL,         -- uploading | queued | running | done | failed | cancelled
  opts         TEXT NOT NULL,         -- JSON, validated
  est_s        REAL NOT NULL,         -- client's audio length
  reserved_s   REAL NOT NULL,         -- charged units held for this job
  measured_s   REAL,                  -- decoded duration approved for the current lease
  charged_s    REAL,                  -- what the worker measured x kind multiplier
  bytes        INTEGER,
  progress     REAL NOT NULL DEFAULT 0,
  worker       TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0,
  error        TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  heartbeat_at INTEGER,
  lease        TEXT,
  audio_key    TEXT,
  result_key   TEXT,
  request_id   TEXT                   -- optional job creation idempotency key
);
CREATE INDEX IF NOT EXISTS jobs_queue   ON jobs (status, created_at);
CREATE INDEX IF NOT EXISTS jobs_license ON jobs (license_id, status);
CREATE INDEX IF NOT EXISTS jobs_heartbeat ON jobs (status, heartbeat_at);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_request ON jobs (license_id, request_id) WHERE request_id IS NOT NULL;

-- Register before an R2 write so a failed request or delete is retried by cron.
-- An accepted audio object stays pinned (delete_at NULL) until settlement.
CREATE TABLE IF NOT EXISTS job_objects (
  key         TEXT PRIMARY KEY,
  delete_at   INTEGER
);
CREATE INDEX IF NOT EXISTS job_objects_due ON job_objects (delete_at) WHERE delete_at IS NOT NULL;

-- Problem reports: the gzipped report itself is in R2 (reports/<id>.json.gz).
CREATE TABLE IF NOT EXISTS reports (
  id          TEXT PRIMARY KEY,       -- 'MC-XXXXXX', shown to the user
  created_at  INTEGER NOT NULL,
  version     TEXT,
  summary     TEXT,                   -- redacted first line of the error / description
  bytes       INTEGER NOT NULL,
  status      TEXT NOT NULL DEFAULT 'new'   -- new | seen | fixed
);
CREATE INDEX IF NOT EXISTS reports_created ON reports (created_at);

-- Anonymous usage events. tid = random per-install id, unrelated to any license.
CREATE TABLE IF NOT EXISTS events (
  id    INTEGER PRIMARY KEY,
  t     INTEGER NOT NULL,             -- ms
  day   TEXT NOT NULL,
  tid   TEXT NOT NULL,
  v     TEXT,
  ev    TEXT NOT NULL,                -- run_ok | run_err | undo | fillers
  data  TEXT NOT NULL                 -- JSON
);
CREATE INDEX IF NOT EXISTS events_day ON events (day, ev);
CREATE INDEX IF NOT EXISTS events_t ON events (t);

-- per-day request counters for the unauthenticated endpoints (key = hashed IP)
CREATE TABLE IF NOT EXISTS rate (
  k    TEXT PRIMARY KEY,
  day  TEXT NOT NULL,
  n    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_day ON rate (day);
