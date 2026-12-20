/**
 * image-preprocess.js — 答题卡照片预处理模块
 *
 * 独立模块，只依赖浏览器 Canvas 2D，无第三方库。
 * 暴露 window.YsnpImagePreprocess，主页面通过它调用：
 *
 *   const result = await YsnpImagePreprocess.prepare(dataUrl, {
 *     perspective: true,  // 透视变形拉正（低分辨率粗检测 + 高分辨率重检测）
 *     deskew: true,       // 旋转倾斜矫正（投影方差法，透视失败时兜底）
 *     trim: true,         // 去黑边（按纸面亮度自适应，透视失败时尤其必要）
 *     enhance: true,      // 灰度 + CLAHE 局部对比度 + 轻锐化
 *     binarize: true,     // 追加二值化（Sauvola），结果在 result.binar，供客观题切图
 *     aspect: 0.707,      // 可选：模板宽高比（A4），用于透视输出尺寸
 *     templateBg: dataUrl // 可选：模板背景图，给出后把实拍配准回模板坐标系
 *   });
 *   // result = { image: dataURL, binar, angle, perspective, quad, method, trim, reg, width, height }
 *
 * 处理顺序：透视拉正 → 倾斜矫正 → 去黑边 →（可选）模板配准 → 图像增强 →（可选）二值化 → 输出 JPEG。
 * 二值化取增强前的灰度，避免 CLAHE 放大纸纹噪声后污染阈值。
 * 每一步都可以单独调用，方便调试或修改算法。
 */
(function (global) {
  'use strict';

  // 所有可调阈值集中在这里，方便按实际照片调参
  var CONFIG = {
    sourceMaxSide: 2400,     // 变换用源图最长边
    detectSide: 700,         // 低分辨率粗检测最长边
    refineSide: 1600,        // 高分辨率重检测 ROI 最长边
    refineMargin: 0.12,      // 重检测 ROI 在粗四边形外扩比例
    refineMaxDev: 0.28,      // 重检测结果与粗检测允许的最大偏差（相对边长）
    minQuadAreaRatio: 0.55,  // 四边形面积 / 画面面积下限：低于此值判定为卷内作答框，不拉正
    approxEpsRatio: 0.02,    // 四边形近似容差 / 凸包周长（OpenCV 文档扫描的通行取值）
    edgeMinMag: 36,          // Sobel 边缘最小幅值
    edgeMaxPoints: 26000,    // Hough 输入点上限
    houghAngleStep: 1,       // Hough 角度步长（度）
    lineAngleTol: 22,        // 归为近水平/近垂直的角度容差（度）
    claheTiles: 8,           // CLAHE 网格数（每边）
    claheClip: 2.0,          // CLAHE 裁剪倍数
    claheEnabled: true,      // 增强时默认启用 CLAHE
    probeSide: 480,          // 去黑边探测的最长边
    trimDarkRatio: 0.45,     // 黑边灰度 < 纸面亮度 × 该比例
    trimDarkNeed: 0.82,      // 一行/列暗像素占比达到该值判定为黑边带
    trimMaxFrac: 0.3,        // 单边最多裁掉的比例
    trimMargin: 0.005,       // 裁切后保留的安全边距（相对短边）
    tiltInkRatio: 0.7,       // 倾斜探测：灰度 < 纸面亮度 × 该比例视为墨迹
    tiltInkMax: 160,         // 倾斜探测墨迹阈值的绝对上限（深色背景防误判）
    tiltRange: 6,            // 倾斜探测角度范围（±度）
    tiltStep: 0.5,           // 倾斜探测角度步长（度）
    binarMethod: 'sauvola',  // 二值化算法：sauvola（抗光照不均）/ bradley（更快）/ otsu（全局回退）
    binarRadiusFrac: 0.018,  // 局部窗口半径占短边比例（随分辨率自适应）
    binarRadiusMin: 8,       // 窗口半径下限
    binarRadiusMax: 40,      // 窗口半径上限
    binarK: 0.2,             // Sauvola 抑制参数 k（scikit-image 默认 0.2；Bradley 复用为 1−t 的 t）
    binarL: 128,             // Sauvola 动态范围归一化基准 R（8bit 取 0.5×量程 = 128）
    binarContrast: 12,       // 局部标准差低于此值判为纸面/整块底色，不让噪声染黑
    regSide: 700,            // 模板配准的工作边长（像素）
    regEdgeRatio: 0.28,      // 配准边缘阈值 / 纸面亮度
    regMaxShift: 0.08,       // 平移搜索上限（占宽比）
    regRefineGain: 0.015,    // 旋转/缩放候选需比纯平移高出的交并比余量，防噪声采纳
    regMinScore: 0.22,       // 配准可信下限，低于此值保持原画幅不做位移
    shadowKernel: 13         // 仿照 Doc-Image-Tool DocShadowRemoval 的背景估计局部核大小
  };

  /* ---------------- 基础工具 ---------------- */

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function cropCanvas(src, x, y, w, h) {
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(src, x, y, w, h, 0, 0, w, h);
    return c;
  }

  function gaussianBlur(g, w, h, sigma) {
    var k = Math.max(1, Math.round(sigma * 3));
    var kern = new Float64Array(2 * k + 1), sum = 0;
    for (var i = -k; i <= k; i++) { var v = Math.exp(-i * i / (2 * sigma * sigma)); kern[i + k] = v; sum += v; }
    for (var t = 0; t < kern.length; t++) kern[t] /= sum;
    // 边界用"复制最外像素"处理，把 clamp 提到循环外，内层只做乘加
    var tmp = new Float64Array(g.length), out = new Uint8Array(g.length);
    var x, y, a, acc;
    for (y = 0; y < h; y++) {
      var row = y * w;
      for (x = 0; x < w; x++) {
        acc = 0;
        for (a = -k; a <= k; a++) {
          var sx = x + a; if (sx < 0) sx = 0; else if (sx >= w) sx = w - 1;
          acc += g[row + sx] * kern[a + k];
        }
        tmp[row + x] = acc;
      }
    }
    for (y = 0; y < h; y++) {
      var r2 = y * w;
      for (x = 0; x < w; x++) {
        acc = 0;
        for (a = -k; a <= k; a++) {
          var sy = y + a; if (sy < 0) sy = 0; else if (sy >= h) sy = h - 1;
          acc += tmp[sy * w + x] * kern[a + k];
        }
        out[r2 + x] = (acc + 0.5) | 0;
      }
    }
    return out;
  }

  function imgFromDataUrl(dataUrl) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('图片解码失败')); };
      img.src = dataUrl;
    });
  }

  function canvasFromDataUrl(dataUrl) {
    return imgFromDataUrl(dataUrl).then(function (img) {
      var c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0);
      return c;
    });
  }

  function scaleCanvas(src, maxSide) {
    var scale = Math.min(1, maxSide / Math.max(src.width, src.height));
    if (scale === 1) return src;
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(src.width * scale));
    c.height = Math.max(1, Math.round(src.height * scale));
    var ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(src, 0, 0, c.width, c.height);
    return c;
  }

  // 同一张画布在本模块里会被反复转灰度（轮廓检测、粗检测、ROI 重检测、去黑边探测、增强），
  // 而画布都是"写完一次再读"，所以按画布缓存灰度缓冲。若日后要复用画布对象，需先清缓存。
  var GRAY = (typeof WeakMap === 'function') ? new WeakMap() : null;

  function grayData(src) {
    var w = src.width, h = src.height;
    if (GRAY) {
      var hit = GRAY.get(src);
      if (hit && hit.w === w && hit.h === h) return hit;
    }
    var ctx = src.getContext('2d', { willReadFrequently: true });
    var d = ctx.getImageData(0, 0, w, h).data;
    var g = new Uint8Array(w * h);
    // 77/150/29 是 Rec.601 系数 ×256 的整数近似，逐像素省掉 Math.round
    for (var i = 0, p = 0; i < d.length; i += 4, p++) {
      g[p] = (77 * d[i] + 150 * d[i + 1] + 29 * d[i + 2]) >> 8;
    }
    var res = { g: g, w: w, h: h };
    if (GRAY) GRAY.set(src, res);
    return res;
  }

  function grayCanvas(src) {
    var gd = grayData(src), w = gd.w, h = gd.h, g = gd.g;
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var ctx = c.getContext('2d', { willReadFrequently: true });
    var out = ctx.createImageData(w, h);
    for (var p = 0; p < g.length; p++) {
      var v = g[p];
      out.data[p * 4] = v;
      out.data[p * 4 + 1] = v;
      out.data[p * 4 + 2] = v;
      out.data[p * 4 + 3] = 255;
    }
    ctx.putImageData(out, 0, 0);
    return c;
  }

  /* ---------------- 旋转倾斜矫正 ---------------- */

  // 文字行水平时，水平投影（每行墨迹像素数）的方差最大。
  // 只遍历墨迹像素做最近邻旋转，不再逐角度 drawImage + getImageData：
  // 原实现 25 个角度 = 25 次整幅画布读回，那就是这一步唯一的开销来源。
  function tiltScore(ink, m, w, h, sinA, cosA) {
    var rows = new Float64Array(h);
    var cx = w * 0.5, cy = h * 0.5, v = 0;
    for (var i = 0; i < m; i++) {
      var dx = ink[i * 2] - cx, dy = ink[i * 2 + 1] - cy;
      var ry = (dy * cosA + dx * sinA + cy) | 0;
      if (ry >= 0 && ry < h) rows[ry]++;
    }
    var mean = m / h;
    for (var y = 0; y < h; y++) { var t = rows[y] - mean; v += t * t; }
    return v / h;
  }

  function detectTilt(src) {
    var small = scaleCanvas(src, 520);
    var gd = grayData(small), w = gd.w, h = gd.h, g = gd.g;
    // 墨迹阈值跟着纸面亮度走：闪光灯下纸面 250 与暗光下纸面 160 用同一个固定 140 必然误判
    var paper = paperLevel(g, w, h);
    var thr = Math.min(CONFIG.tiltInkMax, Math.round(paper * CONFIG.tiltInkRatio));
    var ink = new Int32Array(w * h * 2), m = 0;
    for (var y0 = 0; y0 < h; y0++) {
      var row = y0 * w;
      for (var x0 = 0; x0 < w; x0++) {
        if (g[row + x0] < thr) { ink[m * 2] = x0; ink[m * 2 + 1] = y0; m++; }
      }
    }
    // 笔画太少时投影方差没有意义（空白页/纯背景），直接判定不需要矫正
    if (m < Math.max(64, w * h * 0.004)) return 0;
    var best = 0, bestScore = -1, zero = 0;
    for (var a = -CONFIG.tiltRange; a <= CONFIG.tiltRange + 1e-6; a += CONFIG.tiltStep) {
      var rad = a * Math.PI / 180;
      var s = tiltScore(ink, m, w, h, Math.sin(rad), Math.cos(rad));
      if (Math.abs(a) < 0.01) zero = s;
      if (s > bestScore) { bestScore = s; best = a; }
    }
    // 提升不足 4% 视为本来就正，避免误矫正
    if (zero > 0 && bestScore < zero * 1.04) return 0;
    return Math.abs(best) < 0.3 ? 0 : best;
  }

  function rotateCanvas(src, angle) {
    if (!angle) return src;
    var rad = angle * Math.PI / 180;
    var c = document.createElement('canvas');
    c.width = Math.ceil(src.width * Math.abs(Math.cos(rad)) + src.height * Math.abs(Math.sin(rad)));
    c.height = Math.ceil(src.width * Math.abs(Math.sin(rad)) + src.height * Math.abs(Math.cos(rad)));
    var ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate(rad);
    ctx.drawImage(src, -src.width / 2, -src.height / 2);
    return c;
  }

  /* ---------------- 图像增强 ---------------- */

  // CLAHE：对比度受限自适应直方图均衡。
  // 把图像划成网格，每格独立做直方图均衡并裁剪放大倍数，再在像素处双线性插值，
  // 比全局拉伸更能处理手机拍照一侧有阴影、光照不均的情况。
  function clahe(g, w, h, opts) {
    opts = opts || {};
    var tilesX = Math.max(2, opts.tilesX || CONFIG.claheTiles);
    var tilesY = Math.max(2, opts.tilesY || CONFIG.claheTiles);
    var clip = opts.clipLimit || CONFIG.claheClip;
    var tw = Math.ceil(w / tilesX), th = Math.ceil(h / tilesY);
    var maps = new Array(tilesX * tilesY);

    for (var ty = 0; ty < tilesY; ty++) {
      for (var tx = 0; tx < tilesX; tx++) {
        // 必须用浮点直方图：裁剪后摊回的像素数是小数，整数数组会截断导致 CDF 失真
        var hist = new Float64Array(256);
        var x0 = tx * tw, x1 = Math.min(w, x0 + tw);
        var y0 = ty * th, y1 = Math.min(h, y0 + th);
        var count = 0;
        for (var y = y0; y < y1; y++) {
          for (var x = x0; x < x1; x++) { hist[g[y * w + x]]++; count++; }
        }
        if (!count) { maps[ty * tilesX + tx] = null; continue; }

        // 裁剪直方图：把超过限值的像素均匀摊回各灰度级，抑制噪声放大
        var limit = Math.max(1, Math.round(clip * count / 256));
        var excess = 0;
        for (var b = 0; b < 256; b++) {
          if (hist[b] > limit) { excess += hist[b] - limit; hist[b] = limit; }
        }
        if (excess) {
          var add = excess / 256;
          for (var b2 = 0; b2 < 256; b2++) hist[b2] += add;
        }
        var cdf = new Float64Array(256), acc = 0;
        for (var b3 = 0; b3 < 256; b3++) { acc += hist[b3]; cdf[b3] = acc / count; }
        var map = new Uint8Array(256);
        for (var b4 = 0; b4 < 256; b4++) map[b4] = Math.round(clamp(cdf[b4] * 255, 0, 255));
        maps[ty * tilesX + tx] = map;
      }
    }

    // 空网格用恒等映射占位，插值循环里就不必逐像素判空
    var ident = new Uint8Array(256);
    for (var z = 0; z < 256; z++) ident[z] = z;
    for (var mi = 0; mi < maps.length; mi++) if (!maps[mi]) maps[mi] = ident;

    // 网格索引与权重按行/列各算一次：w*h 次除法降到 w+h 次
    var colI = new Int32Array(w), colW = new Float64Array(w), colR = new Int32Array(w);
    for (var cx = 0; cx < w; cx++) {
      var fx = (cx + 0.5) / w * tilesX - 0.5;
      var gx0 = Math.floor(fx), ax = fx - gx0;
      if (gx0 < 0) { ax = 0; gx0 = 0; }
      if (gx0 >= tilesX - 1) { gx0 = tilesX - 1; ax = 0; }
      colI[cx] = gx0; colW[cx] = ax; colR[cx] = gx0 + 1 < tilesX ? gx0 + 1 : gx0;
    }
    var rowI = new Int32Array(h), rowW = new Float64Array(h), rowB = new Int32Array(h);
    for (var cy = 0; cy < h; cy++) {
      var fy = (cy + 0.5) / h * tilesY - 0.5;
      var gy0 = Math.floor(fy), ay = fy - gy0;
      if (gy0 < 0) { ay = 0; gy0 = 0; }
      if (gy0 >= tilesY - 1) { gy0 = tilesY - 1; ay = 0; }
      rowI[cy] = gy0; rowW[cy] = ay; rowB[cy] = gy0 + 1 < tilesY ? gy0 + 1 : gy0;
    }

    var out = new Uint8Array(w * h);
    for (var yy = 0; yy < h; yy++) {
      var base0 = rowI[yy] * tilesX, base1 = rowB[yy] * tilesX, ay2 = rowW[yy], off = yy * w;
      for (var xx = 0; xx < w; xx++) {
        var c0 = colI[xx], c1 = colR[xx], ax2 = colW[xx];
        var v = g[off + xx];
        var top = maps[base0 + c0][v] + (maps[base0 + c1][v] - maps[base0 + c0][v]) * ax2;
        var bot = maps[base1 + c0][v] + (maps[base1 + c1][v] - maps[base1 + c0][v]) * ax2;
        out[off + xx] = (top + (bot - top) * ay2 + 0.5) | 0;
      }
    }
    return out;
  }

  function claheCanvas(src, opts) {
    var gd = grayData(src);
    var enhanced = clahe(gd.g, gd.w, gd.h, opts);
    var c = document.createElement('canvas');
    c.width = gd.w; c.height = gd.h;
    var ctx = c.getContext('2d', { willReadFrequently: true });
    var d = ctx.createImageData(gd.w, gd.h);
    for (var p = 0; p < enhanced.length; p++) {
      var v = enhanced[p];
      d.data[p * 4] = v; d.data[p * 4 + 1] = v; d.data[p * 4 + 2] = v; d.data[p * 4 + 3] = 255;
    }
    ctx.putImageData(d, 0, 0);
    return c;
  }

  function enhanceCanvas(src, opts) {
    opts = opts || {};
    // 直接复用灰度缓存：原先要 drawImage + getImageData 再算一遍灰度，等于多读一次整幅像素
    var gd = grayData(src), w = gd.w, h = gd.h, g = gd.g;

    // 先用 CLAHE 做局部对比度增强（默认），再轻锐化；可通过 opts.clahe=false 关闭
    var base;
    if (opts.clahe !== false && CONFIG.claheEnabled) {
      base = clahe(g, w, h, opts);
    } else {
      var hist = new Uint32Array(256);
      for (var hp = 0; hp < g.length; hp++) hist[g[hp]]++;
      var total = g.length, acc = 0, lo = 0, hi = 255;
      for (var v0 = 0; v0 < 256; v0++) { acc += hist[v0]; if (acc >= total * 0.01) { lo = v0; break; } }
      acc = 0;
      for (var v1 = 255; v1 >= 0; v1--) { acc += hist[v1]; if (acc >= total * 0.01) { hi = v1; break; } }
      if (hi - lo < 60) { var mid = (hi + lo) / 2; lo = Math.max(0, mid - 40); hi = Math.min(255, mid + 40); }
      var scale0 = 255 / (hi - lo);
      base = new Uint8Array(w * h);
      for (var q0 = 0; q0 < g.length; q0++) base[q0] = clamp((g[q0] - lo) * scale0, 0, 255);
    }

    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var ctx = c.getContext('2d', { willReadFrequently: true });
    var d = ctx.createImageData(w, h), data = d.data;

    // 3×3 轻锐化：out = 中心×1.16 − 邻域均值×0.16。
    // 邻域索引用边缘复制（clamp）代替逐像素 continue，内层无分支；
    // 系数乘 900 转成整数后一次除法，等价于 center*116/900 − (sum/9)*16/900。
    var x, y, row, up, dn, xl, xr, center, sum, o;
    var lastX = w - 1;
    for (y = 0; y < h; y++) {
      row = y * w;
      up = y > 0 ? row - w : row;
      dn = y < h - 1 ? row + w : row;
      var off4 = row * 4;
      for (x = 0; x < w; x++) {
        xl = x > 0 ? x - 1 : 0;
        xr = x < lastX ? x + 1 : lastX;
        center = base[row + x];
        sum = base[up + xl] + base[up + x] + base[up + xr] +
              base[row + xl] + center + base[row + xr] +
              base[dn + xl] + base[dn + x] + base[dn + xr];
        o = (center * 1044 - sum * 16) / 900;
        var v = o < 0 ? 0 : (o > 255 ? 255 : (o + 0.5) | 0);
        var q = off4 + x * 4;
        data[q] = v; data[q + 1] = v; data[q + 2] = v; data[q + 3] = 255;
      }
    }
    ctx.putImageData(d, 0, 0);
    return c;
  }

  /* ---------------- 二值化 ---------------- */

  // 去椒盐：3×3 内墨迹邻居少于 2 个的孤立点抹掉（自适应阈值在纸面总会留下单像素残渣）
  function despeckle(ink, w, h) {
    var copy = new Uint8Array(ink);
    for (var y = 1; y < h - 1; y++) {
      var row = y * w;
      for (var x = 1; x < w - 1; x++) {
        var p = row + x;
        if (!copy[p]) { ink[p] = 0; continue; }
        var n = copy[p - w - 1] + copy[p - w] + copy[p - w + 1] +
                copy[p - 1] + copy[p + 1] +
                copy[p + w - 1] + copy[p + w] + copy[p + w + 1];
        ink[p] = n >= 2 ? 1 : 0;
      }
    }
    return ink;
  }

  /**
   * 自适应二值化：逐像素与"局部窗口统计量"比较，一侧有闪光、一侧有阴影也能分干净。
   * 窗口统计走"行前缀和 → 列滑窗"（等价于积分图，但只占 2r+1 行缓冲，内存和缓存都友好）；
   * 边界按复制最外圈像素处理，于是每个窗口像素数恒定，内层不必逐点算有效面积。
   *   sauvola：T = m·(1 + k·(σ/R − 1))，笔画边缘保真最好；
   *   bradley ：T = m·(1 − k)，即 σ≡R 的特例，更快但整块填涂区容易被当成笔画。
   * 返回 { ink:Uint8Array(1=墨迹), w, h, method, radius }。
   */
  function binarizeMask(g, w, h, opts) {
    opts = opts || {};
    var method = opts.method || CONFIG.binarMethod;
    var out = new Uint8Array(w * h);

    if (method === 'otsu') {
      var th = otsuThreshold(g);
      var n0 = 0;
      for (var i0 = 0; i0 < g.length; i0++) { out[i0] = g[i0] < th ? 1 : 0; n0 += out[i0]; }
      return { ink: out, w: w, h: h, method: 'otsu', radius: 0, threshold: th, inkRatio: n0 / g.length };
    }

    var r = opts.radius;
    if (!r) {
      r = Math.min(w, h) * CONFIG.binarRadiusFrac;
      r = r < CONFIG.binarRadiusMin ? CONFIG.binarRadiusMin
        : (r > CONFIG.binarRadiusMax ? CONFIG.binarRadiusMax : Math.round(r));
    }
    var win = 2 * r + 1, pw = w + 2 * r;
    var k = opts.k == null ? CONFIG.binarK : opts.k;
    var R = opts.R == null ? CONFIG.binarL : opts.R;
    var minVar = (opts.contrast == null ? CONFIG.binarContrast : opts.contrast);
    minVar = minVar * minVar;
    var inv = 1 / (win * win);

    var band = new Uint32Array(win * w), bandSq = new Uint32Array(win * w);
    var colSum = new Uint32Array(w), colSq = new Uint32Array(w);
    var pre = new Uint32Array(pw), preSq = new Uint32Array(pw);
    var lastX = w - 1, lastY = h - 1, x, t, j, v;

    for (t = 0; t < h + 2 * r; t++) {
      var slot = (t % win) * w;
      if (t >= win) {   // 窗口下移一行：被挤掉的正是本槽里的旧行（行号差 win，同余）
        for (x = 0; x < w; x++) { colSum[x] -= band[slot + x]; colSq[x] -= bandSq[slot + x]; }
      }
      var srcRow = (t - r < 0 ? 0 : (t - r > lastY ? lastY : t - r)) * w;
      var s = 0, q = 0;
      for (j = 0; j < pw; j++) {
        var cxi = j - r; if (cxi < 0) cxi = 0; else if (cxi > lastX) cxi = lastX;
        v = g[srcRow + cxi];
        s += v; q += v * v;
        pre[j] = s; preSq[j] = q;
      }
      for (x = 0; x < w; x++) {
        var hi = x + win - 1, lo = x > 0 ? pre[x - 1] : 0, lo2 = x > 0 ? preSq[x - 1] : 0;
        var hs = pre[hi] - lo, hq = preSq[hi] - lo2;
        band[slot + x] = hs; bandSq[slot + x] = hq;
        colSum[x] += hs; colSq[x] += hq;
      }
      var oy = t - 2 * r;
      if (oy < 0 || oy > lastY) continue;
      var rowOff = oy * w;
      if (method === 'bradley') {
        var bf = 1 - k;
        for (x = 0; x < w; x++) {
          out[rowOff + x] = g[rowOff + x] < colSum[x] * inv * bf ? 1 : 0;
        }
      } else {
        for (x = 0; x < w; x++) {
          var mean = colSum[x] * inv;
          var varv = colSq[x] * inv - mean * mean;
          // 局部几乎没有明暗差 → 空白纸面或整块底色，直接判背景
          out[rowOff + x] = (varv > minVar && g[rowOff + x] < mean * (1 + k * (Math.sqrt(varv) / R - 1))) ? 1 : 0;
        }
      }
    }
    if (opts.despeckle !== false) despeckle(out, w, h);
    var inkCount = 0;
    for (var c = 0; c < out.length; c++) inkCount += out[c];
    return { ink: out, w: w, h: h, method: method, radius: r, inkRatio: inkCount / out.length };
  }

  function binarizeCanvas(src, opts) {
    var gd = grayData(src), w = gd.w, h = gd.h;
    var res = binarizeMask(gd.g, w, h, opts);
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var ctx = c.getContext('2d', { willReadFrequently: true });
    var d = ctx.createImageData(w, h), data = d.data;
    for (var p = 0, q = 0; p < res.ink.length; p++, q += 4) {
      var val = res.ink[p] ? 0 : 255;   // 墨迹画黑、纸面画白
      data[q] = val; data[q + 1] = val; data[q + 2] = val; data[q + 3] = 255;
    }
    ctx.putImageData(d, 0, 0);
    res.canvas = c;
    return res;
  }

  // 滑窗最大值（分离式）：先按行再按列，O(w·h·k) 而非全核的 O(w·h·k²)
  function localMaxFilter(g, w, h, kernel) {
    var r = Math.max(0, (kernel | 0) >> 1);
    var tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
    var x, y, i, m, v;
    for (y = 0; y < h; y++) {
      var row = y * w;
      for (x = 0; x < w; x++) {
        var x0 = x - r < 0 ? 0 : x - r;
        var x1 = x + r >= w ? w - 1 : x + r;
        m = 0;
        for (i = x0; i <= x1; i++) { v = g[row + i]; if (v > m) m = v; }
        tmp[row + x] = m;
      }
    }
    for (x = 0; x < w; x++) {
      for (y = 0; y < h; y++) {
        var y0 = y - r < 0 ? 0 : y - r;
        var y1 = y + r >= h ? h - 1 : y + r;
        m = 0;
        for (i = y0; i <= y1; i++) { v = tmp[i * w + x]; if (v > m) m = v; }
        out[y * w + x] = m;
      }
    }
    return out;
  }

  // 去阴影：局部最大背景 L + 全局背景 G（Otsu 亮侧均值）归一化，out = I × G / L。
  // 移植自 Doc-Image-Tool 的 DocShadowRemoval：阴影区 L 偏暗被抬亮，纸面与墨迹对比保持。
  function removeShadow(src, opts) {
    var gd = grayData(src), w = gd.w, h = gd.h, g = gd.g;
    var L = localMaxFilter(g, w, h, opts.shadowKernel || CONFIG.shadowKernel);
    var th = otsuThreshold(L);
    var sum = 0, cnt = 0;
    for (var i = 0; i < L.length; i++) if (L[i] > th) { sum += L[i]; cnt++; }
    var G = cnt ? sum / cnt : 200;
    var out = new Uint8Array(w * h);
    for (var p = 0; p < out.length; p++) {
      var l = L[p] || 1;
      var v2 = g[p] * G / l;
      out[p] = v2 > 255 ? 255 : v2 | 0;
    }
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var ctx = c.getContext('2d', { willReadFrequently: true });
    var d = ctx.createImageData(w, h);
    for (var q = 0; q < out.length; q++) {
      var vq = out[q];
      d.data[q * 4] = vq; d.data[q * 4 + 1] = vq; d.data[q * 4 + 2] = vq; d.data[q * 4 + 3] = 255;
    }
    ctx.putImageData(d, 0, 0);
    return c;
  }


  // Sobel 梯度幅值（纯数组，便于单独测试）
  function sobelMagnitude(g, w, h) {
    var mag = new Float32Array(w * h);
    for (var y = 1; y < h - 1; y++) {
      for (var x = 1; x < w - 1; x++) {
        var p = y * w + x;
        var gx = -g[p - w - 1] - 2 * g[p - 1] - g[p + w - 1]
               + g[p - w + 1] + 2 * g[p + 1] + g[p + w + 1];
        var gy = -g[p - w - 1] - 2 * g[p - w] - g[p - w + 1]
               + g[p + w - 1] + 2 * g[p + w] + g[p + w + 1];
        mag[p] = Math.sqrt(gx * gx + gy * gy) / 4;
      }
    }
    return mag;
  }

  // 取梯度最强的若干点作为 Hough 输入，按幅值降序，同时限制点数保证速度
  function sobelEdgePoints(g, w, h, maxPoints) {
    maxPoints = maxPoints || CONFIG.edgeMaxPoints;
    var mag = sobelMagnitude(g, w, h);
    var candidates = [];
    for (var p = 0; p < mag.length; p++) {
      if (mag[p] >= CONFIG.edgeMinMag) candidates.push(p);
    }
    if (candidates.length > maxPoints) {
      candidates.sort(function (a, b) { return mag[b] - mag[a]; });
      candidates.length = maxPoints;
    }
    return candidates.map(function (p) { return [p % w, (p / w) | 0]; });
  }

  // Hough 直线投票。直线方程 rho = x*cos(theta) + y*sin(theta)，theta ∈ [0,π)
  // 返回 { v: [近垂直线...], h: [近水平线...] }，各线按票数降序。
  function houghLines(pts, w, h) {
    var diag = Math.ceil(Math.sqrt(w * w + h * h));
    var step = CONFIG.houghAngleStep * Math.PI / 180;
    var angles = Math.ceil(Math.PI / step);
    var rhoBin = 2 * diag + 1;
    var acc = new Int32Array(angles * rhoBin);
    var cosT = new Float64Array(angles), sinT = new Float64Array(angles);
    for (var a = 0; a < angles; a++) { cosT[a] = Math.cos(a * step); sinT[a] = Math.sin(a * step); }

    for (var i = 0; i < pts.length; i++) {
      var x = pts[i][0], y = pts[i][1];
      for (var ai = 0; ai < angles; ai++) {
        var rho = x * cosT[ai] + y * sinT[ai];
        var ri = Math.round(rho) + diag;
        if (ri >= 0 && ri < rhoBin) acc[ai * rhoBin + ri]++;
      }
    }

    var peaks = [], minVotes = Math.max(12, Math.min(w, h) * 0.10);
    for (var aj = 0; aj < angles; aj++) {
      for (var rj = 2; rj < rhoBin - 2; rj++) {
        var idx = aj * rhoBin + rj, s = acc[idx];
        if (s < minVotes) continue;
        var isMax = true;
        for (var da = -2; da <= 2 && isMax; da++) {
          var aa = aj + da; if (aa < 0 || aa >= angles) continue;
          for (var dr = -2; dr <= 2; dr++) {
            if (da === 0 && dr === 0) continue;
            var other = acc[aa * rhoBin + rj + dr];
            if (other > s || (other === s && (da < 0 || (da === 0 && dr < 0)))) { isMax = false; break; }
          }
        }
        if (isMax) peaks.push({ theta: aj * step, rho: rj - diag, score: s });
      }
    }
    peaks.sort(function (p, q) { return q.score - p.score; });

    var tol = CONFIG.lineAngleTol * Math.PI / 180;
    var vs = [], hs = [];
    for (var k = 0; k < peaks.length; k++) {
      var pk = peaks[k];
      var dv = Math.min(pk.theta, Math.PI - pk.theta);   // 到水平法线(0/π)的距离
      var dh = Math.abs(pk.theta - Math.PI / 2);         // 到垂直法线(π/2)的距离
      if (dv <= tol && dh > tol) {
        // 近垂直边：法线接近水平；统一到 θ≈0（θ>90° 时回绕 180°，ρ 同步变号）
        var t = pk.theta, r = pk.rho;
        while (t > Math.PI / 2) { t -= Math.PI; r = -r; }
        vs.push({ theta: t, rho: r, score: pk.score });
      } else if (dh <= tol && dv > tol) {
        hs.push({ theta: pk.theta, rho: pk.rho, score: pk.score });
      }
      if (vs.length >= 2 && hs.length >= 2) break;
    }
    if (vs.length < 2 || hs.length < 2) return null;
    // 同类两条线必须分得开，避免把同一条边投票成两条
    if (Math.abs(vs[0].rho - vs[1].rho) < w * 0.2) return null;
    if (Math.abs(hs[0].rho - hs[1].rho) < h * 0.2) return null;
    return { v: vs.slice(0, 2), h: hs.slice(0, 2) };
  }

  function lineIntersection(a, b) {
    var c1 = Math.cos(a.theta), s1 = Math.sin(a.theta);
    var c2 = Math.cos(b.theta), s2 = Math.sin(b.theta);
    var det = c1 * s2 - c2 * s1;
    if (Math.abs(det) < 1e-6) return null;
    return [(a.rho * s2 - b.rho * s1) / det, (c1 * b.rho - c2 * a.rho) / det];
  }

  // 把四点排序为 [左上, 右上, 右下, 左下]（屏幕坐标 y 向下，顺时针）
  function orderCorners(pts) {
    var cx = 0, cy = 0;
    for (var i = 0; i < pts.length; i++) { cx += pts[i][0]; cy += pts[i][1]; }
    cx /= pts.length; cy /= pts.length;
    var sorted = pts.slice().sort(function (a, b) {
      return Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx);
    });
    var ti = 0, best = Infinity;
    for (var k = 0; k < sorted.length; k++) {
      var s = sorted[k][0] + sorted[k][1];
      if (s < best) { best = s; ti = k; }
    }
    return sorted.slice(ti).concat(sorted.slice(0, ti));
  }

  function quadArea(q) {
    var a = 0;
    for (var i = 0; i < q.length; i++) {
      var p = q[i], n = q[(i + 1) % q.length];
      a += p[0] * n[1] - n[0] * p[1];
    }
    return Math.abs(a) / 2;
  }

  function validateQuad(q, w, h) {
    if (!q || q.length !== 4 || q.some(function (p) { return !p || !isFinite(p[0]) || !isFinite(p[1]); })) return false;
    var area = quadArea(q);
    if (area < w * h * CONFIG.minQuadAreaRatio || area > w * h * 0.98) return false;
    function cross(a, b, c) { return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); }
    var signs = [];
    for (var j = 0; j < 4; j++) signs.push(cross(q[j], q[(j + 1) % 4], q[(j + 2) % 4]) >= 0 ? 1 : -1);
    if (signs.some(function (s) { return s !== signs[0]; })) return false;
    var emin = Infinity, emax = 0;
    for (var e = 0; e < 4; e++) {
      var a = q[e], b = q[(e + 1) % 4];
      var d = Math.sqrt((a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1]));
      if (d < emin) emin = d;
      if (d > emax) emax = d;
    }
    return emin > 8 && emax / emin < 6;
  }

  // 方法 A：Sobel 边缘 + Hough 直线，四条边交点即四角。只依赖局部梯度，不依赖亮度差。
  function detectQuadByHough(src) {
    var gd = grayData(src), w = gd.w, h = gd.h;
    var pts = sobelEdgePoints(gd.g, w, h);
    var lines = houghLines(pts, w, h);
    if (!lines) return null;
    var q = [
      lineIntersection(lines.v[0], lines.h[0]),
      lineIntersection(lines.v[1], lines.h[0]),
      lineIntersection(lines.v[1], lines.h[1]),
      lineIntersection(lines.v[0], lines.h[1])
    ];
    if (!validateQuad(q, w, h)) return null;
    return { quad: orderCorners(q), method: 'hough' };
  }

  // 方法 B：边缘图连通域 → 凸包 → Douglas-Peucker 四边形近似。
  // 对边缘不连续、Hough 拿不到完整直线的情况更稳。
  function convexHull(points) {
    var pts = points.slice().sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    function cross(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }
    var lower = [], upper = [], i;
    for (i = 0; i < pts.length; i++) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], pts[i]) <= 0) lower.pop();
      lower.push(pts[i]);
    }
    for (i = pts.length - 1; i >= 0; i--) {
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], pts[i]) <= 0) upper.pop();
      upper.push(pts[i]);
    }
    lower.pop(); upper.pop();
    return lower.concat(upper);
  }

  function crossIdx(ax, ay, bx, by, cx, cy) {
    return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  }

  // 热路径凸包：输入是"按 x 主序排列的像素键"（键 = x*(h+1)+y，数值升序即坐标升序），
  // 全程整型数组，避开 convexHull 的对象排序。
  // 键数过多时等间隔抽稀：凸包误差只有步长级（几十像素的抽稀对应几像素误差），
  // 远小于四边形近似容差，却能把排序与扫描的规模钉在常数级。
  function convexHullKeys(ks, stride) {
    var m = ks.length;
    if (m < 3) return [];
    var step = m > 8000 ? Math.ceil(m / 8000) : 1;
    var n = step === 1 ? m : Math.ceil(m / step);
    var xs = new Int32Array(n), ys = new Int32Array(n);
    for (var i = 0; i < n; i++) {
      var k = ks[i * step];
      xs[i] = (k / stride) | 0; ys[i] = k % stride;
    }
    var st = new Int32Array(2 * n), top = 0, t;
    for (i = 0; i < n; i++) {
      while (top >= 2 && crossIdx(xs[st[top - 2]], ys[st[top - 2]], xs[st[top - 1]], ys[st[top - 1]], xs[i], ys[i]) <= 0) top--;
      st[top++] = i;
    }
    for (i = n - 2, t = top + 1; i >= 0; i--) {
      while (top >= t && crossIdx(xs[st[top - 2]], ys[st[top - 2]], xs[st[top - 1]], ys[st[top - 1]], xs[i], ys[i]) <= 0) top--;
      st[top++] = i;
    }
    var hull = [];
    for (i = 0; i < top - 1; i++) hull.push([xs[st[i]], ys[st[i]]]);
    return hull;
  }

  // 闭合多边形近似 = Douglas–Peucker 的"最大偏差优先"迭代版。
  // 先用近似直径把环切成两弧，每次挑偏差最大的弧插入一个顶点，直到 4 顶点或全部进容差。
  // 原实现每轮剔除都全表扫描 + splice，凸包上千点时是 O(n²)；这里每弧只扫一次、最多 4 轮。
  function approxQuadDP(hull, epsilon) {
    var n = hull.length;
    if (n < 4) return null;
    var i, ax = 0, bx = 0, d, dx, dy;
    function d2(i0, i1) {
      dx = hull[i0][0] - hull[i1][0]; dy = hull[i0][1] - hull[i1][1];
      return dx * dx + dy * dy;
    }
    for (i = 1; i < n; i++) if (d2(0, i) > d2(0, ax)) ax = i;
    for (i = 1; i < n; i++) if (d2(ax, i) > d2(ax, bx)) bx = i;
    if (ax === bx) return null;

    function worst(i0, i1) {
      var x0 = hull[i0][0], y0 = hull[i0][1];
      dx = hull[i1][0] - x0; dy = hull[i1][1] - y0;
      var len2 = dx * dx + dy * dy, best = -1, bestD = 0;
      for (var k = (i0 + 1) % n; k !== i1; k = (k + 1) % n) {
        var px = hull[k][0] - x0, py = hull[k][1] - y0;
        if (len2) { var cr = px * dy - py * dx; d = cr * cr / len2; }
        else d = px * px + py * py;
        if (d > bestD) { bestD = d; best = k; }
      }
      return { j: best, d: bestD };
    }

    var eps2 = epsilon * epsilon;
    var segs = [{ i0: ax, i1: bx }, { i0: bx, i1: ax }];
    for (i = 0; i < 2; i++) { var r = worst(segs[i].i0, segs[i].i1); segs[i].j = r.j; segs[i].d = r.d; }
    var count = 2;
    while (count < 4) {
      var pick = -1, pickD = eps2;
      for (i = 0; i < segs.length; i++) if (segs[i].j >= 0 && segs[i].d > pickD) { pickD = segs[i].d; pick = i; }
      if (pick < 0) break;
      var seg = segs[pick], mid = seg.j;
      var a1 = worst(seg.i0, mid), a2 = worst(mid, seg.i1);
      segs[pick] = { i0: seg.i0, i1: mid, j: a1.j, d: a1.d };
      segs.push({ i0: mid, i1: seg.i1, j: a2.j, d: a2.d });
      count++;
    }
    if (count < 4) return null;
    for (i = 0; i < segs.length; i++) if (segs[i].d > eps2) return null;

    // 拆分后的 segs 是乱序的，按环上的前进方向串起来，输出顺序与凸包一致
    var quad = [], cur = segs[0], j;
    for (i = 0; i < 4; i++) {
      if (!cur) return null;
      quad.push([hull[cur.i0][0], hull[cur.i0][1]]);
      var next = null;
      for (j = 0; j < segs.length; j++) if (segs[j] !== cur && segs[j].i0 === cur.i1) { next = segs[j]; break; }
      cur = next;
    }
    return quad.length === 4 ? quad : null;
  }

  function approxQuad(hull, epsilon) {
    return approxQuadDP(hull, epsilon);
  }

  // 连通域扫描：队列与边界点收集都用扁平整型数组，不再逐像素 new [x,y]。
  // 只把边界像素送进凸包（内部像素不可能成为凸包顶点），候选按外接框面积降序。
  function contourComponents(dil, w, h) {
    var seen = new Uint8Array(dil.length);
    var queue = new Int32Array(dil.length);
    var stride = h + 1;
    var minSize = Math.max(40, w * h * 0.004);
    var comps = [];
    for (var s = 0; s < dil.length; s++) {
      if (!dil[s] || seen[s]) continue;
      var qh = 0, qt = 0, n = 0;
      queue[qt++] = s; seen[s] = 1;
      var keys = [];
      var minX = w, minY = h, maxX = -1, maxY = -1;
      while (qh < qt) {
        var cur = queue[qh++]; n++;
        var cx = cur % w, cy = (cur / w) | 0;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        var border = 0;
        for (var oy = -1; oy <= 1; oy++) {
          var ny = cy + oy;
          if (ny < 0 || ny >= h) { border = 1; continue; }
          var base = ny * w;
          for (var ox = -1; ox <= 1; ox++) {
            var nx = cx + ox;
            if (nx < 0 || nx >= w) { border = 1; continue; }
            var np = base + nx;
            if (!dil[np]) border = 1;
            else if (!seen[np]) { seen[np] = 1; queue[qt++] = np; }
          }
        }
        if (border) keys.push(cx * stride + cy);
      }
      if (n < minSize || keys.length < 4) continue;
      // 转成 Int32Array 走原生数值排序：几万个边界点时比较器排序要占掉检测的大部分时间
      var ka = Int32Array.from(keys);
      ka.sort();
      comps.push({ keys: ka, n: n, area: (maxX - minX + 1) * (maxY - minY + 1) });
    }
    comps.sort(function (a, b) { return b.area - a.area; });
    return comps;
  }

  function detectQuadByContours(src) {
    var gd = grayData(src), w = gd.w, h = gd.h;
    var blur = gaussianBlur(gd.g, w, h, 1);
    var mag = sobelMagnitude(blur, w, h);
    // 用直方图取 82% 分位数作为高阈值，不依赖固定灰度
    var mh = new Uint32Array(1024);
    for (var i = 0; i < mag.length; i++) mh[Math.min(1023, mag[i] | 0)]++;
    var target = mag.length * 0.18, acc = 0, high = 30;
    for (var b = 0; b < 1024; b++) { acc += mh[b]; if (acc >= target) { high = Math.max(20, b); break; } }
    var low = high * 0.4;

    var strong = new Uint8Array(mag.length), weak = new Uint8Array(mag.length), edge = new Uint8Array(mag.length);
    for (var p = 0; p < mag.length; p++) {
      if (mag[p] >= high) { strong[p] = 1; edge[p] = 1; }
      else if (mag[p] >= low) weak[p] = 1;
    }
    for (var y = 1; y < h - 1; y++) {
      var row = y * w;
      for (var x = 1; x < w - 1; x++) {
        var q = row + x;
        if (!weak[q] || edge[q]) continue;
        // 8 邻域是否连到强边缘：展开成定长访问，省掉双层循环里的乘法
        if (strong[q - w - 1] || strong[q - w] || strong[q - w + 1] ||
            strong[q - 1] || strong[q + 1] ||
            strong[q + w - 1] || strong[q + w] || strong[q + w + 1]) edge[q] = 1;
      }
    }
    // 3x3 膨胀，把断开的边缘连起来
    var dil = new Uint8Array(edge.length);
    for (var y2 = 1; y2 < h - 1; y2++) {
      var row2 = y2 * w;
      for (var x2 = 1; x2 < w - 1; x2++) {
        var c0 = row2 + x2;
        dil[c0] = edge[c0 - w - 1] | edge[c0 - w] | edge[c0 - w + 1] |
                  edge[c0 - 1] | edge[c0] | edge[c0 + 1] |
                  edge[c0 + w - 1] | edge[c0 + w] | edge[c0 + w + 1];
      }
    }

    var comps = contourComponents(dil, w, h);
    for (var ci = 0; ci < Math.min(comps.length, 8); ci++) {
      var hull = convexHullKeys(comps[ci].keys, h + 1);
      if (hull.length < 4) continue;
      // 容差跟着轮廓自身周长走：纸张边缘有透视弯曲和拍照噪声，
      // 按短边取值（≈10px）会把真·纸张外框卡在弦高残差上过不了检查。
      var eps = approxEps(hull);
      var quad = approxQuadDP(hull, eps);
      if (!quad) continue;
      var ordered = orderCorners(quad);
      if (validateQuad(ordered, w, h)) return { quad: ordered, method: 'contour' };
    }
    return null;
  }

  // 四边形近似容差 = 凸包周长 × 比例（OpenCV 文档扫描通行写法 0.02 × arcLength）
  function approxEps(hull) {
    var per = 0;
    for (var i = 0; i < hull.length; i++) {
      var a = hull[i], b = hull[(i + 1) % hull.length];
      var dx = b[0] - a[0], dy = b[1] - a[1];
      per += Math.sqrt(dx * dx + dy * dy);
    }
    return Math.max(2, per * CONFIG.approxEpsRatio);
  }

  /* ---------------- 透视变形修正 ---------------- */

  // Otsu 自动阈值：把纸张（亮）从背景中分出来（最后回退方案）
  function otsuThreshold(g) {
    var hist = new Uint32Array(256), total = g.length;
    for (var i = 0; i < total; i++) hist[g[i]]++;
    var sum = 0;
    for (var v = 0; v < 256; v++) sum += v * hist[v];
    var sumB = 0, wB = 0, best = 0, th = 127;
    for (var t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue;
      var wF = total - wB; if (!wF) break;
      sumB += t * hist[t];
      var mB = sumB / wB, mF = (sum - sumB) / wF;
      var between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; th = t; }
    }
    return th;
  }

  // 3x3 闭运算：膨胀再腐蚀，填补纸面上的文字/涂黑孔洞
  function close3(mask, w, h) {
    var dil = new Uint8Array(mask.length), ero = new Uint8Array(mask.length);
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var p = y * w + x;
        if (mask[p]) { dil[p] = 1; continue; }
        var any = 0;
        for (var dy = -1; dy <= 1 && !any; dy++) {
          var yy = y + dy; if (yy < 0 || yy >= h) continue;
          for (var dx = -1; dx <= 1; dx++) {
            var xx = x + dx; if (xx < 0 || xx >= w) continue;
            if (mask[yy * w + xx]) { any = 1; break; }
          }
        }
        dil[p] = any;
      }
    }
    for (var y2 = 0; y2 < h; y2++) {
      for (var x2 = 0; x2 < w; x2++) {
        var q = y2 * w + x2, all = 1;
        for (var ey = -1; ey <= 1 && all; ey++) {
          var yy2 = y2 + ey; if (yy2 < 0 || yy2 >= h) continue;
          for (var ex = -1; ex <= 1; ex++) {
            var xx2 = x2 + ex; if (xx2 < 0 || xx2 >= w) continue;
            if (!dil[yy2 * w + xx2]) { all = 0; break; }
          }
        }
        ero[q] = all;
      }
    }
    return ero;
  }

  // 找最大连通域（8 邻域），返回面积与外接框
  function largestComponent(mask, w, h) {
    var label = new Int32Array(mask.length);
    var stack = new Int32Array(mask.length);
    var comps = [], cid = 0;
    for (var i = 0; i < mask.length; i++) {
      if (!mask[i] || label[i]) continue;
      cid++;
      var sp = 0, n = 0;
      stack[sp++] = i; label[i] = cid;
      var minX = w, minY = h, maxX = 0, maxY = 0;
      while (sp) {
        var p = stack[--sp]; n++;
        var x = p % w, y = (p / w) | 0;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        for (var dy = -1; dy <= 1; dy++) {
          var yy = y + dy; if (yy < 0 || yy >= h) continue;
          for (var dx = -1; dx <= 1; dx++) {
            var xx = x + dx; if (xx < 0 || xx >= w) continue;
            var q = yy * w + xx;
            if (mask[q] && !label[q]) { label[q] = cid; stack[sp++] = q; }
          }
        }
      }
      comps.push({ id: cid, n: n, minX: minX, minY: minY, maxX: maxX, maxY: maxY });
    }
    var best = null;
    for (var k = 0; k < comps.length; k++) {
      if (!best || comps[k].n > best.n) best = comps[k];
    }
    if (best) best.label = label;
    return best;
  }

  // 方法 C：Otsu 亮度阈值 + 最大连通域 + 四角极值（依赖亮度差，最后回退）
  function detectQuadByOtsu(src) {
    var small = scaleCanvas(src, CONFIG.detectSide);
    var gd = grayData(small), w = gd.w, h = gd.h, g = gd.g;
    var th = otsuThreshold(g);
    var mask = new Uint8Array(w * h);
    for (var i = 0; i < g.length; i++) mask[i] = g[i] > th ? 1 : 0;
    mask = close3(mask, w, h);
    var comp = largestComponent(mask, w, h);
    if (!comp) return null;

    var bw = comp.maxX - comp.minX + 1, bh = comp.maxY - comp.minY + 1;
    var ratio = comp.n / (w * h);
    if (ratio < 0.18 || ratio > 0.97) return null;
    if (bw < w * 0.45 || bh < h * 0.45) return null;

    // 四点极值：tl=min(x+y), tr=max(x-y), br=max(x+y), bl=min(x-y)
    var pts = [null, null, null, null];
    var vals = [Infinity, -Infinity, -Infinity, Infinity];
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var p = y * w + x;
        if (comp.label[p] !== comp.id) continue;
        var s1 = x + y, s2 = x - y;
        if (s1 < vals[0]) { vals[0] = s1; pts[0] = [x, y]; }
        if (s2 > vals[1]) { vals[1] = s2; pts[1] = [x, y]; }
        if (s1 > vals[2]) { vals[2] = s1; pts[2] = [x, y]; }
        if (s2 < vals[3]) { vals[3] = s2; pts[3] = [x, y]; }
      }
    }
    if (pts.some(function (p) { return !p; })) return null;
    if (!validateQuad(orderCorners(pts), w, h)) return null;
    return { quad: orderCorners(pts), scale: src.width / small.width, method: 'otsu' };
  }

  /**
   * 两阶段纸张四角检测：
   *  1) 低分辨率（700px）粗检测：轮廓近似 → Hough 直线 → Otsu 回退，快速定位纸张；
   *  2) 把粗四角映射回源图，沿外接框外扩 ROI，在高分辨率（1600px）上重检测，
   *     用更清晰的边缘细化四角。偏差过大则弃用精检测结果，保留粗检测。
   * 返回 { quad: 源图坐标四角, scale: 1, method, coarse } 或 null。
   */
  function detectPaperQuad(src) {
    var low = scaleCanvas(src, CONFIG.detectSide);
    // 只用不依赖亮度差的方法（轮廓 + Hough）。
    // 移除 Otsu 回退：当纸张铺满全屏时，Otsu 会误判背景为纸张，
    // 生成一个"几乎等于整图"的四边形，反而把文字行切丢。
    var coarse = detectQuadByContours(low) || detectQuadByHough(low);
    if (!coarse) return null;

    var s = src.width / low.width;
    var coarseFull = coarse.quad.map(function (p) { return [p[0] * s, p[1] * s]; });

    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (var i = 0; i < 4; i++) {
      minX = Math.min(minX, coarseFull[i][0]); maxX = Math.max(maxX, coarseFull[i][0]);
      minY = Math.min(minY, coarseFull[i][1]); maxY = Math.max(maxY, coarseFull[i][1]);
    }
    var bw = maxX - minX, bh = maxY - minY;
    var margin = Math.max(bw, bh) * CONFIG.refineMargin;
    var x0 = clamp(Math.floor(minX - margin), 0, src.width - 2);
    var y0 = clamp(Math.floor(minY - margin), 0, src.height - 2);
    var x1 = clamp(Math.ceil(maxX + margin), x0 + 2, src.width);
    var y1 = clamp(Math.ceil(maxY + margin), y0 + 2, src.height);
    var rw = x1 - x0, rh = y1 - y0;

    if (rw > 60 && rh > 60) {
      var roi = cropCanvas(src, x0, y0, rw, rh);
      var roiScaled = scaleCanvas(roi, CONFIG.refineSide);
      var fine = detectQuadByContours(roiScaled) || detectQuadByHough(roiScaled);
      if (fine) {
        var fs = roi.width / roiScaled.width;
        var fineFull = fine.quad.map(function (p) { return [x0 + p[0] * fs, y0 + p[1] * fs]; });
        var maxDev = 0;
        for (var k = 0; k < 4; k++) {
          var dx = fineFull[k][0] - coarseFull[k][0], dy = fineFull[k][1] - coarseFull[k][1];
          maxDev = Math.max(maxDev, Math.sqrt(dx * dx + dy * dy));
        }
        if (maxDev <= Math.max(bw, bh) * CONFIG.refineMaxDev &&
            validateQuad(fineFull, src.width, src.height)) {
          return { quad: fineFull, scale: 1, method: fine.method + '+refine', coarse: coarseFull };
        }
      }
    }
    return { quad: coarseFull, scale: 1, method: coarse.method, coarse: coarseFull };
  }

  // 8x8 高斯消元
  function solve8(A, b) {
    var n = 8, M = [], r, c;
    for (r = 0; r < n; r++) M.push(A[r].concat([b[r]]));
    for (c = 0; c < n; c++) {
      var piv = c;
      for (r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
      if (Math.abs(M[piv][c]) < 1e-10) return null;
      if (piv !== c) { var tmp = M[c]; M[c] = M[piv]; M[piv] = tmp; }
      var d = M[c][c];
      for (var k = c; k <= n; k++) M[c][k] /= d;
      for (r = 0; r < n; r++) {
        if (r === c) continue;
        var f = M[r][c];
        if (!f) continue;
        for (var m = c; m <= n; m++) M[r][m] -= f * M[c][m];
      }
    }
    var out = [];
    for (r = 0; r < n; r++) out.push(M[r][n]);
    return out;
  }

  // 求 dst -> src 的单应矩阵（用于反向采样）
  function homography(dst, src) {
    var A = [], b = [];
    for (var i = 0; i < 4; i++) {
      var x = dst[i][0], y = dst[i][1], u = src[i][0], v = src[i][1];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    var h = solve8(A, b);
    return h ? [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1] : null;
  }

  function distPoint(a, b) {
    return Math.sqrt((a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1]));
  }

  // 输出尺寸：取两组对边均值；给定模板宽高比时按模板推算，避免大倾角下比例失真
  function outputSize(q, aspect) {
    var w = (distPoint(q[0], q[1]) + distPoint(q[3], q[2])) / 2;
    var h = (distPoint(q[0], q[3]) + distPoint(q[1], q[2])) / 2;
    if (aspect && aspect > 0) {
      if (w / h > aspect) h = w / aspect; else w = h * aspect;
    }
    var cap = CONFIG.sourceMaxSide / Math.max(w, h);
    if (cap < 1) { w *= cap; h *= cap; }
    return { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) };
  }

  function perf() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  /**
   * 分块让出主线程。用 MessageChannel 而非 setTimeout：页面切到后台后
   * Chrome 会把定时器节流到秒乃至分钟级，连拍队列会整条停住。
   */
  var yieldTurn = (function () {
    if (typeof MessageChannel !== 'function') return function (fn) { setTimeout(fn, 0); };
    var ch = new MessageChannel(), q = [];
    ch.port1.onmessage = function () { var f = q.shift(); if (f) f(); };
    return function (fn) { q.push(fn); ch.port2.postMessage(0); };
  })();

  /**
   * 透视拉正：quad 为源图四角，输出轴对齐矩形。
   * 目标坐标用像素中心（±0.5）+ 双线性反向采样，避免 0.5px 偏移。
   * 每 ~12ms 让出一次主线程，返回 Promise<canvas>。
   */
  function warpPerspective(src, quad, outW, outH) {
    var dst = [[0.5, 0.5], [outW - 0.5, 0.5], [outW - 0.5, outH - 0.5], [0.5, outH - 0.5]];
    var H = homography(dst, quad);
    if (!H) return Promise.resolve(src);
    var sctx = src.getContext('2d', { willReadFrequently: true });
    var sd = sctx.getImageData(0, 0, src.width, src.height).data;
    var out = document.createElement('canvas');
    out.width = outW; out.height = outH;
    var octx = out.getContext('2d');
    var od = octx.createImageData(outW, outH);
    var odv = od.data, sw = src.width, limX = sw - 1, limY = src.height - 1;
    var H0 = H[0], H3 = H[3], H6 = H[6];

    return new Promise(function (resolve) {
      var y = 0;
      // 增量步进：每列的 px、分子、分母差都是常数，逐像素只需加法。
      // 原先每像素 6 次乘法 + 2 次除法 + 2 次 Math.floor，这块是纯几何开销，能省则省。
      // 浮点累积误差在图像坐标量级远小于取整粒度，采样结果与原式一致。
      function rows() {
        var t0 = perf();
        for (; y < outH; y++) {
          var py = y + 0.5;
          var c0 = H[1] * py + H[2], c1 = H[4] * py + H[5], c3 = H[6] * py + H[8];
          var rowBase = y * outW;
          var den = H6 * 0.5 + c3, ux = H0 * 0.5 + c0, uy = H3 * 0.5 + c1;
          for (var x = 0; x < outW; x++) {
            var inv = 1 / den;
            var sx = ux * inv;
            var sy = uy * inv;
            var fx = sx | 0, fy = sy | 0;
            if (sx < 0) fx = -1;
            if (sy < 0) fy = -1;
            var p = (rowBase + x) * 4;
            if (fx < 0 || fy < 0 || fx > limX || fy > limY) {
              var cx = fx < 0 ? 0 : (fx > limX ? limX : fx);
              var cy = fy < 0 ? 0 : (fy > limY ? limY : fy);
              var e = (cy * sw + cx) * 4;
              odv[p] = sd[e]; odv[p + 1] = sd[e + 1]; odv[p + 2] = sd[e + 2]; odv[p + 3] = 255;
            } else {
              var tx = sx - fx, ty = sy - fy;
              var bx = fx < limX ? fx + 1 : fx, by = fy < limY ? fy + 1 : fy;
              var i0 = (fy * sw + fx) * 4, i1 = (fy * sw + bx) * 4, i2 = (by * sw + fx) * 4, i3 = (by * sw + bx) * 4;
              var w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
              odv[p] = sd[i0] * w00 + sd[i1] * w10 + sd[i2] * w01 + sd[i3] * w11;
              odv[p + 1] = sd[i0 + 1] * w00 + sd[i1 + 1] * w10 + sd[i2 + 1] * w01 + sd[i3 + 1] * w11;
              odv[p + 2] = sd[i0 + 2] * w00 + sd[i1 + 2] * w10 + sd[i2 + 2] * w01 + sd[i3 + 2] * w11;
              odv[p + 3] = 255;
            }
            den += H6; ux += H0; uy += H3;
          }
          if ((y & 31) === 31 && perf() - t0 > 12) break;
        }
        if (y < outH) yieldTurn(rows);
        else { octx.putImageData(od, 0, 0); resolve(out); }
      }
      rows();
    });
  }

  /** 修正透视：两阶段检测四角并拉正；失败返回 null。opts.aspect 可传模板宽高比 */
  function perspectiveCorrect(src, opts) {
    opts = opts || {};
    var found;
    if (opts.quad && opts.quad.length === 4) {
      found = { quad: opts.quad, scale: 1, method: 'manual', coarse: null };
    } else {
      found = detectPaperQuad(src);
    }
    if (!found) return null;
    var q = found.quad.map(function (p) { return [p[0] * found.scale, p[1] * found.scale]; });
    var size = outputSize(q, opts.aspect);
    if (size.width < 100 || size.height < 100) return null;
    return warpPerspective(src, q, size.width, size.height).then(function (image) {
      return { image: image, quad: q, method: found.method, coarse: found.coarse, size: size };
    });
  }

  /* ---------------- 去黑边 ---------------- */

  // 中心区域亮度中位数，作为“纸面亮度”基准，避免用固定阈值误判欠曝照片。
  // 用 256 级直方图取中位数，省掉一次几万元素的排序。
  function paperLevel(g, w, h) {
    var x0 = Math.round(w * 0.25), x1 = Math.max(x0 + 1, Math.round(w * 0.75));
    var y0 = Math.round(h * 0.25), y1 = Math.max(y0 + 1, Math.round(h * 0.75));
    var hist = new Uint32Array(256), n = 0;
    for (var y = y0; y < y1; y += 2) {
      var row = y * w;
      for (var x = x0; x < x1; x += 2) { hist[g[row + x]]++; n++; }
    }
    if (!n) return 200;
    var half = n >> 1, acc = 0;
    for (var v = 0; v < 256; v++) { acc += hist[v]; if (acc > half) return v; }
    return 255;
  }

  // 从某条边向内扫描，返回黑边厚度（连续两条亮带才算内容开始，抑制噪点）
  function edgeScan(n, darkFrac, need, cap) {
    for (var i = 0; i < n; i++) {
      if (darkFrac(i) < need && (i + 1 >= n || darkFrac(i + 1) < need)) return Math.min(i, cap);
    }
    return Math.min(n, cap);
  }

  // 探测内容包围盒（灰度图坐标系）；全黑/全白图返回 null 表示不裁
  function contentBox(gd, opts) {
    opts = opts || {};
    var g = gd.g, w = gd.w, h = gd.h;
    var paper = paperLevel(g, w, h);
    if (paper < 60) return null;
    var thr = clamp(Math.round(paper * (opts.darkRatio || CONFIG.trimDarkRatio)), 40, 150);
    var need = opts.darkNeed || CONFIG.trimDarkNeed;
    var maxFrac = opts.maxFrac || CONFIG.trimMaxFrac;
    var rowDark = function (y) {
      var d = 0; for (var x = 0; x < w; x++) if (g[y * w + x] < thr) d++; return d / w;
    };
    var colDark = function (x) {
      var d = 0; for (var y = 0; y < h; y++) if (g[y * w + x] < thr) d++; return d / h;
    };
    var top = edgeScan(h, rowDark, need, Math.floor(h * maxFrac));
    var bot = edgeScan(h, function (i) { return rowDark(h - 1 - i); }, need, Math.floor(h * maxFrac));
    var lft = edgeScan(w, colDark, need, Math.floor(w * maxFrac));
    var rgt = edgeScan(w, function (i) { return colDark(w - 1 - i); }, need, Math.floor(w * maxFrac));
    if (top + bot >= h || lft + rgt >= w) return null;
    return { x: lft, y: top, w: w - lft - rgt, h: h - top - bot, thr: thr, paper: paper };
  }

  // 裁掉四周黑边，留一点安全边距防止切到答题卡边框线
  function trimBlackBorder(src, opts) {
    opts = opts || {};
    var none = { image: src, box: null, trimmed: false };
    var probe = scaleCanvas(src, CONFIG.probeSide);
    var box = contentBox(grayData(probe), opts);
    if (!box) return none;
    var s = src.width / probe.width;
    var pad = Math.round((opts.margin || CONFIG.trimMargin) * Math.min(src.width, src.height));
    var x = clamp(Math.round(box.x * s) - pad, 0, src.width - 1);
    var y = clamp(Math.round(box.y * s) - pad, 0, src.height - 1);
    var cw = clamp(Math.round(box.w * s) + pad * 2, 1, src.width - x);
    var ch = clamp(Math.round(box.h * s) + pad * 2, 1, src.height - y);
    if (cw < src.width * 0.45 || ch < src.height * 0.45) return none;
    if (x === 0 && y === 0 && cw === src.width && ch === src.height) return none;
    return { image: cropCanvas(src, x, y, cw, ch), box: { x: x, y: y, w: cw, h: ch }, trimmed: true };
  }

  /* ---------------- 模板配准 ---------------- */

  // 印刷线框在实拍和模板背景上都存在，手写与涂黑只影响局部，
  // 所以配准基准取 Sobel 边缘而不是墨迹，避免已作答的模板背景把相关值带偏。
  function edgeMaskOf(cv) {
    var gd = grayData(cv), g = gd.g, w = gd.w, h = gd.h;
    var thr = paperLevel(g, w, h) * CONFIG.regEdgeRatio;
    var e = new Uint8Array(w * h);
    for (var y = 1; y < h - 1; y++) {
      for (var x = 1; x < w - 1; x++) {
        var i = y * w + x;
        var gx = -g[i - w - 1] - 2 * g[i - 1] - g[i + w - 1] + g[i - w + 1] + 2 * g[i + 1] + g[i + w + 1];
        var gy = -g[i - w - 1] - 2 * g[i - w] - g[i - w + 1] + g[i + w - 1] + 2 * g[i + w] + g[i + w + 1];
        if ((gx < 0 ? -gx : gx) + (gy < 0 ? -gy : gy) > thr) e[i] = 1;
      }
    }
    return { e: e, w: w, h: h };
  }

  function dilateMask(m, w, h) {
    var o = new Uint8Array(w * h);
    for (var y = 1; y < h - 1; y++) {
      for (var x = 1; x < w - 1; x++) {
        var v = 0;
        for (var oy = -1; oy <= 1 && !v; oy++) {
          for (var ox = -1; ox <= 1; ox++) { if (m[(y + oy) * w + x + ox]) { v = 1; break; } }
        }
        o[y * w + x] = v;
      }
    }
    return o;
  }

  // A 固定，膨胀后的模板边缘 Bd 平移 (dx, dy) 后与 A 的交并比
  function shiftedIoU(A, Bd, dx, dy) {
    var w = A.w, h = A.h, inter = 0, un = 0;
    for (var y = 0; y < h; y++) {
      var sy = y - dy, ra = y * w, rb = sy * w;
      for (var x = 0; x < w; x++) {
        var sx = x - dx;
        var a = A.e[ra + x];
        var b = (sx >= 0 && sx < w && sy >= 0 && sy < h) ? Bd[rb + sx] : 0;
        if (a || b) { un++; if (a && b) inter++; }
      }
    }
    return un ? inter / un : 0;
  }

  // 以中心为原点做 平移→旋转→缩放，画进 W×H 的目标框
  function drawPose(src, W, H, o) {
    var c = document.createElement('canvas');
    c.width = W; c.height = H;
    var ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    ctx.save();
    ctx.translate(W / 2 + (o.dx || 0) * W, H / 2 + (o.dy || 0) * H);
    if (o.deg) ctx.rotate(o.deg * Math.PI / 180);
    var s = o.s || 1;
    ctx.drawImage(src, -W * s / 2, -H * s / 2, W * s, H * s);
    ctx.restore();
    return c;
  }

  /**
   * 求"模板背景 → 实拍图"的相似变换，使实拍内容落回模板坐标系。
   * 返回 { dx, dy, deg, s, score }，dx/dy 为占宽/高的归一化量。
   * capCv / tplCv 需为同一画幅比例（透视拉正时已按模板 aspect 归一）。
   */
  function registerToTemplate(capCv, tplCv, opts) {
    opts = opts || {};
    var W = opts.side || CONFIG.regSide;
    var H = Math.round(W * tplCv.height / tplCv.width);
    var A = edgeMaskOf(drawPose(capCv, W, H, {}));
    var lim = (opts.maxShift || CONFIG.regMaxShift) * W;

    // A 与 Bd 必须同分辨率；Bd 已膨胀，容忍 1px 级线宽差
    function searchTrans(Am, Bd, x0, y0, span, step) {
      var best = { dx: x0, dy: y0, v: shiftedIoU(Am, Bd, x0, y0) };
      for (var dy = y0 - span; dy <= y0 + span; dy += step) {
        for (var dx = x0 - span; dx <= x0 + span; dx += step) {
          var v = shiftedIoU(Am, Bd, Math.round(dx), Math.round(dy));
          if (v > best.v) best = { dx: Math.round(dx), dy: Math.round(dy), v: v };
        }
      }
      return best;
    }
    function poseAt(o, w, h) { return edgeMaskOf(drawPose(tplCv, w, h, o)); }

    // 半分辨率粗搜平移，再原分辨率细搜，避免每个候选都重画画布
    var W2 = W >> 1, H2 = H >> 1;
    var A2 = edgeMaskOf(drawPose(capCv, W2, H2, {}));
    var coarse = searchTrans(A2, dilateMask(poseAt({}, W2, H2).e, W2, H2), 0, 0, lim / 2, 3);
    var t = searchTrans(A, dilateMask(poseAt({}, W, H).e, W, H), coarse.dx * 2, coarse.dy * 2, 6, 1);

    var base = { dx: t.dx / W, dy: t.dy / H };
    // 空白卡对已作答模板的分数天花板本来就不高，不能用绝对分数当开关；
    // 始终试探旋转/缩放，只在明显优于纯平移（留出增益余量）时才采纳。
    var gain = opts.refineGain || CONFIG.regRefineGain;
    // 候选在半分辨率互比（便宜 4 倍），胜出者回全分辨率确认，避免 16 次全幅重画
    var cand = [];
    for (var deg = -2; deg <= 2.001; deg += 0.5) cand.push({ deg: deg, s: 1 });
    for (var sc = -0.04; sc <= 0.041; sc += 0.01) cand.push({ deg: 0, s: +(1 + sc).toFixed(3) });
    var pick = null, pickV = -1;
    for (var ci = 0; ci < cand.length; ci++) {
      var B2 = poseAt({ deg: cand[ci].deg, s: cand[ci].s, dx: base.dx, dy: base.dy }, W2, H2);
      var r2 = searchTrans(A2, dilateMask(B2.e, W2, H2), 0, 0, 4, 2);
      if (r2.v > pickV) { pickV = r2.v; pick = cand[ci]; }
    }
    var pose = { dx: base.dx, dy: base.dy, deg: 0, s: 1, score: t.v };
    var keep = pick && (pick.deg || pick.s !== 1) ? pick : null;
    if (keep) {
      var Bf = poseAt({ deg: keep.deg, s: keep.s, dx: base.dx, dy: base.dy }, W, H);
      var rf = searchTrans(A, dilateMask(Bf.e, W, H), 0, 0, 6, 1);
      if (rf.v > pose.score + gain) {
        pose = { dx: (t.dx + rf.dx) / W, dy: (t.dy + rf.dy) / H, deg: keep.deg, s: keep.s, score: rf.v };
      }
    }
    return pose;
  }

  /** 按配准结果把实拍图重画进模板背景坐标系（registerToTemplate 的逆变换） */
  function applyRegistration(capCv, reg, outW, outH) {
    return drawPose(capCv, outW, outH, {
      dx: -reg.dx, dy: -reg.dy, deg: -reg.deg, s: reg.s ? 1 / reg.s : 1
    });
  }

  /* ---------------- 统一入口 ---------------- */

  function prepare(dataUrl, opts) {
    opts = opts || {};
    return canvasFromDataUrl(dataUrl).then(function (original) {
      var src = scaleCanvas(original, CONFIG.sourceMaxSide);
      var result = { angle: 0, perspective: false, quad: null, method: null, trim: null, binar: null };

      function enhanceAndOutput() {
        // 先去阴影
        if (opts.shadow) src = removeShadow(src, opts);
        
        // CLAHE 会把纸纹噪声一并放大，二值化必须吃增强前的灰度，阈值才稳
        var raw = src;
        if (opts.enhance) src = enhanceCanvas(src, opts);
        result.image = src.toDataURL('image/jpeg', 0.92);
        result.width = src.width;
        result.height = src.height;
        // 二值化只额外产出一张纯黑白图：客观题（涂卡）用干净的二值切图，
        // 主观题仍用增强灰度图，避免手写铅笔淡痕被阈值吃掉。
        if (opts.binarize) {
          var bi = binarizeCanvas(raw, opts);
          result.binar = bi.canvas.toDataURL('image/jpeg', 0.92);
          result.binarMethod = bi.method;
          result.binarRadius = bi.radius;
        }
        return result;
      }

      function finish() {
        if (opts.deskew && !result.perspective) {
          result.angle = detectTilt(src);
          if (result.angle) src = rotateCanvas(src, result.angle);
        }
        if (opts.trim !== false) {
          var tr = trimBlackBorder(src, opts);
          if (tr.trimmed) {
            result.trim = tr.box;
            // 模板区域是归一化坐标，裁切不能改变画幅比例，否则整张卡的坐标会被拉伸错位
            if (result.perspective && result.size) {
              var back = document.createElement('canvas');
              back.width = result.size.width; back.height = result.size.height;
              back.getContext('2d').drawImage(tr.image, 0, 0, back.width, back.height);
              src = back;
            } else {
              src = tr.image;
            }
          }
        }
        // 有模板背景图时，先把实拍拉回模板坐标系，再增强/二值化，
        // 这样灰度图和二值图共用同一套归一化区域坐标，切图不会错行。
        if (!opts.templateBg || !result.perspective) return enhanceAndOutput();
        return canvasFromDataUrl(opts.templateBg).then(function (bg) {
          var reg = registerToTemplate(src, bg, opts);
          result.reg = { dx: reg.dx, dy: reg.dy, deg: reg.deg, s: reg.s, score: +reg.score.toFixed(4) };
          if (reg.score >= (opts.regMinScore || CONFIG.regMinScore)) {
            src = applyRegistration(src, reg, src.width, src.height);
            result.registered = true;
          }
          return enhanceAndOutput();
        });
      }

      if (opts.perspective) {
        return Promise.resolve(perspectiveCorrect(src, opts)).then(function (warped) {
          if (warped) {
            src = warped.image;
            result.perspective = true;
            result.quad = warped.quad;
            result.method = warped.method;
            result.size = warped.size;
          }
          return finish();
        });
      }
      return finish();
    });
  }

  global.YsnpImagePreprocess = {
    CONFIG: CONFIG,
    prepare: prepare,
    perspectiveCorrect: perspectiveCorrect,
    detectPaperQuad: detectPaperQuad,
    detectQuadByContours: detectQuadByContours,
    detectQuadByHough: detectQuadByHough,
    detectQuadByOtsu: detectQuadByOtsu,
    sobelMagnitude: sobelMagnitude,
    sobelEdgePoints: sobelEdgePoints,
    houghLines: houghLines,
    lineIntersection: lineIntersection,
    orderCorners: orderCorners,
    validateQuad: validateQuad,
    convexHull: convexHull,
    approxQuad: approxQuad,
    warpPerspective: warpPerspective,
    trimBlackBorder: trimBlackBorder,
    registerToTemplate: registerToTemplate,
    applyRegistration: applyRegistration,
    edgeMaskOf: edgeMaskOf,
    dilateMask: dilateMask,
    shiftedIoU: shiftedIoU,
    drawPose: drawPose,
    contentBox: contentBox,
    paperLevel: paperLevel,
    edgeScan: edgeScan,
    outputSize: outputSize,
    homography: homography,
    solve8: solve8,
    detectTilt: detectTilt,
    rotateCanvas: rotateCanvas,
    clahe: clahe,
    claheCanvas: claheCanvas,
    enhanceCanvas: enhanceCanvas,
    binarizeMask: binarizeMask,
    binarizeCanvas: binarizeCanvas,
    despeckle: despeckle,
    convexHullKeys: convexHullKeys,
    contourComponents: contourComponents,
    approxQuadDP: approxQuadDP,
    gaussianBlur: gaussianBlur,
    cropCanvas: cropCanvas,
    scaleCanvas: scaleCanvas,
    grayData: grayData,
    grayCanvas: grayCanvas,
    canvasFromDataUrl: canvasFromDataUrl
  };
})(window);
