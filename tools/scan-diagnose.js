#!/usr/bin/env node
/**
 * tools/scan-diagnose.js — 【扫描图片去黑边二值化诊断版】只读落地实现
 *
 * 定位：与 marketplace 免费诊断版一致 —— 首轮只读检查，仅输出统计、风险候选、
 * 文件位置与人工复核清单；不修改、覆盖、删除、移动或重命名任何输入文件。
 * 不输出修复后的图像、不做二值化交付、不做格式转换。
 *
 * 在技能自带 scripts/main.py 的 media 检查（文件头 / 扩展名 / 字节数 / EXIF）之外，
 * 针对高拍仪痛点补充三项只读量化统计：
 *   1) 黑边：从 JPEG DC 系数重建 1/8 分辨率亮度图，逐行/列统计暗带宽度
 *   2) 倾斜：纸面边界点线性回归估计横/竖边倾角
 *   3) 二值化可行性：亮度直方图 + Otsu 分离度 + 纸面亮度/动态范围
 *
 * 纯 Node 标准库，无第三方依赖；JPEG 解码只取 DC（不做 IDCT），属于启发式近似。
 *
 * 用法：
 *   node tools/scan-diagnose.js <文件或目录> [--report 新报告路径] [--json]
 *   node tools/scan-diagnose.js .tmp-e2e/in-cam-new.jpg --report docs/高拍仪扫描诊断报告.md
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const TITLE = '扫描图片去黑边二值化诊断版';
const PAID = '扫描图片去黑边二值化';
const RULES_FILE = path.join(os.homedir(), '.workbuddy', 'skills', 'day-02-10-skill-free', 'references', 'rules.json');

// 与技能 references/rules.json 保持一致；技能未安装时回退到内置同款规则
const DEFAULT_RULES = {
  allowed_extensions: ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.tif', '.heic',
    '.mp4', '.mov', '.mkv', '.webm', '.mp3', '.wav', '.flac', '.ogg'],
  skip_directories: ['.git', 'node_modules', 'Library', 'Temp', 'Obj', 'build', 'dist',
    'target', 'venv', '.venv', '__pycache__', 'vendor'],
  max_text_bytes_per_file: 4194304,
  never_modify_input: true,
  privacy: { matched_values_in_report: false },
  limitations: ['diagnostic only', 'heuristics may produce false positives', 'unknown facts remain unknown']
};
let RULES = DEFAULT_RULES;
try { RULES = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8')); } catch (_) { /* 使用内置规则 */ }
const SKIP = new Set(RULES.skip_directories.map(s => s.toLowerCase()));
const EXTS = new Set(RULES.allowed_extensions.map(s => s.toLowerCase()));
const TRIM_DARK_RATIO = 0.45;   // 与 prototype/image-preprocess.js CONFIG.trimDarkRatio 对齐
const TRIM_DARK_NEED = 0.82;    // CONFIG.trimDarkNeed
const TRIM_MAX_FRAC = 0.3;      // CONFIG.trimMaxFrac

/* ---------------- 只读文件遍历 ---------------- */

function walk(p) {
  const st = fs.statSync(p);
  if (st.isFile()) return [p];
  if (!st.isDirectory()) throw new Error('路径既不是文件也不是目录');
  const out = [];
  (function rec(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP.has(e.name.toLowerCase()) || e.name.startsWith('.')) continue;
        rec(full);
      } else if (e.isFile()) out.push(full);
    }
  })(p);
  return out.sort();
}

function fileHeader(buf) {
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.slice(0, 3).toString('latin1') === 'GIF') return 'gif';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpeg';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (buf.slice(4, 8).toString('latin1') === 'ftyp') return 'mp4/quicktime';
  if (buf.slice(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'webm';
  if (buf.slice(0, 3).toString('latin1') === 'ID3') return 'mp3';
  return 'unknown';
}

/* ---------------- JPEG：只读解出 DC 亮度图 ---------------- */

function buildLookup(counts, symbols) {
  const map = new Map();
  let code = 0, k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let j = 0; j < counts[len - 1]; j++) {
      map.set(len * 100000 + code, symbols[k++]);
      code++;
    }
    code <<= 1;
  }
  return map;
}

function makeBitReader(buf, start) {
  let p = start, bit = 8, cur = 0;
  function nextByte() {
    if (p >= buf.length) return 0;
    let v = buf[p++];
    if (v === 0xff) {
      const n = buf[p];
      if (n === 0x00) p++;                       // 字节填充
      else if (n >= 0xd0 && n <= 0xd7) { p++; return nextByte(); }  // RSTn
      else return 0;                            // 遇到标记，补 0
    }
    return v;
  }
  return {
    bit() { if (bit === 8) { cur = nextByte(); bit = 0; } return (cur >> (7 - bit++)) & 1; },
    bits(n) { let v = 0; for (let i = 0; i < n; i++) v = (v << 1) | this.bit(); return v; },
    align() { bit = 8; }   // 重启间隔边界：丢弃残余位，下一个 nextByte 会跨过 RSTn
  };
}

function decodeSym(br, table) {
  let code = 0;
  for (let len = 1; len <= 16; len++) {
    code = (code << 1) | br.bit();
    const s = table.get(len * 100000 + code);
    if (s !== undefined) return s;
  }
  throw new Error('Huffman 码无效');
}

function extend(v, n) { return n === 0 ? 0 : (v < (1 << (n - 1)) ? v - (1 << n) + 1 : v); }

/**
 * 解析 baseline JPEG，返回 { width, height, lum, bw, bh, pxPerBlockX, pxPerBlockY }。
 * lum 为 1/8 分辨率的近似块平均亮度（0..255），只解 DC，不生成任何修复图像。
 */
function jpegLuma(buf) {
  const qt = {}, dcT = {}, acT = {};
  let W = 0, H = 0, comps = [], entropy = -1, restart = 0;
  let i = 2;
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('非 JPEG 文件');
  while (i < buf.length - 1) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m === 0xd8 || m === 0xd9 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    const L = buf.readUInt16BE(i + 2);
    const seg = i + 4;
    if (m === 0xdb) {                                  // DQT
      let q = seg;
      while (q < i + 2 + L) {
        const pq = buf[q] >> 4, id = buf[q] & 15; q++;
        const n = pq ? 128 : 64;
        const t = new Uint16Array(64);
        for (let k = 0; k < 64; k++) t[k] = pq ? buf.readUInt16BE(q + k * 2) : buf[q + k];
        qt[id] = t; q += n;
      }
    } else if (m === 0xc0 || m === 0xc1) {           // SOF0 / SOF1
      H = buf.readUInt16BE(i + 5); W = buf.readUInt16BE(i + 7);
      const n = buf[i + 9];
      for (let c = 0; c < n; c++) {
        const o = i + 10 + c * 3;
        comps.push({ id: buf[o], h: buf[o + 1] >> 4, v: buf[o + 1] & 15, tq: buf[o + 2], td: 0, ta: 0 });
      }
    } else if (m === 0xc4) {                          // DHT
      let q = seg;
      while (q < i + 2 + L) {
        const tc = buf[q] >> 4, th = buf[q] & 15; q++;
        const counts = Array.from(buf.slice(q, q + 16)); q += 16;
        const n = counts.reduce((a, b) => a + b, 0);
        const symbols = Array.from(buf.slice(q, q + n)); q += n;
        (tc === 0 ? dcT : acT)[th] = buildLookup(counts, symbols);
      }
    } else if (m === 0xdd) {                          // DRI
      restart = buf.readUInt16BE(i + 4);
    } else if (m === 0xda) {                          // SOS
      const ns = buf[i + 4];
      for (let c = 0; c < ns; c++) {
        const o = i + 5 + c * 2, id = buf[o], t = buf[o + 1];
        const comp = comps.find(x => x.id === id);
        if (comp) { comp.td = t >> 4; comp.ta = t & 15; }
      }
      entropy = i + 2 + L;
      break;
    }
    i += 2 + L;
  }
  if (!W || !H || !comps.length || entropy < 0) throw new Error('JPEG 结构不完整');
  if (comps.some(c => c.h * c.v > 4)) throw new Error('不支持的采样因子');

  const maxH = Math.max.apply(null, comps.map(c => c.h));
  const maxV = Math.max.apply(null, comps.map(c => c.v));
  // 以采样面积最大的组件作为亮度分量
  const luma = comps.reduce((a, b) => (b.h * b.v > a.h * a.v ? b : a));
  const bw = Math.ceil(W / (8 * maxH)) * luma.h;
  const bh = Math.ceil(H / (8 * maxV)) * luma.v;
  const lum = new Float32Array(bw * bh);
  lum.fill(-1);
  const pxX = 8 * maxH / luma.h, pxY = 8 * maxV / luma.v;

  const br = makeBitReader(buf, entropy);
  const pred = {};
  const mcuCols = Math.ceil(W / (8 * maxH)), mcuRows = Math.ceil(H / (8 * maxV));
  let mcuCount = 0;
  for (let my = 0; my < mcuRows; my++) {
    for (let mx = 0; mx < mcuCols; mx++) {
      if (restart && mcuCount && mcuCount % restart === 0) {
        for (const k in pred) pred[k] = 0;
        br.align();
      }
      mcuCount++;
      for (const c of comps) {
        const dct = dcT[c.td], act = acT[c.ta], q0 = qt[c.tq] ? qt[c.tq][0] : 8;
        for (let vy = 0; vy < c.v; vy++) {
          for (let vx = 0; vx < c.h; vx++) {
            const s = decodeSym(br, dct);
            pred[c.id] = (pred[c.id] || 0) + extend(br.bits(s), s);
            if (c === luma) {
              const bx = mx * c.h + vx, by = my * c.v + vy;
              if (bx < bw && by < bh) {
                // DCT DC 系数 = 8 * (块平均亮度 - 128)
                lum[by * bw + bx] = Math.max(0, Math.min(255, 128 + pred[c.id] * q0 / 8));
              }
            }
            let k = 1;
            while (k < 64) {
              const rs = decodeSym(br, act);
              const run = rs >> 4, size = rs & 15;
              if (size === 0) { if (run === 15) { k += 16; continue; } break; }
              k += run + 1;
              br.bits(size);
            }
          }
        }
      }
    }
  }
  return { width: W, height: H, lum, bw, bh, pxX, pxY };
}

/* ---------------- 只读量化统计 ---------------- */

function percentile(sorted, q) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
}

function linreg(pts) {
  const n = pts.length;
  if (n < 8) return null;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const [x, y] of pts) { sx += x; sy += y; sxx += x * x; sxy += x * y; }
  const d = n * sxx - sx * sx;
  if (Math.abs(d) < 1e-9) return null;
  return (n * sxy - sx * sy) / d;
}

/** 从边缘向内统计连续暗带（块数） */
function darkBand(frac, n, need, cap) {
  let k = 0;
  const max = Math.floor(n * cap);
  while (k < max && frac[k] >= need) k++;
  return k;
}

function analyze(j) {
  const { lum, bw, bh, pxX, pxY, width, height } = j;
  const vals = [];
  for (let p = 0; p < lum.length; p++) if (lum[p] >= 0) vals.push(lum[p]);
  vals.sort((a, b) => a - b);
  if (vals.length < 64) return { error: '可用亮度块不足，无法量化' };

  const paper = percentile(vals, 0.80);
  const darkThr = Math.min(160, Math.max(40, paper * TRIM_DARK_RATIO));
  const rowFrac = new Float64Array(bh), colFrac = new Float64Array(bw);
  for (let y = 0; y < bh; y++) {
    let d = 0;
    for (let x = 0; x < bw; x++) if (lum[y * bw + x] >= 0 && lum[y * bw + x] < darkThr) d++;
    rowFrac[y] = d / bw;
  }
  for (let x = 0; x < bw; x++) {
    let d = 0;
    for (let y = 0; y < bh; y++) if (lum[y * bw + x] >= 0 && lum[y * bw + x] < darkThr) d++;
    colFrac[x] = d / bh;
  }
  const need = TRIM_DARK_NEED, cap = TRIM_MAX_FRAC;
  const top = darkBand(rowFrac, bh, need, cap);
  const bottom = darkBand(Array.from({ length: bh }, (_, k) => rowFrac[bh - 1 - k]), bh, need, cap);
  const left = darkBand(colFrac, bw, need, cap);
  const right = darkBand(Array.from({ length: bw }, (_, k) => colFrac[bw - 1 - k]), bw, need, cap);
  const borders = {
    top: Math.round(top * pxY), bottom: Math.round(bottom * pxY),
    left: Math.round(left * pxX), right: Math.round(right * pxX)
  };

  // 纸面边界点线性回归 → 倾角（排除已判定为黑边的行列）
  const y0 = top, y1 = bh - 1 - bottom, x0 = left, x1 = bw - 1 - right;
  const leftPts = [], rightPts = [], topPts = [], bottomPts = [];
  for (let y = y0; y <= y1; y++) {
    let a = -1, b = -1;
    for (let x = x0; x <= x1; x++) { const v = lum[y * bw + x]; if (v >= darkThr) { if (a < 0) a = x; b = x; } }
    if (a >= 0) { leftPts.push([y, a]); if (b > a) rightPts.push([y, b]); }
  }
  for (let x = x0; x <= x1; x++) {
    let a = -1, b = -1;
    for (let y = y0; y <= y1; y++) { const v = lum[y * bw + x]; if (v >= darkThr) { if (a < 0) a = y; b = y; } }
    if (a >= 0) { topPts.push([x, a]); if (b > a) bottomPts.push([x, b]); }
  }
  // 水平边：y 随 x 的斜率；竖直边：x 随 y 的斜率
  const kt = linreg(topPts), kb = linreg(bottomPts), kl = linreg(leftPts), kr = linreg(rightPts);
  const sh = [kt, kb].filter(v => v !== null), sv = [kl, kr].filter(v => v !== null);
  const angH = sh.length ? sh.reduce((a, b) => a + b, 0) / sh.length : 0;
  const angV = sv.length ? sv.reduce((a, b) => a + b, 0) / sv.length : 0;
  const degH = Math.atan(angH) * 180 / Math.PI;
  const degV = Math.atan(angV) * 180 / Math.PI;
  const angle = (degH - degV) / 2;
  // 透视/梯形指标：上下边不平行度、左右边不平行度、上下边纸面宽度差
  const deg = v => Math.atan(v || 0) * 180 / Math.PI;
  const nonParH = Math.abs(deg(kt) - deg(kb));
  const nonParV = Math.abs(deg(kl) - deg(kr));
  function rowWidth(y) {
    let a = -1, b = -1;
    for (let x = x0; x <= x1; x++) { const v = lum[y * bw + x]; if (v >= darkThr) { if (a < 0) a = x; b = x; } }
    return a >= 0 ? b - a + 1 : 0;
  }
  const ya = y0 + Math.round((y1 - y0) * 0.1), yb = y1 - Math.round((y1 - y0) * 0.1);
  const wa = rowWidth(ya), wb = rowWidth(yb);
  const trapezoid = (wa + wb) > 0 ? (wb - wa) / ((wa + wb) / 2) : 0;

  // 直方图 + Otsu 分离度（只读估计二值化可行性）
  const hist = new Uint32Array(256);
  for (const v of vals) hist[Math.max(0, Math.min(255, Math.round(v)))]++;
  let total = vals.length, sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];
  let wB = 0, sumB = 0, best = 0, otsu = 0;
  const overall = sum / total;
  let varTotal = 0;
  for (let t = 0; t < 256; t++) varTotal += hist[t] * (t - overall) * (t - overall);
  varTotal /= total;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue;
    const wF = total - wB; if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF) / (total * total);
    if (between > best) { best = between; otsu = t; }
  }
  const sep = varTotal > 0 ? best / varTotal : 0;
  let ink = 0;
  for (const v of vals) if (v < otsu) ink++;

  return {
    blocks: bw + 'x' + bh, blockPx: pxX + 'x' + pxY,
    paper: +paper.toFixed(1), darkThr: +darkThr.toFixed(1),
    p5: +percentile(vals, 0.05).toFixed(1), p95: +percentile(vals, 0.95).toFixed(1),
    borders, angle: +angle.toFixed(2), degH: +degH.toFixed(2), degV: +degV.toFixed(2),
    nonParH: +nonParH.toFixed(2), nonParV: +nonParV.toFixed(2),
    trapezoid: +trapezoid.toFixed(3), wTop: wa, wBottom: wb,
    otsu, sep: +sep.toFixed(3), inkRatio: +(ink / total).toFixed(3),
    rowTop: +rowFrac[0].toFixed(3), rowBottom: +rowFrac[bh - 1].toFixed(3),
    colLeft: +colFrac[0].toFixed(3), colRight: +colFrac[bw - 1].toFixed(3),
    width, height
  };
}

/* ---------------- 分级与报告 ---------------- */

const LEVEL = { high: '高风险', review: '需复核', warn: '提示', info: '提示', pass: '通过' };

function findingsFor(file, buf, findings) {
  const add = (level, code, msg, loc) => findings.push({ level, code, msg, loc: loc || file });
  const ext = path.extname(file).toLowerCase();
  const sig = fileHeader(buf);
  if (RULES.allowed_extensions && !EXTS.has(ext)) add('warn', 'EXTENSION', '文件后缀不在首选范围，核实是否属于项目素材。');
  add('info', 'MEDIA_HEADER', '扩展名 ' + ext + '；文件头 ' + sig + '；字节数 ' + buf.length + '。');
  if (buf.length > RULES.max_text_bytes_per_file) add('review', 'SIZE_CAP', '超过 4 MiB，仅按文件头/前段读取，不代表完整扫描。');

  let dims = null;
  if (sig === 'png' && buf.length >= 24) dims = [buf.readUInt32BE(16), buf.readUInt32BE(20)];
  if (sig === 'jpeg') {
    let p = 2;
    while (p < buf.length - 9) {
      if (buf[p] !== 0xff) { p++; continue; }
      const m = buf[p + 1];
      if (m === 0xc0 || m === 0xc1 || m === 0xc2) { dims = [buf.readUInt16BE(p + 7), buf.readUInt16BE(p + 5)]; break; }
      if (m === 0xda || m === 0xd9) break;
      const L = buf.readUInt16BE(p + 2); if (L < 2) break; p += 2 + L;
    }
  }
  if (dims) add('info', 'PIXELS', '像素尺寸 ' + dims[0] + '×' + dims[1] + '。');
  if (buf.slice(0, 1048576).includes(Buffer.from('Exif\0\0', 'latin1')))
    add('review', 'EXIF_PRESENT', '检测到 EXIF 标记；请确认 GPS/设备字段是否适合公开，未清除元数据。');

  if (sig !== 'jpeg') {
    add('review', 'PIXEL_SKIP', '非 baseline JPEG，仅完成文件头级检查；黑边/倾斜量化未执行，需人工复核。');
    return null;
  }
  let j;
  try { j = jpegLuma(buf); } catch (e) {
    add('review', 'PIXEL_SKIP', '像素级解码未完成（' + e.message + '）；标为待复核，不猜测结果。');
    return null;
  }
  const a = analyze(j);
  if (a.error) { add('review', 'PIXEL_SKIP', a.error + '；标为待复核。'); return null; }

  const bs = [['上', a.borders.top, a.height], ['下', a.borders.bottom, a.height],
    ['左', a.borders.left, a.width], ['右', a.borders.right, a.width]];
  const hit = bs.filter(x => x[1] > 0);
  if (hit.length) {
    const severe = hit.some(x => x[1] / x[2] > 0.12);
    add(severe ? 'high' : 'review', 'BLACK_BORDER',
      '检出黑边候选：' + hit.map(x => x[0] + '边约 ' + x[1] + 'px（' + (x[1] / x[2] * 100).toFixed(1) + '%）').join('、') +
      '；首/末行列暗占比 ' + [a.rowTop, a.rowBottom, a.colLeft, a.colRight].join(' / ') + '。仅为启发式候选，需目视复核。');
  } else add('pass', 'BLACK_BORDER', '未检出连续暗边带（阈值 ' + a.darkThr + '，暗占比需 ≥ ' + TRIM_DARK_NEED + '）。');

  const absA = Math.abs(a.angle);
  if (absA > 3) add('high', 'SKEW', '倾斜候选 ' + a.angle + '°（水平边 ' + a.degH + '°，竖直边 ' + a.degV + '°）；纸面边界线性回归估计，需复核。');
  else if (absA > 1) add('review', 'SKEW', '轻微倾斜候选 ' + a.angle + '°（水平边 ' + a.degH + '°，竖直边 ' + a.degV + '°）；启发式估计，需复核。');
  else add('pass', 'SKEW', '未检出明显整体旋转倾斜（估计 ' + a.angle + '°）。');

  const persp = Math.max(a.nonParH, a.nonParV, Math.abs(a.trapezoid) * 20);
  if (persp > 2.5)
    add('high', 'PERSPECTIVE', '透视/梯形变形候选：上下边不平行 ' + a.nonParH + '°、左右边不平行 ' + a.nonParV +
      '°、上下纸面宽度 ' + a.wTop + '→' + a.wBottom + ' 块（梯形比 ' + a.trapezoid + '）。高拍仪俯拍/书本中缝常见，纯旋转纠偏不足，需复核。');
  else if (persp > 1)
    add('review', 'PERSPECTIVE', '轻微透视/梯形变形候选：上下边不平行 ' + a.nonParH + '°、左右边不平行 ' + a.nonParV +
      '°、上下纸面宽度 ' + a.wTop + '→' + a.wBottom + ' 块（梯形比 ' + a.trapezoid + '）；启发式估计，需复核。');
  else add('pass', 'PERSPECTIVE', '未检出明显梯形变形（上下边不平行 ' + a.nonParH + '°，梯形比 ' + a.trapezoid + '）。');

  add('info', 'LUMINANCE', '纸面亮度基准 ' + a.paper + '；5~95 分位 ' + a.p5 + '~' + a.p95 +
    '；暗阈值 ' + a.darkThr + '；亮度块网格 ' + a.blocks + '（每块约 ' + a.blockPx + 'px）。');
  if (a.sep < 0.55 || a.paper < 150)
    add('review', 'BINARIZE_FEASIBILITY', 'Otsu 阈值 ' + a.otsu + '，类间方差分离度 ' + a.sep +
      '，前景占比 ' + (a.inkRatio * 100).toFixed(1) + '%；全局阈值可能不足，需复核局部自适应阈值的必要性。免费版不产出二值图。');
  else
    add('info', 'BINARIZE_FEASIBILITY', 'Otsu 阈值 ' + a.otsu + '，类间方差分离度 ' + a.sep +
      '，前景占比 ' + (a.inkRatio * 100).toFixed(1) + '%；仅为可行性统计，免费版不产出二值图。');
  return { dims: dims || [j.width, j.height], a: a };
}

function reportText(findings, fileCount, input) {
  const order = { high: 0, review: 1, warn: 2, info: 3, pass: 4 };
  findings.sort((x, y) => order[x.level] - order[y.level]);
  const cnt = {};
  for (const f of findings) cnt[f.level] = (cnt[f.level] || 0) + 1;
  let t = '# 免费诊断报告：' + TITLE + '\n\n';
  t += '- 只读模式：未修改输入（never_modify_input=' + String(RULES.never_modify_input) + '）\n';
  t += '- 输入路径：' + input + '\n';
  t += '- 扫描文件：' + fileCount + '\n';
  t += '- 分级汇总：高风险 ' + (cnt.high || 0) + ' / 需复核 ' + (cnt.review || 0) +
    ' / 提示 ' + ((cnt.warn || 0) + (cnt.info || 0)) + ' / 通过 ' + (cnt.pass || 0) + '\n\n';
  t += '| 级别 | 检查项 | 结果 | 位置 |\n|---|---|---|---|\n';
  t += findings.map(f => '| ' + LEVEL[f.level] + ' | ' + f.code + ' | ' +
    f.msg.replace(/\|/g, '/') + ' | ' + f.loc.replace(/\|/g, '/') + ' |').join('\n') + '\n\n';
  t += '## 人工复核清单\n\n';
  t += '1. 目视确认四边暗带是否为桌面背景（黑边），还是答题卡本身的深色区块/装订线；本次只给候选宽度，不做裁切。\n';
  t += '2. 用纸面上下/左右边缘核对估计倾角，注意书本中缝弯曲会被线性拟合成"倾斜"，属于透视变形而非纯旋转。\n';
  t += '3. 复核 EXIF / 设备字段是否包含需脱敏的信息；报告不回显任何密钥、手机号、证件号候选值。\n';
  t += '4. 复核二值化可行性统计：低分离度或低纸面亮度时，全局阈值可能误伤笔画；免费版不生成二值图。\n';
  t += '5. 确认待处理素材的范围与用途，再决定后续动作；本版不修改、覆盖、删除、移动或重命名输入文件。\n\n';
  t += '## 限制与误报说明\n\n';
  t += '- 只读诊断，启发式规则可能产生误报；无法解析的内容标为未知/待复核，不补写不确定事实。\n';
  t += '- 像素级统计基于 JPEG DC 系数重建的 1/8 分辨率亮度近似（不做 IDCT），黑边宽度与倾角为估计值，精度约 ±8px / ±0.5°。\n';
  t += '- 单文件仅读取前 ' + RULES.max_text_bytes_per_file + ' 字节做文本侧检查；非 JPEG 素材只做文件头级检查。\n';
  t += '- 跳过目录：' + RULES.skip_directories.join(', ') + '；隐私规则：不回显匹配值。\n\n';
  t += '进阶：需要完整修复或交付，请在 WorkBuddy 搜索收费配套【' + PAID + '】；价格与状态以商店为准。\n';
  return t;
}

/* ---------------- 入口 ---------------- */

function main() {
  const args = process.argv.slice(2);
  const inputs = [];
  let report = null, asJson = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--report') report = args[++i];
    else if (args[i] === '--json') asJson = true;
    else inputs.push(args[i]);
  }
  if (!inputs.length) {
    console.error('用法：node tools/scan-diagnose.js <文件或目录> [更多路径...] [--report 新报告路径] [--json]');
    console.error('缺少路径时请补充，不猜测输入。');
    return 2;
  }
  for (const input of inputs) if (!fs.existsSync(path.resolve(input))) { console.error('路径不存在：' + input); return 1; }
  if (report) {
    const dest = path.resolve(report);
    if (inputs.some(p => path.resolve(p) === dest)) { console.error('拒绝覆盖输入。'); return 3; }
    if (fs.existsSync(dest) && fs.statSync(dest).isDirectory()) { console.error('报告路径不能是目录。'); return 3; }
  }
  const findings = [];
  let files = [];
  const sha = require('crypto').createHash('sha256');
  for (const input of inputs) {
    const abs = path.resolve(input);
    try { files = files.concat(walk(abs)); }
    catch (e) { findings.push({ level: 'high', code: 'SCAN_FAILED', msg: e.name + ': ' + e.message, loc: input }); }
  }
  for (const f of files) {
    let buf;
    try { buf = fs.readFileSync(f); sha.update(buf); }
    catch (e) { findings.push({ level: 'review', code: 'READ_FAILED', msg: e.name + '，跳过该文件。', loc: f }); continue; }
    try { findingsFor(f, buf, findings); }
    catch (e) { findings.push({ level: 'review', code: 'PARSE_FAILED', msg: e.name + ': ' + e.message + '；标为待复核。', loc: f }); }
  }
  if (!files.length && !findings.length) findings.push({ level: 'warn', code: 'NO_FILES', msg: '路径下无可扫描文件。', loc: inputs.join(', ') });
  findings.push({ level: 'info', code: 'READONLY_PROOF', msg: '输入内容聚合 SHA-256 ' + sha.digest('hex') + '（仅用于后续核对原件未变，不回显内容）。', loc: inputs.join(', ') });

  const text = reportText(findings, files.length, inputs.join('、'));
  if (asJson) console.log(JSON.stringify({ title: TITLE, readonly: true, files: files.length, findings }, null, 2));
  else console.log(text);
  if (report) {
    fs.mkdirSync(path.dirname(path.resolve(report)), { recursive: true });
    fs.writeFileSync(path.resolve(report), text, 'utf8');
    console.log('新报告：' + path.resolve(report));
  }
  return 0;
}

if (require.main === module) process.exit(main());
module.exports = { jpegLuma, analyze, findingsFor, reportText, walk };
