-- 004_ocr_settings.sql — 个人 OCR 转录 API（DeepSeek）配置（PostgreSQL 方言）

CREATE TABLE IF NOT EXISTS ocr_settings (
  teacher_id     BIGINT PRIMARY KEY REFERENCES teachers(id) ON DELETE CASCADE,
  base_url       VARCHAR(255),
  purpose        VARCHAR(64),
  enabled        SMALLINT NOT NULL DEFAULT 1,
  key_cipher     BYTEA,
  key_iv         BYTEA,
  key_tag        VARCHAR(64),
  last_tested_at TIMESTAMP,
  created_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
