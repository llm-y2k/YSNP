-- 002_admin.sql — 后台管理支持（SQLite 方言）
-- teachers 增加账号状态与最近登录时间；审计查询加索引

ALTER TABLE teachers ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled'));
ALTER TABLE teachers ADD COLUMN last_login_at TEXT;

CREATE INDEX IF NOT EXISTS idx_teachers_school_status ON teachers(school_id, status);
CREATE INDEX IF NOT EXISTS idx_audit_actor_time ON audit_logs(actor_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_entity_time ON audit_logs(entity, created_at);
