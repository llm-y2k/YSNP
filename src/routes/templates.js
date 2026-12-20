/**
 * routes/templates.js — 答题卡模板 CRUD 接口
 * 对应原型：模板圈选（scr-tpl）
 */
const express = require('express');

// UTC 'YYYY-MM-DD HH:MM:SS'，与 SQLite datetime('now') 同格式，PG TIMESTAMP 亦可比较
function utcStamp(d = new Date()) {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

function createTemplatesRouter(adapter) {
  const router = express.Router();

  // 获取模板列表
  router.get('/', async (req, res) => {
    try {
      const schoolId = req.schoolId;

      const templates = await adapter.all(
        `SELECT t.*, c.name AS created_by_name
         FROM templates t LEFT JOIN teachers c ON c.id = t.created_by
         WHERE t.school_id = ?
         ORDER BY t.updated_at DESC, t.id DESC`,
        [schoolId]
      );

      res.json({ success: true, templates });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // 删除模板
  router.delete('/:id', async (req, res) => {
    try {
      const templateId = Number(req.params.id);
      const schoolId = req.schoolId;
      const existing = await adapter.one(
        'SELECT id FROM templates WHERE id = ? AND school_id = ?',
        [templateId, schoolId]
      );
      if (!existing) return res.status(404).json({ error: '模板不存在' });
      await adapter.run('DELETE FROM templates WHERE id = ? AND school_id = ?', [templateId, schoolId]);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // 获取单个模板详情
  router.get('/:id', async (req, res) => {
    try {
      const templateId = Number(req.params.id);
      const schoolId = req.schoolId;
      const template = await adapter.one(
        'SELECT * FROM templates WHERE id = ? AND school_id = ?',
        [templateId, schoolId]
      );
      if (!template) return res.status(404).json({ error: '模板不存在' });

      res.json({ success: true, template });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // 创建/更新模板
  router.post('/', async (req, res) => {
    try {
      const schoolId = req.schoolId;
      const teacherId = req.teacherId;
      const { name, sample_image_key, regions, anchors } = req.body;

      if (!name) return res.status(400).json({ error: '模板名称不能为空' });

      const regionsJson = JSON.stringify(regions || []);
      const anchorsJson = JSON.stringify(anchors || []);

      const result = await adapter.run(
        `INSERT INTO templates (school_id, name, sample_image_key, regions, anchors, version, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [schoolId, name, sample_image_key || null, regionsJson, anchorsJson, teacherId, utcStamp(), utcStamp()]
      );

      res.status(201).json({ success: true, id: result.lastId });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.put('/:id', async (req, res) => {
    try {
      const templateId = Number(req.params.id);
      const schoolId = req.schoolId;
      const { name, sample_image_key, regions, anchors } = req.body;

      const existing = await adapter.one('SELECT id, version FROM templates WHERE id = ? AND school_id = ?', [templateId, schoolId]);
      if (!existing) return res.status(404).json({ error: '模板不存在' });

      const updates = [];
      const params = [];

      if (name !== undefined) { updates.push('name = ?'); params.push(name); }
      if (sample_image_key !== undefined) { updates.push('sample_image_key = ?'); params.push(sample_image_key); }
      if (regions !== undefined) { updates.push('regions = ?'); params.push(JSON.stringify(regions)); }
      if (anchors !== undefined) { updates.push('anchors = ?'); params.push(JSON.stringify(anchors)); }

      if (updates.length === 0) return res.json({ success: true });

      // 自增版本
      updates.push('version = ?');
      params.push(existing.version + 1);
      updates.push('updated_at = ?');
      params.push(utcStamp());
      params.push(templateId);

      await adapter.run(`UPDATE templates SET ${updates.join(', ')} WHERE id = ?`, params);
      res.json({ success: true, version: existing.version + 1 });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createTemplatesRouter };
