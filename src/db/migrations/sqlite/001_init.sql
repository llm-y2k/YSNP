-- YSNP 数据库初始化 — SQLite 方言
-- 使用 node:sqlite (DatabaseSync) 支持
-- 日期：2026-12-12

CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  applied_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS schools (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  code    TEXT    NOT NULL UNIQUE,
  name    TEXT    NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS teachers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id   INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  employee_no TEXT    NOT NULL,
  name        TEXT    NOT NULL,
  role        TEXT    NOT NULL DEFAULT 'teacher' CHECK (role IN ('admin','teacher')),
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(school_id, employee_no)
);

CREATE TABLE IF NOT EXISTS credentials (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  teacher_id     INTEGER NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
  salt           BLOB    NOT NULL,
  password_hash  BLOB    NOT NULL,
  algorithm      TEXT    NOT NULL DEFAULT 'scrypt',
  created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(teacher_id)
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  hash       TEXT    NOT NULL,
  teacher_id INTEGER NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
  expires_at TEXT    NOT NULL,
  revoked    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS students (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id   INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  student_no  TEXT    NOT NULL,
  name        TEXT    NOT NULL,
  class_name  TEXT,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(school_id, student_no)
);

CREATE TABLE IF NOT EXISTS exams (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id       INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  name            TEXT    NOT NULL,
  subject         TEXT,
  grade_class     TEXT,
  full_score      REAL    NOT NULL DEFAULT 100,
  exam_date       TEXT,
  status          TEXT    NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft','collecting','grading','reviewing','published')),
  ai_enabled      INTEGER NOT NULL DEFAULT 1,
  card_mode       TEXT    NOT NULL DEFAULT 'single',
  card_count      INTEGER NOT NULL DEFAULT 1,
  llm_snapshot    TEXT,
  created_by      INTEGER REFERENCES teachers(id) ON DELETE SET NULL,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  activated_at    TEXT,
  published_at    TEXT
);

CREATE TABLE IF NOT EXISTS exam_students (
  exam_id    INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  seat_no    INTEGER,
  PRIMARY KEY (exam_id, student_id)
);

CREATE TABLE IF NOT EXISTS questions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  exam_id     INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  order_no    INTEGER NOT NULL,
  part        TEXT    NOT NULL,
  q_no        TEXT    NOT NULL,
  q_type      TEXT    NOT NULL CHECK (q_type IN ('choice','subjective')),
  answer      TEXT,
  per_score   REAL    NOT NULL DEFAULT 1,
  stem        TEXT,
  rubric      TEXT,
  channel     TEXT    NOT NULL CHECK (channel IN ('omr','multimodal')),
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS templates (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id         INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  name              TEXT    NOT NULL,
  sample_image_key  TEXT,
  regions           TEXT,
  anchors           TEXT,
  version           INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS exam_card_plan (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  exam_id         INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  card_no         INTEGER NOT NULL,
  name            TEXT,
  template_id     INTEGER REFERENCES templates(id) ON DELETE SET NULL,
  question_ids    TEXT,
  expected_score  REAL,
  required        INTEGER NOT NULL DEFAULT 1,
  id_mode         TEXT,
  bind_mode       TEXT,
  missing_policy  TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(exam_id, card_no)
);

CREATE TABLE IF NOT EXISTS scan_sessions (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  exam_id           INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  school_id         INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  created_by        INTEGER REFERENCES teachers(id) ON DELETE SET NULL,
  card_order        TEXT,
  id_mode           TEXT,
  bind_mode         TEXT,
  missing_policy    TEXT,
  status            TEXT NOT NULL DEFAULT 'active',
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS exam_attempt (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  exam_id         INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  student_id      INTEGER REFERENCES students(id) ON DELETE SET NULL,
  attempt_no      INTEGER NOT NULL DEFAULT 1,
  status          TEXT NOT NULL DEFAULT 'incomplete'
                  CHECK (status IN ('incomplete','complete','reviewing','reviewed','published')),
  total_score     REAL,
  card_count      INTEGER,
  missing_cards   TEXT,
  reviewed_at     TEXT,
  published_at    TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sheets (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  exam_id           INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  attempt_id        INTEGER REFERENCES exam_attempt(id) ON DELETE SET NULL,
  card_no           INTEGER,
  template_id       INTEGER REFERENCES templates(id) ON DELETE SET NULL,
  student_id        INTEGER REFERENCES students(id) ON DELETE SET NULL,
  original_key      TEXT,
  rectified_key     TEXT,
  status            TEXT NOT NULL DEFAULT 'uploaded',
  registration_conf REAL,
  low_confidence    INTEGER NOT NULL DEFAULT 0,
  published_at      TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS crops (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  sheet_id    INTEGER NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  section_id  INTEGER,
  image_key   TEXT,
  box         TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS recognitions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  crop_id        INTEGER NOT NULL REFERENCES crops(id) ON DELETE CASCADE,
  channel        TEXT NOT NULL CHECK (channel IN ('omr','multimodal')),
  raw            TEXT,
  confidence     REAL,
  engine_version TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS score_items (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  sheet_id       INTEGER NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  section_id     INTEGER,
  dimension_id   INTEGER,
  ai_score       REAL,
  ai_confidence  REAL,
  final_score    REAL,
  updated_by     INTEGER,
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS annotations (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  sheet_id      INTEGER NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  section_id    INTEGER,
  line_index    INTEGER,
  box           TEXT,
  category      TEXT,
  original      TEXT,
  suggestion    TEXT,
  source        TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS jobs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  type            TEXT NOT NULL,
  ref_id          INTEGER NOT NULL,
  payload         TEXT,
  status          TEXT NOT NULL DEFAULT 'queued',
  attempts        INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT UNIQUE,
  error           TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at     TEXT
);

CREATE TABLE IF NOT EXISTS llm_settings (
  teacher_id     INTEGER NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
  base_url       TEXT,
  model          TEXT,
  key_cipher     BLOB,
  key_iv         BLOB,
  key_tag        TEXT,
  last_tested_at TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (teacher_id)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id   INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  actor_id    INTEGER,
  action      TEXT NOT NULL,
  entity      TEXT,
  entity_id   INTEGER,
  before      TEXT,
  after       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
