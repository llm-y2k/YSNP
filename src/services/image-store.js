/**
 * services/image-store.js — 本地图片存储
 *
 * 把前端 Canvas 切割出的 dataURL 图片落盘到 data/uploads/，返回可回读的 key。
 * 识别阶段再按 key 读回并转回 dataURL 提交给多模态模型。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(process.cwd(), 'data', 'uploads');
const DATA_ROOT = path.resolve(process.cwd(), 'data');

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

/**
 * 安全解析 key → 绝对路径，阻断路径遍历。
 * 仅允许 data/ 目录下的相对路径；拒绝 ..、绝对路径、空字节。
 */
function safeResolve(key) {
  if (!key || typeof key !== 'string') return null;
  if (key.includes('\0')) return null;
  // 拒绝绝对路径与盘符
  if (path.isAbsolute(key) || /^[a-zA-Z]:/.test(key)) return null;
  // 规范化后检查是否逃逸 data/
  const resolved = path.resolve(DATA_ROOT, key);
  if (!resolved.startsWith(DATA_ROOT + path.sep) && resolved !== DATA_ROOT) return null;
  return resolved;
}

/** 解析 dataURL → { ext, buffer }；非 dataURL 原样返回 null */
function parseDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const m = dataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,([\s\S]+)$/);
  if (!m) return null;
  let mime = m[1].toLowerCase();
  if (mime === 'jpeg') mime = 'jpg';
  if (mime === 'svg+xml') mime = 'svg';
  return { ext: mime, buffer: Buffer.from(m[2], 'base64') };
}

/**
 * 保存一张 dataURL 图片。
 * @param {string} dataUrl
 * @param {string} prefix 文件名前缀（如 sheet / crop）
 * @returns {{key:string, path:string, size:number}|null}
 */
function saveImage(dataUrl, prefix) {
  const parsed = parseDataUrl(dataUrl);
  if (!parsed) return null;
  ensureDir(UPLOAD_DIR);
  const name = (prefix || 'img') + '_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex') + '.' + parsed.ext;
  const full = path.join(UPLOAD_DIR, name);
  fs.writeFileSync(full, parsed.buffer);
  return {
    key: 'uploads/' + name,
    path: full,
    size: parsed.buffer.length,
  };
}

/** 读取已存图片并转回 dataURL */
function readAsDataUrl(key) {
  const full = safeResolve(key);
  if (!full || !fs.existsSync(full)) return null;
  const ext = path.extname(full).slice(1).toLowerCase();
  const mime = ext === 'jpg' ? 'jpeg' : (ext || 'png');
  const buf = fs.readFileSync(full);
  return 'data:image/' + mime + ';base64,' + buf.toString('base64');
}

/** 删除一张图片 */
function removeImage(key) {
  const full = safeResolve(key);
  if (!full) return;
  if (fs.existsSync(full)) {
    try { fs.unlinkSync(full); } catch (e) { /* ignore */ }
  }
}

module.exports = { saveImage, readAsDataUrl, removeImage, parseDataUrl, safeResolve, UPLOAD_DIR };
