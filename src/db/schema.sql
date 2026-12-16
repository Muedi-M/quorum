PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id),
  prefix TEXT NOT NULL UNIQUE, hash TEXT NOT NULL, scopes TEXT NOT NULL,
  rate_per_min INTEGER NOT NULL DEFAULT 600, created_at INTEGER NOT NULL, revoked_at INTEGER
);

-- ── Talent graph (shared by Koni and the Data Engine) ──────────────────────
CREATE TABLE IF NOT EXISTS talent (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL, email_hash TEXT, country TEXT, timezone TEXT,
  languages TEXT NOT NULL DEFAULT '[]', skills TEXT NOT NULL DEFAULT '{}',
  years_exp REAL, headline TEXT, profile_text TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'import',
  demographics TEXT,             -- self-reported, opt-in; used ONLY for fairness audits
  created_at INTEGER NOT NULL,
  UNIQUE(org_id, email_hash)
);
CREATE TABLE IF NOT EXISTS requisitions (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id),
  title TEXT NOT NULL, description TEXT NOT NULL,
  must_have TEXT NOT NULL DEFAULT '[]', nice_to_have TEXT NOT NULL DEFAULT '[]',
  countries TEXT NOT NULL DEFAULT '[]', languages TEXT NOT NULL DEFAULT '[]',
  volume INTEGER NOT NULL DEFAULT 1,
  purpose TEXT NOT NULL CHECK (purpose IN ('client_hire','data_engine')),
  project_id TEXT REFERENCES projects(id),
  qualify_threshold REAL NOT NULL DEFAULT 0.70,
  status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY, req_id TEXT NOT NULL REFERENCES requisitions(id),
  talent_id TEXT NOT NULL REFERENCES talent(id),
  stage TEXT NOT NULL CHECK (stage IN ('sourced','interviewing','review','qualified','rejected','hired','withdrawn')),
  match_score REAL, interview_score REAL, integrity_score REAL, composite REAL,
  explanation TEXT, decided_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(req_id, talent_id)
);
CREATE INDEX IF NOT EXISTS ix_app_req_stage ON applications(req_id, stage);
CREATE TABLE IF NOT EXISTS interviews (
  id TEXT PRIMARY KEY, application_id TEXT NOT NULL UNIQUE REFERENCES applications(id),
  questions TEXT NOT NULL, answers TEXT, proctor_events TEXT, scores TEXT,
  grader TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, completed_at INTEGER
);

-- ── Data Engine ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL,
  task_type TEXT NOT NULL CHECK (task_type IN ('classification','preference','rubric','sft','transcription')),
  instructions TEXT NOT NULL, label_schema TEXT NOT NULL DEFAULT '{}',
  required_skills TEXT NOT NULL DEFAULT '[]', redundancy INTEGER NOT NULL DEFAULT 3,
  gold_rate REAL NOT NULL DEFAULT 0.1, min_trust REAL NOT NULL DEFAULT 0.6,
  pay_cents_per_task INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS experts (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id),
  talent_id TEXT UNIQUE REFERENCES talent(id),
  skills TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','offboarded')),
  alpha REAL NOT NULL DEFAULT 4, beta REAL NOT NULL DEFAULT 1,   -- Beta prior on gold accuracy
  tasks_done INTEGER NOT NULL DEFAULT 0, earned_cents INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  payload TEXT NOT NULL, is_gold INTEGER NOT NULL DEFAULT 0, gold_answer TEXT,
  priority INTEGER NOT NULL DEFAULT 0, needed INTEGER NOT NULL, received INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','complete','cancelled')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_task_queue ON tasks(project_id, status, is_gold, priority DESC, created_at);
CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
  expert_id TEXT NOT NULL REFERENCES experts(id),
  status TEXT NOT NULL CHECK (status IN ('leased','submitted','expired')),
  leased_at INTEGER NOT NULL, lease_expires INTEGER NOT NULL,
  submitted_at INTEGER, response TEXT, duration_ms INTEGER, gold_correct INTEGER,
  UNIQUE(task_id, expert_id)
);
CREATE INDEX IF NOT EXISTS ix_asg_task ON assignments(task_id, status);
CREATE INDEX IF NOT EXISTS ix_asg_lease ON assignments(status, lease_expires);
CREATE TABLE IF NOT EXISTS consensus (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id), label TEXT NOT NULL,
  confidence REAL NOT NULL, method TEXT NOT NULL, computed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS datasets (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  format TEXT NOT NULL, row_count INTEGER NOT NULL, sha256 TEXT NOT NULL,
  min_confidence REAL NOT NULL, card TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL
);

-- ── Platform ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id), url TEXT NOT NULL,
  secret TEXT NOT NULL, events TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY, webhook_id TEXT NOT NULL REFERENCES webhooks(id), event_id TEXT NOT NULL REFERENCES events(id),
  status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL, last_error TEXT
);
CREATE INDEX IF NOT EXISTS ix_deliv_due ON deliveries(status, next_attempt_at);
CREATE TABLE IF NOT EXISTS idempotency (
  org_id TEXT NOT NULL, key TEXT NOT NULL, request_hash TEXT NOT NULL,
  status INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, key)
);

-- ── Research Lab ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS publications (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, area TEXT NOT NULL,
  abstract TEXT NOT NULL, body TEXT NOT NULL, authors TEXT NOT NULL, results TEXT NOT NULL,
  published_at INTEGER NOT NULL
);
