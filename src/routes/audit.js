/**
 * routes/audit.js — 审计日志查询接口
 */
const express = require('express');

function createAuditRouter(adapter) {
  const router = express.Router();

  // 按实体与操作筛选
  router.get('/', async (req, res) => {
    try {
      const schoolId = req.schoolId;
      const entity = req.query.entity;
      const entityId = req.query.entityId;
      const limit = Math.min(parseInt(req.query.limit || '100', 10), 500);

      let where = "WHERE a.school_id = ?";
      const params = [schoolId];

      if (entity) {
        where += " AND a.entity = ?";
        params.push(entity);
      }
      if (entityId) {
        where += " AND a.entity_id = ?";
        params.push(Number(entityId));
      }

      const logs = await adapter.all(
        `SELECT a.*, t.name AS actor_name
         FROM audit_logs a
         LEFT JOIN teachers t ON t.id = a.actor_id
         ${where}
         ORDER BY a.created_at DESC
         LIMIT ?`,
        [...params, limit]
      );

      res.json({ success: true, logs, limit });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createAuditRouter };
