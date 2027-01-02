#!/usr/bin/env node
/**
 * tools/repair-scans.js — 服务端跑通项目已有修复链路（去黑边 / 纠偏 / 拉正 / 增强 / 二值化）
 *
 * 说明：marketplace 免费诊断版【扫描图片去黑边二值化诊断版】按规则不提供修复能力。
 * 这里使用的是**项目自身已有的** prototype/image-preprocess.js（前端采集流程本就在调用它），
 * 与技能的收费配套无关；本脚本只是把同一套算法在 Node 侧跑出可查看的结果图，便于核验效果。
 *
 * 纯 Node 标准库：tools/jpeg-decode.js 解 JPEG → Canvas 2D 桩（含 translate/rotate 变换）
 * → vm 加载 image-preprocess.js → prepare() → PNG 编码落盘。不修改任何输入文件。
 *
 * 用法：node tools/repair-scans.js <高拍仪JPEG> [输出前缀]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const { decodeJpeg } = require('./jpeg-decode');

/* ---------------- Canvas 2D 桩 ---------------- */

function makeCanvas() {
  let _w = 0, _h = 0, _data = new Uint8ClampedArray(0);
  function alloc() { _data = new Uint8ClampedArray(Math.max(0, _w * _h * 4)); }
  const c = {
    get width() { return _w; }, set width(v) { _w = Math.max(0, v | 0); alloc(); },
    get height() { return _h; }, set height(v) { _h = Math.max(0, v | 0); alloc(); },
    get _data() { return _data; },
    getContext() {
      const ctx = {
        canvas: c,
        fillStyle: '#ffffff',
        _m: [1, 0, 0, 1, 0, 0],      // [a,b,c,d,e,f]
        _stack: [],
        save() { this._stack.push(this._m.slice()); },
        restore() { if (this._stack.length) this._m = this._stack.pop(); },
        translate(x, y) {
          const m = this._m;
          m[4] += m[0] * x + m[2] * y;
          m[5] += m[1] * x + m[3] * y;
        },
        rotate(rad) {
          const cs = Math.cos(rad), sn = Math.sin(rad), m = this._m;
          const a = m[0], b = m[1], cc = m[2], d = m[3];
          m[0] = a * cs + cc * sn; m[1] = b * cs + d * sn;
          m[2] = -a * sn + cc * cs; m[3] = -b * sn + d * cs;
        },
        fillRect() {
          for (let i = 0; i < _data.length; i += 4) {
            _data[i] = 255; _data[i + 1] = 255; _data[i + 2] = 255; _data[i + 3] = 255;
          }
        },
        drawImage(img) {
          const n = arguments.length;
          let sx = 0, sy = 0, sw = img.width, sh = img.height, dx, dy, dw, dh;
          if (n === 3) { dx = arguments[1]; dy = arguments[2]; dw = sw; dh = sh; }
          else if (n === 5) { dx = arguments[1]; dy = arguments[2]; dw = arguments[3]; dh = arguments[4]; }
          else { sx = arguments[1]; sy = arguments[2]; sw = arguments[3]; sh = arguments[4];
            dx = arguments[5]; dy = arguments[6]; dw = arguments[7]; dh = arguments[8]; }
          if (!dw || !dh || !sw || !sh) return;
          const id = img._data, iw = img.width, ih = img.height;
          const m = this._m;
          const identity = m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
          const sample = (fx, fy, o) => {
            let px = sx + fx * sw / dw, py = sy + fy * sh / dh;
            if (px < 0) px = 0; else if (px > iw - 1) px = iw - 1;
            if (py < 0) py = 0; else if (py > ih - 1) py = ih - 1;
            const x0 = px | 0, y0 = py | 0;
            const x1 = x0 < iw - 1 ? x0 + 1 : x0, y1 = y0 < ih - 1 ? y0 + 1 : y0;
            const tx = px - x0, ty = py - y0;
            const i00 = (y0 * iw + x0) * 4, i10 = (y0 * iw + x1) * 4;
            const i01 = (y1 * iw + x0) * 4, i11 = (y1 * iw + x1) * 4;
            for (let k = 0; k < 3; k++) {
              const a = id[i00 + k] * (1 - tx) + id[i10 + k] * tx;
              const b = id[i01 + k] * (1 - tx) + id[i11 + k] * tx;
              _data[o + k] = a * (1 - ty) + b * ty;
            }
            _data[o + 3] = 255;
          };
          if (identity) {
            const X0 = Math.max(0, Math.floor(dx)), X1 = Math.min(_w - 1, Math.ceil(dx + dw) - 1);
            const Y0 = Math.max(0, Math.floor(dy)), Y1 = Math.min(_h - 1, Math.ceil(dy + dh) - 1);
            for (let Y = Y0; Y <= Y1; Y++) {
              for (let X = X0; X <= X1; X++) sample(X - dx, Y - dy, (Y * _w + X) * 4);
            }
          } else {
            // 逆映射：画布像素 (X,Y) → 用户坐标 (u,v)，落在目标矩形内才取样
            const det = m[0] * m[3] - m[1] * m[2];
            if (!det) return;
            const corners = [[dx, dy], [dx + dw, dy], [dx, dy + dh], [dx + dw, dy + dh]].map(([u, v]) => [
              m[0] * u + m[2] * v + m[4], m[1] * u + m[3] * v + m[5]
            ]);
            const X0 = Math.max(0, Math.floor(Math.min.apply(null, corners.map(p => p[0]))));
            const X1 = Math.min(_w - 1, Math.ceil(Math.max.apply(null, corners.map(p => p[0]))));
            const Y0 = Math.max(0, Math.floor(Math.min.apply(null, corners.map(p => p[1]))));
            const Y1 = Math.min(_h - 1, Math.ceil(Math.max.apply(null, corners.map(p => p[1]))));
            for (let Y = Y0; Y <= Y1; Y++) {
              for (let X = X0; X <= X1; X++) {
                const ex = X - m[4], ey = Y - m[5];
                const u = (m[3] * ex - m[2] * ey) / det;
                const v = (-m[1] * ex + m[0] * ey) / det;
                if (u >= dx && u < dx + dw && v >= dy && v < dy + dh) sample(u - dx, v - dy, (Y * _w + X) * 4);
              }
            }
          }
        },
        createImageData(w, h) { return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; },
        getImageData() { return { data: _data, width: _w, height: _h }; },
        putImageData(img) { for (let i = 0; i < _data.length && i < img.data.length; i++) _data[i] = img.data[i]; }
      };
      return ctx;
    },
    toDataURL() { return rgbaUrl(Buffer.from(_data), _w, _h); }
  };
  return c;
}

function rgbaUrl(buf, w, h) {
  return 'data:image/rgba;W=' + w + ',H=' + h + ';base64,' + buf.toString('base64');
}
function parseUrl(u) {
  const m = u.match(/;W=(\d+),H=(\d+);base64,/);
  if (!m) throw new Error('无法解析结果尺寸');
  return { w: +m[1], h: +m[2], rgba: Buffer.from(u.slice(u.indexOf(';base64,') + 8), 'base64') };
}

function createSandbox() {
  const sandbox = {
    setTimeout, clearTimeout, Math, Date, Promise,
    Uint8Array, Uint8ClampedArray, Uint16Array, Uint32Array, Int32Array, Float32Array, Float64Array, WeakMap,
    console,
    document: { createElement(tag) { return tag === 'canvas' ? makeCanvas() : {}; } },
    Image: class {
      constructor() { this.width = 0; this.height = 0; this.naturalWidth = 0; this.naturalHeight = 0; this._data = null; }
      set src(v) {
        const m = v.match(/;W=(\d+),H=(\d+);base64,/);
        if (m) { this.width = this.naturalWidth = +m[1]; this.height = this.naturalHeight = +m[2]; }
        this._data = Buffer.from(v.slice(v.indexOf(';base64,') + 8), 'base64');
        if (typeof this.onload === 'function') setTimeout(() => this.onload(), 0);
      }
    }
  };
  sandbox.window = {};
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'prototype', 'image-preprocess.js'), 'utf8'), sandbox);
  return sandbox.window.YsnpImagePreprocess;
}

/* ---------------- PNG 编码 ---------------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function pngEncode(rgba, w, h) {
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    let o = y * (stride + 1);
    raw[o++] = 0;
    for (let x = 0; x < stride; x++) raw[o++] = rgba[y * stride + x];
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))
  ]);
}

/* ---------------- 主流程 ---------------- */

async function main() {
  const input = process.argv[2];
  const outPrefix = process.argv[3] || path.join('.tmp-e2e', 'out-repair-' + path.basename(input, path.extname(input)));
  // 与项目模板背景 tpl3.jpg（2992×2020，双页横版）一致；可用第 4 参数覆盖
  const aspect = Number(process.argv[4]) || 2992 / 2020;
  if (!input) { console.error('用法：node tools/repair-scans.js <高拍仪JPEG> [输出前缀]'); return 2; }
  const t0 = Date.now();
  const src = fs.readFileSync(input);
  // 只实现了 baseline JPEG 解码；落盘改 PNG 后 data/uploads 里的新件不能直接喂进来
  if (src[0] === 0x89 && src[1] === 0x50) {
    console.error('本工具只解 JPEG，收到的是 PNG：' + input);
    return 2;
  }
  const before = require('crypto').createHash('sha256').update(src).digest('hex');

  const dec = decodeJpeg(src);
  console.log('解码：' + dec.width + 'x' + dec.height + '，' + Math.round((Date.now() - t0) / 10) / 100 + 's');
  const rgba = Buffer.alloc(dec.width * dec.height * 4);
  for (let i = 0, p = 0; i < dec.rgb.length; i += 3, p++) {
    rgba[p * 4] = dec.rgb[i]; rgba[p * 4 + 1] = dec.rgb[i + 1]; rgba[p * 4 + 2] = dec.rgb[i + 2]; rgba[p * 4 + 3] = 255;
  }
  const P = createSandbox();
  const t1 = Date.now();
  const result = await P.prepare(rgbaUrl(rgba, dec.width, dec.height), {
    perspective: true, deskew: true, trim: true, enhance: true, binarize: true,
    aspect: aspect
  });
  console.log('预处理：' + (Date.now() - t1) + 'ms，输出 ' + result.width + 'x' + result.height +
    '，方法 ' + result.method + '，角度 ' + result.angle + '°，裁切 ' + JSON.stringify(result.trim) +
    '，二值化 ' + result.binarMethod + (result.binarRadius ? (' r=' + result.binarRadius) : ''));

  const gray = parseUrl(result.image), bin = parseUrl(result.binar);
  const f1 = outPrefix + '-repaired.png', f2 = outPrefix + '-binar.png', f3 = outPrefix + '-compare.png';
  fs.mkdirSync(path.dirname(path.resolve(f1)), { recursive: true });
  fs.writeFileSync(f1, pngEncode(gray.rgba, gray.w, gray.h));
  fs.writeFileSync(f2, pngEncode(bin.rgba, bin.w, bin.h));
  // 原图 / 修复图并排对照（只读展示，不改动输入）
  const CH = 760;
  const w1 = Math.round(dec.width * CH / dec.height), w2 = Math.round(gray.w * CH / gray.h);
  const cmp = makeCanvas(); cmp.width = w1 + w2 + 20; cmp.height = CH;
  const g = cmp.getContext(); g.fillRect(0, 0, cmp.width, cmp.height);
  g.drawImage({ width: dec.width, height: dec.height, _data: rgba }, 0, 0, w1, CH);
  g.drawImage({ width: gray.w, height: gray.h, _data: gray.rgba }, w1 + 20, 0, w2, CH);
  fs.writeFileSync(f3, pngEncode(Buffer.from(cmp._data), cmp.width, cmp.height));
  const after = require('crypto').createHash('sha256').update(fs.readFileSync(input)).digest('hex');
  console.log('已写出：' + f1 + '、' + f2 + '、' + f3);
  console.log('输入只读校验：' + (before === after ? '通过（SHA-256 未变）' : '失败'));
  console.log('总耗时：' + (Date.now() - t0) + 'ms');
  return 0;
}

main().catch(e => { console.error('修复失败：' + (e && e.stack || e)); process.exit(1); });
