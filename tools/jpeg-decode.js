#!/usr/bin/env node
/**
 * tools/jpeg-decode.js — 纯 Node baseline JPEG 解码（8bit，无第三方依赖）
 *
 * 供 tools/repair-scans.js 在服务端复用浏览器侧 prototype/image-preprocess.js 时使用：
 * 把高拍仪拍的 JPEG 解成 RGB，再交给 Canvas 桩。只做解码，不写回任何源文件。
 *
 * 支持：DQT / SOF0 / SOF1 / DHT / DRI + RSTn / SOS，4:4:4、4:2:2、4:2:0 采样。
 * 不支持：渐进式（SOF2）、算术编码、12bit 精度 —— 遇到时抛错由调用方降级。
 */
'use strict';

const ZIG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63
];
// 分离式 IDCT 的 1/2 余弦核：f[x] = 1/2 * Σ_u C(u) * F[u] * cos((2x+1)uπ/16)
const IDCT = new Float64Array(64);
for (let u = 0; u < 8; u++) {
  const cu = u === 0 ? 1 / Math.SQRT2 : 1;
  for (let x = 0; x < 8; x++) IDCT[u * 8 + x] = 0.5 * cu * Math.cos((2 * x + 1) * u * Math.PI / 16);
}

function buildLookup(counts, symbols) {
  const map = new Map();
  let code = 0, k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let j = 0; j < counts[len - 1]; j++) { map.set(len * 100000 + code, symbols[k++]); code++; }
    code <<= 1;
  }
  return map;
}

function makeBitReader(buf, start) {
  let p = start, bit = 8, cur = 0;
  function nextByte() {
    if (p >= buf.length) return 0;
    const v = buf[p++];
    if (v === 0xff) {
      const n = buf[p];
      if (n === 0x00) p++;
      else if (n >= 0xd0 && n <= 0xd7) { p++; return nextByte(); }
      else return 0;
    }
    return v;
  }
  return {
    bit() { if (bit === 8) { cur = nextByte(); bit = 0; } return (cur >> (7 - bit++)) & 1; },
    bits(n) { let v = 0; for (let i = 0; i < n; i++) v = (v << 1) | this.bit(); return v; },
    align() { bit = 8; }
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

/** 8x8 分离式 IDCT，输入/输出均为长度 64 的自然顺序数组 */
function idct8(F, out) {
  const tmp = new Float64Array(64);
  for (let u = 0; u < 8; u++) {
    const row = u * 8;
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let v = 0; v < 8; v++) s += F[row + v] * IDCT[v * 8 + x];
      tmp[u * 8 + x] = s;
    }
  }
  for (let x = 0; x < 8; x++) {
    for (let y = 0; y < 8; y++) {
      let s = 0;
      for (let u = 0; u < 8; u++) s += tmp[u * 8 + x] * IDCT[u * 8 + y];
      const v = Math.round(s + 128);
      out[y * 8 + x] = v < 0 ? 0 : (v > 255 ? 255 : v);
    }
  }
}

/**
 * @returns {{width:number,height:number,rgb:Buffer}}
 */
function decodeJpeg(buf) {
  const qt = {}, dcT = {}, acT = {};
  let W = 0, H = 0, comps = [], entropy = -1, restart = 0, progressive = false;
  let i = 2;
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('非 JPEG 文件');
  while (i < buf.length - 1) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m === 0xd8 || m === 0xd9 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    const L = buf.readUInt16BE(i + 2), seg = i + 4;
    if (m === 0xdb) {
      let q = seg;
      while (q < i + 2 + L) {
        const pq = buf[q] >> 4, id = buf[q] & 15; q++;
        const t = new Uint16Array(64);
        for (let k = 0; k < 64; k++) t[k] = pq ? buf.readUInt16BE(q + k * 2) : buf[q + k];
        qt[id] = t; q += pq ? 128 : 64;
      }
    } else if (m === 0xc0 || m === 0xc1) {
      if (buf[i + 4] !== 8) throw new Error('仅支持 8bit 精度');
      H = buf.readUInt16BE(i + 5); W = buf.readUInt16BE(i + 7);
      const n = buf[i + 9];
      for (let c = 0; c < n; c++) {
        const o = i + 10 + c * 3;
        comps.push({ id: buf[o], h: buf[o + 1] >> 4, v: buf[o + 1] & 15, tq: buf[o + 2], td: 0, ta: 0 });
      }
    } else if (m === 0xc2) progressive = true;
    else if (m === 0xc4) {
      let q = seg;
      while (q < i + 2 + L) {
        const tc = buf[q] >> 4, th = buf[q] & 15; q++;
        const counts = Array.from(buf.slice(q, q + 16)); q += 16;
        const n = counts.reduce((a, b) => a + b, 0);
        const symbols = Array.from(buf.slice(q, q + n)); q += n;
        (tc === 0 ? dcT : acT)[th] = buildLookup(counts, symbols);
      }
    } else if (m === 0xdd) restart = buf.readUInt16BE(i + 4);
    else if (m === 0xda) {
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
  if (progressive) throw new Error('渐进式 JPEG 不支持');
  if (!W || !H || comps.length < 1 || entropy < 0) throw new Error('JPEG 结构不完整或非 YCbCr 三通道');
  const maxH = Math.max.apply(null, comps.map(c => c.h));
  const maxV = Math.max.apply(null, comps.map(c => c.v));
  const mcuCols = Math.ceil(W / (8 * maxH)), mcuRows = Math.ceil(H / (8 * maxV));

  const planes = {};
  for (const c of comps) {
    planes[c.id] = { w: mcuCols * c.h * 8, h: mcuRows * c.v * 8, data: new Uint8Array(mcuCols * c.h * 8 * mcuRows * c.v * 8) };
  }
  const br = makeBitReader(buf, entropy);
  const pred = {};
  const block = new Float64Array(64), spatial = new Uint8Array(64);
  let mcuCount = 0;
  for (let my = 0; my < mcuRows; my++) {
    for (let mx = 0; mx < mcuCols; mx++) {
      if (restart && mcuCount && mcuCount % restart === 0) { for (const k in pred) pred[k] = 0; br.align(); }
      mcuCount++;
      for (const c of comps) {
        const dct = dcT[c.td], act = acT[c.ta], q = qt[c.tq];
        const pl = planes[c.id];
        for (let vy = 0; vy < c.v; vy++) {
          for (let vx = 0; vx < c.h; vx++) {
            block.fill(0);
            const s = decodeSym(br, dct);
            pred[c.id] = (pred[c.id] || 0) + extend(br.bits(s), s);
            block[0] = pred[c.id] * q[0];
            let k = 1;
            while (k < 64) {
              const rs = decodeSym(br, act), run = rs >> 4, size = rs & 15;
              if (size === 0) { if (run === 15) { k += 16; continue; } break; }
              k += run;
              if (k < 64) block[ZIG[k]] = extend(br.bits(size), size) * q[k];
              k++;
            }
            // 反量化已乘在 block 上（ZIG[k] 转回自然顺序），直接送入 IDCT
            idct8(block, spatial);
            const bx = (mx * c.h + vx) * 8, by = (my * c.v + vy) * 8;
            for (let yy = 0; yy < 8; yy++) {
              let o = (by + yy) * pl.w + bx;
              for (let xx = 0; xx < 8; xx++) pl.data[o + xx] = spatial[yy * 8 + xx];
            }
          }
        }
      }
    }
  }

  const Y = planes[comps[0].id];
  const rgb = Buffer.alloc(W * H * 3);
  if (comps.length === 1) {
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const yy = Y.data[y * Y.w + x];
        const p = (y * W + x) * 3;
        rgb[p] = yy; rgb[p + 1] = yy; rgb[p + 2] = yy;
      }
    }
  } else {
    const Cb = planes[comps[1].id], Cr = planes[comps[2].id];
    for (let y = 0; y < H; y++) {
      const cy = Math.min(Cb.h - 1, (y * Cb.h / H) | 0);
      for (let x = 0; x < W; x++) {
        const cx = Math.min(Cb.w - 1, (x * Cb.w / W) | 0);
        const yy = Y.data[y * Y.w + x];
        const cb = Cb.data[cy * Cb.w + cx] - 128, cr = Cr.data[cy * Cr.w + cx] - 128;
        const p = (y * W + x) * 3;
        let r = yy + 1.402 * cr, g = yy - 0.344136 * cb - 0.714136 * cr, b = yy + 1.772 * cb;
        rgb[p] = r < 0 ? 0 : (r > 255 ? 255 : r);
        rgb[p + 1] = g < 0 ? 0 : (g > 255 ? 255 : g);
        rgb[p + 2] = b < 0 ? 0 : (b > 255 ? 255 : b);
      }
    }
  }
  return { width: W, height: H, rgb };
}

module.exports = { decodeJpeg };
