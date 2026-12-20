-- YSNP 数据库初始化 — PostgreSQL 方言
-- 日期：2026-12-12

CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS schools (
  id         BIGSERIAL PRIMARY KEY,
  code       VARCHAR(32) NOT NULL UNIQUE,
  name       VARCHAR(128) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS teachers (
  id          BIGSERIAL PRIMARY KEY,
  school_id   BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  employee_no VARCHAR(64) NOT NULL,
  name        VARCHAR(64) NOT NULL,
  role        VARCHAR(16) NOT NULL DEFAULT 'teacher' CHECK (role IN ('admin','teacher')),
  created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(school_id, employee_no)
);

CREATE TABLE IF NOT EXISTS credentials (
  id            BIGSERIAL PRIMARY KEY,
  teacher_id    BIGINT NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
  salt          BYTEA NOT NULL,
  password_hash BYTEA NOT NULL,
  algorithm     VARCHAR(16) NOT NULL DEFAULT 'scrypt',
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(teacher_id)
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id         BIGSERIAL PRIMARY KEY,
  hash       VARCHAR(128) NOT NULL UNIQUE,
  teacher_id BIGINT NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
  expires_at TIMESTAMP NOT NULL,
  revoked    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS students (
  id         BIGSERIAL PRIMARY KEY,
  school_id  BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  student_no VARCHAR(64) NOT NULL,
  name       VARCHAR(64) NOT NULL,
  class_name VARCHAR(64),
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(school_id, student_no)
);

CREATE TABLE IF NOT EXISTS exams (
  id           BIGSERIAL PRIMARY KEY,
  school_id    BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  name         VARCHAR(128) NOT NULL,
  subject      VARCHAR(32),
  grade_class  VARCHAR(64),
  full_score   DOUBLE PRECISION NOT NULL DEFAULT 100,
  exam_date    VARCHAR(32),
  status       VARCHAR(16) NOT NULL DEFAULT 'draft'
               CHECK (status IN ('draft','collecting','grading','reviewing','published')),
  ai_enabled   BOOLEAN NOT NULL DEFAULT TRUE,
  card_mode    VARCHAR(16) NOT NULL DEFAULT 'single',
  card_count   INTEGER NOT NULL DEFAULT 1,
  llm_snapshot JSONB,
  created_by   BIGINT REFERENCES teachers(id) ON DELETE SET NULL,
  created_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  activated_at TIMESTAMP,
  published_at TIMESTAMP
);

CREATE TABLE IF NOT EXISTS exam_students (
  exam_id    BIGINT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  student_id BIGINT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  seat_no    INTEGER,
  PRIMARY KEY (exam_id, student_id)
);

CREATE TABLE IF NOT EXISTS questions (
  id         BIGSERIAL PRIMARY KEY,
  exam_id    BIGINT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  order_no   INTEGER NOT NULL,
  part       VARCHAR(32) NOT NULL,
  q_no       VARCHAR(32) NOT NULL,
  q_type     VARCHAR(16) NOT NULL CHECK (q_type IN ('choice','subjective')),
  answer     TEXT,
  per_score  DOUBLE PRECISION NOT NULL DEFAULT 1,
  stem       TEXT,
  rubric     TEXT,
  channel    VARCHAR(16) NOT NULL CHECK (channel IN ('omr','multimodal')),
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS templates (
  id                BIGSERIAL PRIMARY KEY,
  school_id         BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  name              VARCHAR(128) NOT NULL,
  sample_image_key  VARCHAR(255),
  regions           JSONB,
  anchors           JSONB,
  version           INTEGER NOT NULL DEFAULT 1,
  created_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS exam_card_plan (
  id             BIGSERIAL PRIMARY KEY,
  exam_id        BIGINT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  card_no        INTEGER NOT NULL,
  name           VARCHAR(64),
  template_id    BIGINT REFERENCES templates(id) ON DELETE SET NULL,
  question_ids   JSONB,
  expected_score DOUBLE PRECISION,
  required       BOOLEAN NOT NULL DEFAULT TRUE,
  id_mode        VARCHAR(16),
  bind_mode      VARCHAR(16),
  missing_policy VARCHAR(16),
  created_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(exam_id, card_no)
);

CREATE TABLE IF NOT EXISTS scan_sessions (
  id             BIGSERIAL PRIMARY KEY,
  exam_id        BIGINT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  school_id      BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  created_by     BIGINT REFERENCES teachers(id) ON DELETE SET NULL,
  card_order     JSONB,
  id_mode        VARCHAR(16),
  bind_mode      VARCHAR(16),
  missing_policy VARCHAR(16),
  status         VARCHAR(16) NOT NULL DEFAULT 'active',
  created_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS exam_attempt (
  id            BIGSERIAL PRIMARY KEY,
  exam_id       BIGINT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  student_id    BIGINT REFERENCES students(id) ON DELETE SET NULL,
  attempt_no    INTEGER NOT NULL DEFAULT 1,
  status        VARCHAR(16) NOT NULL DEFAULT 'incomplete'
                CHECK (status IN ('incomplete','complete','reviewing','reviewed','published')),
  total_score   DOUBLE PRECISION,
  card_count    INTEGER,
  missing_cards JSONB,
  reviewed_at   TIMESTAMP,
  published_at  TIMESTAMP,
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sheets (
  id                BIGSERIAL PRIMARY KEY,
  exam_id           BIGINT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  attempt_id        BIGINT REFERENCES exam_attempt(id) ON DELETE SET NULL,
  card_no           INTEGER,
  template_id       BIGINT REFERENCES templates(id) ON DELETE SET NULL,
  student_id        BIGINT REFERENCES students(id) ON DELETE SET NULL,
  original_key      VARCHAR(255),
  rectified_key     VARCHAR(255),
  status            VARCHAR(32) NOT NULL DEFAULT 'uploaded',
  registration_conf DOUBLE PRECISION,
  low_confidence    BOOLEAN NOT NULL DEFAULT FALSE,
  published_at      TIMESTAMP,
  created_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS crops (
  id         BIGSERIAL PRIMARY KEY,
  sheet_id   BIGINT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  section_id BIGINT,
  image_key  VARCHAR(255),
  box        JSONB,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS recognitions (
  id             BIGSERIAL PRIMARY KEY,
  crop_id        BIGINT NOT NULL REFERENCES crops(id) ON DELETE CASCADE,
  channel        VARCHAR(16) NOT NULL CHECK (channel IN ('omr','multimodal')),
  raw            JSONB,
  confidence     DOUBLE PRECISION,
  engine_version VARCHAR(32),
  created_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS score_items (
  id            BIGSERIAL PRIMARY KEY,
  sheet_id      BIGINT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  section_id    BIGINT,
  dimension_id  BIGINT,
  ai_score      DOUBLE PRECISION,
  ai_confidence DOUBLE PRECISION,
  final_score   DOUBLE PRECISION,
  updated_by    BIGINT,
  updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS annotations (
  id         BIGSERIAL PRIMARY KEY,
  sheet_id   BIGINT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  section_id BIGINT,
  line_index INTEGER,
  box        JSONB,
  category   VARCHAR(32),
  original   TEXT,
  suggestion TEXT,
  source     VARCHAR(32),
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS jobs (
  id              BIGSERIAL PRIMARY KEY,
  type            VARCHAR(32) NOT NULL,
  ref_id          BIGINT NOT NULL,
  payload         JSONB,
  status          VARCHAR(16) NOT NULL DEFAULT 'queued',
  attempts        INTEGER NOT NULL DEFAULT 0,
  idempotency_key VARCHAR(128) UNIQUE,
  error           TEXT,
  created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at     TIMESTAMP
);

CREATE TABLE IF NOT EXISTS llm_settings (
  teacher_id     BIGINT PRIMARY KEY REFERENCES teachers(id) ON DELETE CASCADE,
  base_url       VARCHAR(255),
  model          VARCHAR(128),
  key_cipher     BYTEA,
  key_iv         BYTEA,
  key_tag        VARCHAR(64),
  last_tested_at TIMESTAMP,
  created_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id         BIGSERIAL PRIMARY KEY,
  school_id  BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  actor_id   BIGINT,
  action     VARCHAR(64) NOT NULL,
  entity     VARCHAR(64),
  entity_id  BIGINT,
  before     JSONB,
  after      JSONB,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
