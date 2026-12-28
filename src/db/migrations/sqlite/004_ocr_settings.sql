-- 004_ocr_settings.sql — 个人 OCR 转录 API（DeepSeek）配置
-- 每位教师一条；API Key 以 AES-256-GCM 密文列存储；purpose 仅允许 text_recognition / rich_layout_recognition

CREATE TABLE IF NOT EXISTS ocr_settings (
  teacher_id     INTEGER NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
  base_url       TEXT,
  purpose        TEXT,
  enabled        INTEGER NOT NULL DEFAULT 1,
  key_cipher     BLOB,
  key_iv         BLOB,
  key_tag        TEXT,
  last_tested_at TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (teacher_id)
);
