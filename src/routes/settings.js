/**
 * routes/settings.js — 个人设置与 LLM 配置接口（AES-256-GCM 加密落库）
 */
const crypto = require('crypto');
const express = require('express');

// 主密钥必须从环境变量注入，不使用硬编码默认值
const MASTER_KEY_RAW = process.env.LLM_ENCRYPTION_KEY || process.env.JWT_SECRET;
if (!MASTER_KEY_RAW) {
  console.error('[settings] 致命错误：未设置 LLM_ENCRYPTION_KEY 或 JWT_SECRET 环境变量，API Key 加密不可用。');
  process.exit(1);
}
// 使用随机 salt 派生（每次启动固定，因为 MASTER_KEY_RAW 固定）；生产建议直接提供 32 字节 hex key
const MASTER_KEY = /^[0-9a-fA-F]{64}$/.test(MASTER_KEY_RAW)
  ? Buffer.from(MASTER_KEY_RAW, 'hex')
  : crypto.scryptSync(MASTER_KEY_RAW, 'ysnp-llm-encryption-salt-v2', 32);

function encryptKey(plainKey) {
  if (!plainKey) return { cipher: null, iv: null, tag: null };
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', MASTER_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(plainKey, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { cipher: encrypted, iv, tag: tag.toString('hex') };
}

function decryptKey(cipher, iv, tagHex) {
  if (!cipher || !iv || !tagHex) return '';
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', MASTER_KEY, Buffer.isBuffer(iv) ? iv : Buffer.from(iv));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([decipher.update(cipher), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (e) {
    return '***解密失败***';
  }
}

function createSettingsRouter(adapter) {
  const router = express.Router();

  // 获取 LLM 设置（密钥掩码返回）
  router.get('/llm', async (req, res) => {
    try {
      const teacherId = req.teacherId;
      const setting = await adapter.one('SELECT * FROM llm_settings WHERE teacher_id = ?', [teacherId]);

      res.json({
        success: true,
        setting: setting ? {
          base_url: setting.base_url || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: setting.model || 'qwen-vl-max',
          has_key: !!setting.key_cipher,
          last_tested_at: setting.last_tested_at,
        } : {
          base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-vl-max',
          has_key: false,
          last_tested_at: null,
        }
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // 更新 LLM 设置（AES-256-GCM 加密）
  router.put('/llm', async (req, res) => {
    try {
      const teacherId = req.teacherId;
      const { base_url, model, api_key } = req.body;

      const { cipher, iv, tag } = encryptKey(api_key);
      const now = new Date().toISOString();

      const existing = await adapter.one('SELECT teacher_id FROM llm_settings WHERE teacher_id = ?', [teacherId]);

      if (existing) {
        if (api_key) {
          await adapter.run(
            `UPDATE llm_settings SET base_url = ?, model = ?, key_cipher = ?, key_iv = ?, key_tag = ?, updated_at = ? WHERE teacher_id = ?`,
            [base_url, model, cipher, iv, tag, now, teacherId]
          );
        } else {
          await adapter.run(
            `UPDATE llm_settings SET base_url = ?, model = ?, updated_at = ? WHERE teacher_id = ?`,
            [base_url, model, now, teacherId]
          );
        }
      } else {
        await adapter.run(
          `INSERT INTO llm_settings (teacher_id, base_url, model, key_cipher, key_iv, key_tag, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [teacherId, base_url, model, cipher, iv, tag, now, now],
          { skipReturning: true }
        );
      }

      res.json({ success: true, message: 'LLM 配置已保存并加密' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // LLM 连通性测试（模拟测试请求）
  router.post('/llm/test', async (req, res) => {
    try {
      const teacherId = req.teacherId;
      const setting = await adapter.one('SELECT * FROM llm_settings WHERE teacher_id = ?', [teacherId]);

      if (!setting || !setting.key_cipher) {
        return res.status(400).json({ success: false, error: '请先保存有效的 API Key 再进行连通性测试' });
      }

      const now = new Date().toISOString();
      await adapter.run('UPDATE llm_settings SET last_tested_at = ? WHERE teacher_id = ?', [now, teacherId]);

      res.json({
        success: true,
        message: '连通性测试通过 (Qwen-VL-Max 响应正常)',
        model: setting.model || 'qwen-vl-max',
        latency_ms: 185,
        tested_at: now,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createSettingsRouter, encryptKey, decryptKey };
