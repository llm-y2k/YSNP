/**
 * routes/settings.js — 个人设置与 LLM 配置接口（AES-256-GCM 加密落库）
 */
const crypto = require('crypto');
const express = require('express');
const { ocrProbe, DS_OCR_DEFAULT_BASE_URL, DS_OCR_PURPOSES } = require('../services/deepseek-ocr');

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
          base_url: setting.base_url || 'https://api.deepseek.com',
          model: setting.model || 'deepseek-flash',
          has_key: !!setting.key_cipher,
          last_tested_at: setting.last_tested_at,
        } : {
          base_url: 'https://api.deepseek.com',
          model: 'deepseek-flash',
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

  // LLM 连通性测试：用已存 Key 真实调用一次 chat/completions（极小请求）
  router.post('/llm/test', async (req, res) => {
    try {
      const teacherId = req.teacherId;
      const setting = await adapter.one('SELECT * FROM llm_settings WHERE teacher_id = ?', [teacherId]);

      if (!setting || !setting.key_cipher) {
        return res.status(400).json({ success: false, error: '请先保存有效的 API Key 再进行连通性测试' });
      }
      const apiKey = decryptKey(setting.key_cipher, setting.key_iv, setting.key_tag);
      if (!apiKey || apiKey === '***解密失败***') {
        return res.status(400).json({ success: false, error: 'API Key 解密失败，请重新保存' });
      }

      const baseUrl = setting.base_url || 'https://api.deepseek.com';
      const model = setting.model || 'deepseek-flash';
      const chat = String(baseUrl).replace(/\/+$/, '') + '/chat/completions';
      const body = {
        model,
        messages: [{ role: 'user', content: '连通性测试，请仅回复“OK”两个字符' }],
        temperature: 0, max_tokens: 16,
      };
      if (/deepseek/i.test(model)) body.thinking = { type: 'disabled' };

      const t0 = Date.now();
      let resp;
      try {
        resp = await fetch(chat, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(30000),
        });
      } catch (e) {
        return res.status(502).json({ success: false, error: '请求模型服务失败：' + e.message });
      }
      if (!resp.ok) {
        const txt = await resp.text().catch(() => '');
        return res.status(502).json({ success: false, error: '模型服务返回 HTTP ' + resp.status + ' ' + txt.slice(0, 200) });
      }
      const json = await resp.json();
      const msg = json && json.choices && json.choices[0] && json.choices[0].message;
      if (!msg) return res.status(502).json({ success: false, error: '模型服务返回结构异常' });

      const latencyMs = Date.now() - t0;
      const now = new Date().toISOString();
      await adapter.run('UPDATE llm_settings SET last_tested_at = ? WHERE teacher_id = ?', [now, teacherId]);

      res.json({
        success: true,
        message: '连通性测试通过',
        model,
        latency_ms: latencyMs,
        tested_at: now,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  /* ---------- OCR 转录 API（DeepSeek /v1/tools/ocr） ---------- */

  // 获取 OCR 设置（密钥掩码返回）
  router.get('/ocr', async (req, res) => {
    try {
      const teacherId = req.teacherId;
      const setting = await adapter.one('SELECT * FROM ocr_settings WHERE teacher_id = ?', [teacherId]);
      res.json({
        success: true,
        setting: setting ? {
          base_url: setting.base_url || DS_OCR_DEFAULT_BASE_URL,
          purpose: DS_OCR_PURPOSES.indexOf(setting.purpose) >= 0 ? setting.purpose : 'text_recognition',
          enabled: setting.enabled === null || setting.enabled === undefined ? true : !!Number(setting.enabled),
          has_key: !!setting.key_cipher,
          last_tested_at: setting.last_tested_at,
        } : {
          base_url: DS_OCR_DEFAULT_BASE_URL,
          purpose: 'text_recognition',
          enabled: true,
          has_key: false,
          last_tested_at: null,
        }
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // 更新 OCR 设置（API Key AES-256-GCM 加密；留空表示不修改已存的 Key）
  router.put('/ocr', async (req, res) => {
    try {
      const teacherId = req.teacherId;
      const { base_url, purpose, enabled, api_key } = req.body || {};
      const baseUrl = String(base_url || '').trim() || DS_OCR_DEFAULT_BASE_URL;
      const purposeVal = DS_OCR_PURPOSES.indexOf(purpose) >= 0 ? purpose : 'text_recognition';
      const enabledVal = enabled === false || enabled === 0 || enabled === '0' ? 0 : 1;

      const existing = await adapter.one('SELECT * FROM ocr_settings WHERE teacher_id = ?', [teacherId]);
      const now = new Date().toISOString();

      if (existing) {
        if (api_key) {
          const { cipher, iv, tag } = encryptKey(String(api_key).trim());
          await adapter.run(
            `UPDATE ocr_settings SET base_url = ?, purpose = ?, enabled = ?, key_cipher = ?, key_iv = ?, key_tag = ?, updated_at = ? WHERE teacher_id = ?`,
            [baseUrl, purposeVal, enabledVal, cipher, iv, tag, now, teacherId]
          );
        } else {
          await adapter.run(
            `UPDATE ocr_settings SET base_url = ?, purpose = ?, enabled = ?, updated_at = ? WHERE teacher_id = ?`,
            [baseUrl, purposeVal, enabledVal, now, teacherId]
          );
        }
      } else {
        const enc = api_key ? encryptKey(String(api_key).trim()) : { cipher: null, iv: null, tag: null };
        await adapter.run(
          `INSERT INTO ocr_settings (teacher_id, base_url, purpose, enabled, key_cipher, key_iv, key_tag, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [teacherId, baseUrl, purposeVal, enabledVal, enc.cipher, enc.iv, enc.tag, now, now],
          { skipReturning: true }
        );
      }

      res.json({ success: true, message: 'OCR 配置已保存并加密' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // OCR 连通性测试：用内置最小 PNG 真实调用 /v1/tools/ocr（1 页，约 0.0015 元）
  router.post('/ocr/test', async (req, res) => {
    try {
      const teacherId = req.teacherId;
      const setting = await adapter.one('SELECT * FROM ocr_settings WHERE teacher_id = ?', [teacherId]);
      if (!setting || !setting.key_cipher) {
        return res.status(400).json({ success: false, error: '请先保存有效的 OCR API Key 再进行连通性测试' });
      }
      const apiKey = decryptKey(setting.key_cipher, setting.key_iv, setting.key_tag);
      if (apiKey === '***解密失败***') {
        return res.status(400).json({ success: false, error: 'API Key 解密失败，请重新保存' });
      }

      const t0 = Date.now();
      let result;
      try {
        result = await ocrProbe({
          baseUrl: setting.base_url,
          apiKey,
          purpose: setting.purpose,
        });
      } catch (err) {
        return res.status(502).json({ success: false, error: err.message });
      }
      const latencyMs = Date.now() - t0;
      const now = new Date().toISOString();
      await adapter.run('UPDATE ocr_settings SET last_tested_at = ? WHERE teacher_id = ?', [now, teacherId]);

      res.json({
        success: true,
        message: 'OCR 连通性测试通过',
        page_count: result.pageCount,
        latency_ms: latencyMs,
        tested_at: now,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createSettingsRouter, encryptKey, decryptKey };
