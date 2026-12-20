-- 003_school_mgmt.sql — 学校管理与校级共享（PostgreSQL 方言）
-- schools 增加启用状态；teachers 增加平台管理员标记；templates 记录创建人

ALTER TABLE schools ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled'));
ALTER TABLE teachers ADD COLUMN IF NOT EXISTS is_platform_admin SMALLINT NOT NULL DEFAULT 0;
ALTER TABLE templates ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES teachers(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_schools_status ON schools(status);

-- 一次性数据迁移：既有 DEMO 学校的系统管理员升级为平台管理员（可跨校管理学校）
UPDATE teachers SET is_platform_admin = 1
 WHERE role = 'admin' AND employee_no = 'ADMIN001'
   AND school_id = (SELECT id FROM schools WHERE code = 'DEMO');
