/**
 * image-preprocess.js — 答题卡照片预处理模块
 *
 * 独立模块。像素与几何内核优先走 OpenCV：页面加载 vendor/opencv/opencv.js 注入
 * window.cv（thenable），Node 离线验证环境 require('@techstark/opencv-js')。
 * 没有 OpenCV 时每一步都自动回落到等价的 Canvas 2D / JS 实现，链路不断。
 * 已由 OpenCV 承担的阶段：四点透视拉正（getPerspectiveTransform + warpPerspective）、
 * 任意角旋转与 90° 整数倍旋转（warpAffine / rotate）、局部最大背景估计（dilate）、
 * 提白背景的降采样与回插（resize INTER_AREA/INTER_LINEAR）、Sobel 梯度幅值、
 * Sauvola/Bradley 的局部均值与方差（boxFilter + BORDER_REPLICATE）、
 * 自适应高斯二值化（adaptiveThreshold）与四角检测（findContours/minAreaRect/approxPolyDP）。
 * 该 OpenCV.js build 未编入 createCLAHE 与 createLineSegmentDetector，
 * 所以 CLAHE 增强仍用本模块的 JS 实现，线段兜底用 JS Hough。
 * 暴露 window.YsnpImagePreprocess，主页面通过它调用：
 *
 *   const result = await YsnpImagePreprocess.prepare(dataUrl, {
 *     perspective: true,  // 透视变形拉正（低分辨率粗检测 + 高分辨率重检测）
 *     deskew: true,       // 旋转倾斜矫正（投影方差法，透视失败时兜底）
 *     trim: true,         // 去黑边（按纸面亮度自适应，透视失败时尤其必要）
 *     enhance: true,      // 灰度 + CLAHE 局部对比度 + 轻锐化
 *     binarize: true,     // 追加二值化（Sauvola），结果在 result.binar，供客观题切图
 *     shadow: true,       // 去阴影（局部最大值光照除法，默认开启，false 关闭）
 *     aspect: 0.707,      // 可选：模板宽高比（A4），用于透视输出尺寸
 *     templateBg: dataUrl // 可选：模板背景图，给出后把实拍配准回模板坐标系
 *   });
 *   // result = { image: dataURL, binar, angle, perspective, quad, method, trim, reg, width, height }
 *
 * 处理顺序：透视拉正 → 倾斜矫正 → 去黑边 → 扫描提白 →（可选）模板配准 →
 * 去阴影（默认开启）→ 图像增强 →（可选）二值化 → 输出 JPEG。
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
    paperBrightRatio: 0.78,  // 拉正后纸面判定：亮像素阈 = 纸面中位 × 该比例
    paperBrightNeed: 0.5,    // 一行/列亮像素占比达到该值视为进入纸面
    paperTrimMaxFrac: 0.15,  // 拉正后每边最多裁掉的比例（防误裁）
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
    adaptiveDiv: 35,         // OpenCV 自适应高斯阈值：blockSize = 宽 / 该值（取奇数、下限 15）
    adaptiveC: 15,           // OpenCV 自适应高斯阈值的常数偏移 C
    regSide: 700,            // 模板配准的工作边长（像素）
    regEdgeRatio: 0.28,      // 配准边缘阈值 / 纸面亮度
    regMaxShift: 0.08,       // 平移搜索上限（占宽比）
    regRefineGain: 0.015,    // 旋转/缩放候选需比纯平移高出的交并比余量，防噪声采纳
    regMinScore: 0.22,       // 配准可信下限，低于此值保持原画幅不做位移
    shadowKernel: 13,        // 仿照 Doc-Image-Tool DocShadowRemoval 的背景估计局部核大小
    whitenSide: 320,         // 提白背景估计的降采样最长边（背景是低频，小图估够）
    whitenKernel: 21,        // 降采样尺度上的局部最大核（需盖住中缝阴影与笔画宽）
    whitenTarget: 254,       // 提白后纸面目标值（近纯白）
    whitenMaxGain: 3.5,      // 除背景增益上限，深色区抬得动，噪声由 Sauvola 局部阈值兜底
    orientSide: 350,         // 方向归一评分小图最长边
    orientMaxShift: 0.04,    // 方向评分允许的平移容差（占宽比）
    orientMinScore: 0.25,    // 方向评分可信下限，低于此值保持 0° 不转（模板与实拍非同卷时四轮 IoU 仅 0.12~0.17）
    orientMinGain: 0.06,     // 非 0° 胜出还需高出 0° 评分该增益，防近对称版面被噪声翻转
    splitProbe: 400,         // 双页拆分投影探测的最长边
    splitBand: 0.12,         // 折缝搜索带：中心 ±该比例
    splitShadowRatio: 0.9,   // 折缝列均灰低于纸面基线该倍率才认"折缝阴影"命中
    splitInkRatio: 0.72,     // 空白带法：灰度 < 纸面中位 × 该比 记为墨迹
    splitInkMax: 0.03,       // 空白带法：列墨迹占比低于该值算空白列
    // OSS-DocumentScanner cleanColorTransform（whitepaper）参数，均为 0-100
    wpWhite: 100,            // 纸面提白强度（mix 到 255 的比例）
    wpTol: 11,               // gap 容差：越低清得越狠
    wpScale: 12,             // 纸面背景网格步长（占短边百分比）
    wpExposure: 78,          // 曝光增益
    wpColor: 70,             // 色偏校正强度
    wpInk: 24,               // 墨迹压暗保留
    wpProtect: 80,           // 前景保护（防文字被洗白）
    wpConsistency: 60,       // 墨色一致性重涂（0=关闭）
    // OSS-DocumentScanner DocumentDetector 参数
    dsThresh: 160,           // 通道二值化阈值
    dsMedianBlur: 9,         // 中值滤波核（奇数）
    dsCannyFactor: 2,        // Canny 倍率（low=t·f，high=2t·f）
    dsAreaMinFactor: 0.04,   // findSquares 最小面积占画面比
    dsMaxCosine: 0.4,        // 四边形角点余弦上限（越接近 0 越方）
    dsOptimalMaxCosine: 0.3, // 提前退出角点余弦
    dsAreaFactor: 0.20,      // 提前退出面积占画面比
    dsBorderSize: 0,         // 边缘留白：高拍仪纸面贴边，取 0 关闭边缘拒绝
    dsApproxEps: 0.02,       // approxPolyDP 容差占周长比
    dsResizeThreshold: 500,  // 检测降采样最长边
    docAreaMinFactor: 0.15   // docscan 检测：轮廓面积占画面比下限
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
    var nw = Math.ceil(src.width * Math.abs(Math.cos(rad)) + src.height * Math.abs(Math.sin(rad)));
    var nh = Math.ceil(src.width * Math.abs(Math.sin(rad)) + src.height * Math.abs(Math.cos(rad)));
    if (CV) {
      var m = cvMatOfCanvas(src), o = new CV.Mat();
      // 画布 rotate(rad) 在 y 向下坐标系里是顺时针，OpenCV 角度取反才是同一转向
      var M = CV.getRotationMatrix2D(new CV.Point(src.width / 2, src.height / 2), -angle, 1.0);
      M.data64F[2] += (nw - src.width) / 2;
      M.data64F[5] += (nh - src.height) / 2;
      CV.warpAffine(m, o, M, new CV.Size(nw, nh), CV.INTER_LINEAR,
        CV.BORDER_CONSTANT, new CV.Scalar(255, 255, 255, 255));
      var c = cvCanvasOfMat(o);
      m.delete(); o.delete(); M.delete();
      return c;
    }
    var c = document.createElement('canvas');
    c.width = nw;
    c.height = nh;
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

    // 自适应高斯阈值（OpenCV）：blockSize 随宽度自适应、C 为常数偏移，
    // 阴影区不像固定阈值那样整片误判。无 OpenCV 时退回 Sauvola。
    if (method === 'adaptive') {
      if (!CV) {
        method = 'sauvola';
      } else {
        var ga = cvMatOfGray(g, w, h), ba = new CV.Mat();
        var block = Math.max(15, Math.round(w / (opts.adaptiveDiv || CONFIG.adaptiveDiv)));
        if (!(block & 1)) block++;
        var cOff = opts.adaptiveC == null ? CONFIG.adaptiveC : opts.adaptiveC;
        CV.adaptiveThreshold(ga, ba, 255, CV.ADAPTIVE_THRESH_GAUSSIAN_C, CV.THRESH_BINARY, block, cOff);
        var bad = ba.data, nInk = 0;
        for (var ai = 0; ai < out.length; ai++) { out[ai] = bad[ai] ? 0 : 1; }
        ga.delete(); ba.delete();
        if (opts.despeckle !== false) despeckle(out, w, h);
        for (var aj = 0; aj < out.length; aj++) nInk += out[aj];
        return { ink: out, w: w, h: h, method: 'adaptive', radius: (block - 1) >> 1, inkRatio: nInk / out.length };
      }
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

    if (CV) {
      // 局部均值与平方均值交给 OpenCV 的 boxFilter（积分图加速，与核大小无关）。
      // BORDER_REPLICATE 与原实现的边界复制一致，窗口像素数恒定，
      // 判据与真机标定参数（k/R/contrast）原样保留。
      var gmc = cvMatOfGray(g, w, h), gf = new CV.Mat();
      gmc.convertTo(gf, CV.CV_32F);
      var sqm = new CV.Mat();
      CV.multiply(gf, gf, sqm);
      var meanM = new CV.Mat(), sqMeanM = new CV.Mat();
      var ks = new CV.Size(win, win), anchor = new CV.Point(-1, -1);
      CV.boxFilter(gf, meanM, CV.CV_32F, ks, anchor, true, CV.BORDER_REPLICATE);
      CV.boxFilter(sqm, sqMeanM, CV.CV_32F, ks, anchor, true, CV.BORDER_REPLICATE);
      // CV_32F 的 Mat 必须取 data32F：.data 在这个 build 上给的是 Uint8Array 字节视图
      var md = meanM.data32F, sd = sqMeanM.data32F;
      if (method === 'bradley') {
        var bfc = 1 - k;
        for (var bi = 0; bi < out.length; bi++) out[bi] = g[bi] < md[bi] * bfc ? 1 : 0;
      } else {
        for (var si = 0; si < out.length; si++) {
          var mean = md[si];
          var varv = sd[si] - mean * mean;
          if (varv < 0) varv = 0;   // 浮点相消可能给出极小负值
          // 局部几乎没有明暗差 → 空白纸面或整块底色，直接判背景
          out[si] = (varv > minVar && g[si] < mean * (1 + k * (Math.sqrt(varv) / R - 1))) ? 1 : 0;
        }
      }
      gmc.delete(); gf.delete(); sqm.delete(); meanM.delete(); sqMeanM.delete();
      if (opts.despeckle !== false) despeckle(out, w, h);
      var inkCv = 0;
      for (var ci = 0; ci < out.length; ci++) inkCv += out[ci];
      return { ink: out, w: w, h: h, method: method, radius: r, inkRatio: inkCv / out.length };
    }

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

  // 滑窗最大值 = 灰度膨胀。OpenCV 的 dilate 走 van Herk/Gil-Werman 行列极值，
  // 与核大小无关，比 JS 的分离式 O(w·h·k) 快一个量级；无 cv 时退回 JS 实现。
  function localMaxFilter(g, w, h, kernel) {
    var r = Math.max(0, (kernel | 0) >> 1);
    if (CV) {
      var gm = cvMatOfGray(g, w, h), dm = new CV.Mat(), k = cvMaxKernel(2 * r + 1);
      CV.dilate(gm, dm, k, new CV.Point(-1, -1), 1, CV.BORDER_REPLICATE);
      var out8 = cvGrayOfMat(dm);
      gm.delete(); dm.delete(); k.delete();
      return out8;
    }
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

  /* ---------------- 扫描提白与方向归一 ---------------- */

  // 面积平均降采样灰度：背景估计只关心低频，小图上算局部最大核才跑得起
  function downscaleGray(g, w, h, tw, th) {
    var out = new Uint8Array(tw * th);
    var sx = w / tw, sy = h / th;
    for (var ty = 0; ty < th; ty++) {
      var y0 = Math.floor(ty * sy), y1 = Math.min(h, Math.max(y0 + 1, Math.floor((ty + 1) * sy)));
      for (var tx = 0; tx < tw; tx++) {
        var x0 = Math.floor(tx * sx), x1 = Math.min(w, Math.max(x0 + 1, Math.floor((tx + 1) * sx)));
        var sum = 0, cnt = 0;
        for (var y = y0; y < y1; y++) {
          var row = y * w;
          for (var x = x0; x < x1; x++) { sum += g[row + x]; cnt++; }
        }
        out[ty * tw + tx] = cnt ? (sum / cnt) | 0 : 0;
      }
    }
    return out;
  }

  function upsampleBilinear(s, sw, sh, w, h) {
    var out = new Uint8Array(w * h);
    var fx = sw / w, fy = sh / h;
    for (var y = 0; y < h; y++) {
      var gy = (y + 0.5) * fy - 0.5;
      var y0 = Math.floor(gy);
      if (y0 < 0) y0 = 0;
      if (y0 > sh - 2) y0 = sh - 2;
      var wy = gy - y0;
      var r0 = y0 * sw, r1 = (y0 + 1) * sw, ro = y * w;
      for (var x = 0; x < w; x++) {
        var gx = (x + 0.5) * fx - 0.5;
        var x0 = Math.floor(gx);
        if (x0 < 0) x0 = 0;
        if (x0 > sw - 2) x0 = sw - 2;
        var wx = gx - x0;
        var v = s[r0 + x0] * (1 - wx) * (1 - wy) + s[r0 + x0 + 1] * wx * (1 - wy) +
                s[r1 + x0] * (1 - wx) * wy + s[r1 + x0 + 1] * wx * wy;
        out[ro + x] = v > 255 ? 255 : v | 0;
      }
    }
    return out;
  }

  function backgroundOf(g, w, h, opts) {
    opts = opts || {};
    var side = opts.whitenSide || CONFIG.whitenSide;
    var sc = Math.min(1, side / Math.max(w, h));
    var sw = Math.max(8, Math.round(w * sc)), sh = Math.max(8, Math.round(h * sc));
    var kernel = opts.whitenKernel || CONFIG.whitenKernel;
    if (CV) {
      // INTER_AREA 面积平均降采样 + dilate 局部最大 + INTER_LINEAR 放大，等价于原三步
      var gm = cvMatOfGray(g, w, h), sm = new CV.Mat();
      CV.resize(gm, sm, new CV.Size(sw, sh), 0, 0, CV.INTER_AREA);
      var lm = new CV.Mat(), k = cvMaxKernel(kernel);
      CV.dilate(sm, lm, k, new CV.Point(-1, -1), 1, CV.BORDER_REPLICATE);
      var um = new CV.Mat();
      CV.resize(lm, um, new CV.Size(w, h), 0, 0, CV.INTER_LINEAR);
      var bg = cvGrayOfMat(um);
      gm.delete(); sm.delete(); lm.delete(); um.delete(); k.delete();
      return bg;
    }
    var small = downscaleGray(g, w, h, sw, sh);
    var L = localMaxFilter(small, sw, sh, kernel);
    return upsampleBilinear(L, sw, sh, w, h);
  }

  // 扫描提白：逐通道除以背景，纸面钉到 whitenTarget，彩色笔迹保留色相。
  // 除法是归一化不是增益，不放大纸纹，二值化仍可吃提白后的灰度。
  function whitenCanvas(src, opts) {
    opts = opts || {};
    var w = src.width, h = src.height;
    var id = src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h);
    var d = id.data;
    var g = new Uint8Array(w * h);
    for (var i = 0, p = 0; i < g.length; i++, p += 4) {
      g[i] = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 8;
    }
    var L = backgroundOf(g, w, h, opts);
    var G = opts.whitenTarget || CONFIG.whitenTarget;
    var maxGain = opts.whitenMaxGain || CONFIG.whitenMaxGain;
    var minGain = 1 / maxGain;
    for (var q = 0, p2 = 0; q < g.length; q++, p2 += 4) {
      var f = G / (L[q] || 1);
      if (f > maxGain) f = maxGain; else if (f < minGain) f = minGain;
      var r = d[p2] * f, gg = d[p2 + 1] * f, b = d[p2 + 2] * f;
      d[p2] = r > 255 ? 255 : r;
      d[p2 + 1] = gg > 255 ? 255 : gg;
      d[p2 + 2] = b > 255 ? 255 : b;
    }
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d', { willReadFrequently: true }).putImageData(id, 0, 0);
    return c;
  }

  /* 彩色色阶微调：白点提升（>190 的纸面/浅色区推向纯白）+ 墨点压暗（<150 的笔画加深），
   * 逐通道独立处理以保留红笔等彩色色相。opts.lvWhite / opts.lvInk 均 0-100，0=关闭该方向。 */
  function colorLevelsCanvas(src, opts) {
    opts = opts || {};
    var kw = (opts.lvWhite || 0) / 100, kd = (opts.lvInk || 0) / 100;
    if (!kw && !kd) return src;
    var w = src.width, h = src.height;
    var ctx = src.getContext('2d', { willReadFrequently: true });
    var id = ctx.getImageData(0, 0, w, h);
    var d = id.data;
    for (var i = 0; i < d.length; i += 4) {
      for (var ch = 0; ch < 3; ch++) {
        var v = d[i + ch];
        if (kw && v > 190) { var t = (v - 190) / 65; v += (255 - v) * kw * t; }
        else if (kd && v < 150) { var t2 = (150 - v) / 150; v = v * (1 - kd * 0.45 * t2); }
        d[i + ch] = v > 255 ? 255 : v | 0;
      }
    }
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d', { willReadFrequently: true }).putImageData(id, 0, 0);
    return c;
  }

  /* ============ OSS-DocumentScanner cleanColorTransform（whitepaper）忠实移植 ============
   * 逐行对照 cpp/src/CleanColorTransform.cpp：网格估纸面背景 → 逐像素除背景提白 →
   * 前景保护 → 墨色一致性重涂。画布 ImageData 已是 R,G,B,A 顺序，省去 C++ 的 red 索引翻转。
   * 返回新画布（不改 src），与模块内其它阶段一致。opts.wp* 覆盖 CONFIG 默认（均 0-100）。 */
  function cleanColorCanvas(src, opts) {
    opts = opts || {};
    var w = src.width, h = src.height;
    var ctx = src.getContext('2d', { willReadFrequently: true });
    var id = ctx.getImageData(0, 0, w, h);
    var d = id.data;

    function pick(v, dv, lo) {
      var n = (typeof v === 'number' && isFinite(v)) ? v : dv;
      if (n < lo) n = lo; else if (n > 100) n = 100;
      return n;
    }
    var oWhite = pick(opts.wpWhite, CONFIG.wpWhite, 0);
    var oTol = pick(opts.wpTol, CONFIG.wpTol, 1);
    var oScale = pick(opts.wpScale, CONFIG.wpScale, 4);
    var oExpo = pick(opts.wpExposure, CONFIG.wpExposure, 0);
    var oColor = pick(opts.wpColor, CONFIG.wpColor, 0);
    var oInk = pick(opts.wpInk, CONFIG.wpInk, 0);
    var oProt = pick(opts.wpProtect, CONFIG.wpProtect, 0);
    var oCons = pick(opts.wpConsistency, CONFIG.wpConsistency, 0);

    function luma(r, g, b) { return 0.2126 * r + 0.7152 * g + 0.0722 * b; }
    function satOf(r, g, b) {
      var hi = r > g ? (r > b ? r : b) : (g > b ? g : b);
      var lo = r < g ? (r < b ? r : b) : (g < b ? g : b);
      return hi - lo;
    }
    function ease(lo, hi, v) {
      var t = (v - lo) / (hi - lo);
      t = t < 0 ? 0 : (t > 1 ? 1 : t);
      return t * t * (3 - 2 * t);
    }
    function mixv(a, b, t) { return a + (b - a) * t; }
    function roundByte(v) { v = Math.round(v); return v < 0 ? 0 : (v > 255 ? 255 : v); }

    var shortEdge = Math.min(w, h), longEdge = Math.max(w, h);
    var step = Math.max(12, Math.round(shortEdge * oScale / 100), Math.floor((longEdge - 1) / 512) + 1);
    var cols = Math.floor((w - 1 + step - 1) / step) + 1;
    var rows = Math.floor((h - 1 + step - 1) / step) + 1;
    var nCells = cols * rows;
    var cellR = new Float64Array(nCells), cellG = new Float64Array(nCells), cellB = new Float64Array(nCells);
    var cellD = new Float64Array(nCells);
    var whiteReference = 223;

    function interp(p, extent, count) {
      var index = Math.floor(p / step);
      var end = extent - 1 - index * step;
      var next = index + 1 < count - 1 ? index + 1 : count - 1;
      var frac = end > 0 ? (p % step) / Math.min(step, end) : 0;
      return { index: index, next: next, fraction: frac };
    }
    function colorAtR(ix, iy) {
      var a = iy.index * cols + ix.index, b = iy.index * cols + ix.next;
      var cc = iy.next * cols + ix.index, dd = iy.next * cols + ix.next;
      return mixv(mixv(cellR[a], cellR[b], ix.fraction), mixv(cellR[cc], cellR[dd], ix.fraction), iy.fraction);
    }
    function colorAtG(ix, iy) {
      var a = iy.index * cols + ix.index, b = iy.index * cols + ix.next;
      var cc = iy.next * cols + ix.index, dd = iy.next * cols + ix.next;
      return mixv(mixv(cellG[a], cellG[b], ix.fraction), mixv(cellG[cc], cellG[dd], ix.fraction), iy.fraction);
    }
    function colorAtB(ix, iy) {
      var a = iy.index * cols + ix.index, b = iy.index * cols + ix.next;
      var cc = iy.next * cols + ix.index, dd = iy.next * cols + ix.next;
      return mixv(mixv(cellB[a], cellB[b], ix.fraction), mixv(cellB[cc], cellB[dd], ix.fraction), iy.fraction);
    }
    function densityAt(ix, iy) {
      var a = iy.index * cols + ix.index, b = iy.index * cols + ix.next;
      var cc = iy.next * cols + ix.index, dd = iy.next * cols + ix.next;
      return mixv(mixv(cellD[a], cellD[b], ix.fraction), mixv(cellD[cc], cellD[dd], ix.fraction), iy.fraction);
    }

    // ---- estimatePaper ----
    var stride = Math.max(1, Math.floor(Math.min(w, h) / 420));
    var hist = new Float64Array(256), neutral = 0;
    var x, y, p, r, g, b;
    for (y = 0; y < h; y += stride) {
      for (x = 0; x < w; x += stride) {
        p = (y * w + x) * 4;
        r = d[p]; g = d[p + 1]; b = d[p + 2];
        if (satOf(r, g, b) < 48) { hist[Math.round(luma(r, g, b))]++; neutral++; }
      }
    }
    if (neutral) {
      var percentile = Math.max(1, Math.round(neutral * 0.18)), total = 0;
      for (var light = 255; light >= 0; light--) {
        total += hist[light];
        if (total >= percentile) { whiteReference = light; break; }
      }
    }
    var threshold = Math.max(60, whiteReference * 0.45);
    var hop = Math.max(1, Math.floor(step / 15));
    var valid = [], missing = [];
    var samples = [];
    for (var j = 0; j < rows; j++) {
      for (var i = 0; i < cols; i++) {
        var index = j * cols + i;
        var x0 = Math.min(w - 1, i * step), y0 = Math.min(h - 1, j * step);
        samples.length = 0;
        var ylo = Math.max(0, y0 - step), yhi = Math.min(h, y0 + step + 1);
        var xlo = Math.max(0, x0 - step), xhi = Math.min(w, x0 + step + 1);
        for (y = ylo; y < yhi; y += hop) {
          for (x = xlo; x < xhi; x += hop) {
            p = (y * w + x) * 4;
            r = d[p]; g = d[p + 1]; b = d[p + 2];
            var lt = luma(r, g, b);
            if (lt >= threshold && satOf(r, g, b) <= Math.min(49, 12 + lt * 0.18)) {
              samples.push(lt, r, g, b);
            }
          }
        }
        var ns = samples.length / 4;
        if (ns < 8) { missing.push(index); continue; }
        // 按 light 稳定升序：抽成 [light,r,g,b] 四元组排序
        var arr = [];
        for (var s4 = 0; s4 < samples.length; s4 += 4) arr.push([samples[s4], samples[s4 + 1], samples[s4 + 2], samples[s4 + 3]]);
        arr.sort(function (A, B) { return A[0] - B[0]; });
        var first = Math.floor(arr.length * 0.66);
        var last = Math.max(first + 1, Math.ceil(arr.length * 0.91));
        if (arr[first][0] < whiteReference * 0.64) { missing.push(index); continue; }
        valid.push(index);
        var inv = 1 / (last - first);
        for (var k = first; k < last; k++) {
          cellR[index] += arr[k][1] * inv;
          cellG[index] += arr[k][2] * inv;
          cellB[index] += arr[k][3] * inv;
        }
      }
    }
    if (!valid.length) return src; // 找不到纸面：原样返回（对应 C++ foundPaper=false）
    for (var mi = 0; mi < missing.length; mi++) {
      var midx = missing[mi];
      var mx = midx % cols, my = Math.floor(midx / cols);
      var closest = valid[0], best = cols * cols + rows * rows;
      for (var vi = 0; vi < valid.length; vi++) {
        var oth = valid[vi];
        var dx = (oth % cols) - mx, dy = Math.floor(oth / cols) - my;
        var dist = dx * dx + dy * dy;
        if (dist < best) { best = dist; closest = oth; }
      }
      cellR[midx] = cellR[closest]; cellG[midx] = cellG[closest]; cellB[midx] = cellB[closest];
    }

    // ---- estimateDensity ----
    var dhop = Math.max(1, Math.floor(step / 12));
    for (j = 0; j < rows; j++) {
      for (i = 0; i < cols; i++) {
        var cidx = j * cols + i;
        var bg = Math.max(1, luma(cellR[cidx], cellG[cidx], cellB[cidx]));
        var dx0 = Math.min(w - 1, i * step), dy0 = Math.min(h - 1, j * step);
        var cost = 0, cnt = 0;
        var dyl = Math.max(0, Math.floor(dy0 - step * 0.6)), dyh = Math.min(h, dy0 + step * 0.6 + 1);
        var dxl = Math.max(0, Math.floor(dx0 - step * 0.6)), dxh = Math.min(w, dx0 + step * 0.6 + 1);
        for (y = dyl; y < dyh; y += dhop) {
          for (x = dxl; x < dxh; x += dhop) {
            p = (y * w + x) * 4;
            r = d[p]; g = d[p + 1]; b = d[p + 2];
            cost += Math.max(ease(0.10, 0.30, 1 - luma(r, g, b) / bg), ease(13, 40, satOf(r, g, b)));
            cnt++;
          }
        }
        cellD[cidx] = ease(0.21, 0.60, cost / Math.max(1, cnt));
      }
    }

    // ---- cleanPaper ----
    var wF = oWhite / 100, eF = oExpo / 100, cF = oColor / 100, iF = oInk / 100, pF = oProt / 100, tF = oTol / 100;
    var findGlyphs = oCons > 0;
    var glyphs = findGlyphs ? new Uint8Array(w * h) : null;
    var columns = new Array(w);
    for (x = 0; x < w; x++) columns[x] = interp(x, w, cols);
    for (y = 0; y < h; y++) {
      var row = interp(y, h, rows);
      var rowBase = y * w;
      for (x = 0; x < w; x++) {
        p = (rowBase + x) * 4;
        var ix = columns[x];
        var pcR = colorAtR(ix, row), pcG = colorAtG(ix, row), pcB = colorAtB(ix, row);
        var bgc = Math.max(1, luma(pcR, pcG, pcB));
        r = d[p]; g = d[p + 1]; b = d[p + 2];
        var ltv = luma(r, g, b);
        var ratio = ltv / bgc;
        var gap = Math.max(0, 1 - ratio);
        var chroma = Math.max(
          Math.abs((r - g) - (pcR - pcG) * ratio),
          Math.abs((b - g) - (pcB - pcG) * ratio));
        var foreground = pF > 0 ? Math.max(ease(0.035, 0.12, gap), ease(5, 16, chroma)) : 0;
        var density = (foreground > 0 || findGlyphs) ? densityAt(ix, row) : 0;
        var protection = 1 - pF * density * foreground;
        if (findGlyphs && density < 0.88 && (gap > 0.10 || (gap > 0.035 && chroma > 15))) {
          glyphs[rowBase + x] = (gap > 0.17 || chroma > 24) ? 2 : 1;
        }
        var paper = protection * (1 - ease(tF * 0.20, tF, gap)) * (1 - ease(5, 18, chroma));
        var correction = protection * (0.42 + 0.58 * paper);
        var gain = 1 + eF * correction * (Math.min(1.7, Math.max(0.82, whiteReference / bgc)) - 1);
        var print = 1 - iF * 0.31 * protection * (1 - paper) * (1 - ease(12, 42, chroma)) * ease(0.12, 0.65, gap);
        var corrR = (r + cF * correction * (bgc - pcR) * ratio) * gain * print;
        var corrG = (g + cF * correction * (bgc - pcG) * ratio) * gain * print;
        var corrB = (b + cF * correction * (bgc - pcB) * ratio) * gain * print;
        var wp = wF * paper;
        d[p] = roundByte(mixv(corrR, 255, wp));
        d[p + 1] = roundByte(mixv(corrG, 255, wp));
        d[p + 2] = roundByte(mixv(corrB, 255, wp));
      }
    }

    if (glyphs) wpConsistentInk(d, glyphs, w, h, oCons / 100);

    var out = document.createElement('canvas');
    out.width = w; out.height = h;
    out.getContext('2d', { willReadFrequently: true }).putImageData(id, 0, 0);
    return out;
  }

  // 墨色一致性：BFS 连通域 → 形状过滤 → 每域取最暗 55% 笔画内部样本的通道中位数 →
  // 网格分组（半径 max(9,height·4)），组内 ≥3 个则重涂到组中位墨色。对照 findInkParts/consistentInk。
  function wpConsistentInk(d, flags, w, h, strength) {
    function luma(r, g, b) { return 0.2126 * r + 0.7152 * g + 0.0722 * b; }
    function medianOf(vals) {
      var a = vals.slice(); a.sort(function (x, y) { return x - y; });
      return a[a.length >> 1];
    }
    function strokeInterior(pp, xx) {
      return xx > 0 && xx < w - 1 && pp >= w && pp < flags.length - w &&
        flags[pp - 1] && flags[pp + 1] && flags[pp - w] && flags[pp + w];
    }
    var shortEdge = Math.min(w, h);
    var maxHeight = Math.max(18, Math.round(shortEdge * 0.24));
    var maxWidth = Math.max(28, Math.round(shortEdge * 0.28));
    var maxArea = maxHeight * maxWidth * 0.6;
    var pixelBudget = 4 * 1024 * 1024;
    var parts = [], pixels = [];
    var queue = [];
    for (var seed = 0; seed < flags.length; seed++) {
      if (flags[seed] !== 1 && flags[seed] !== 2) continue;
      queue.length = 0;
      queue.push(seed);
      flags[seed] |= 4;
      var left = w, right = 0, top = h, bottom = 0, overflow = false;
      for (var next = 0; next < queue.length; next++) {
        var pp = queue[next], xx = pp % w, yy = (pp - xx) / w;
        if (xx < left) left = xx; if (xx > right) right = xx;
        if (yy < top) top = yy; if (yy > bottom) bottom = yy;
        for (var ny = Math.max(0, yy - 1); ny <= Math.min(h - 1, yy + 1); ny++) {
          for (var nx = Math.max(0, xx - 1); nx <= Math.min(w - 1, xx + 1); nx++) {
            var q = ny * w + nx;
            if (flags[q] === 1 || flags[q] === 2) {
              if (queue.length === pixelBudget) { overflow = true; break; }
              flags[q] |= 4; queue.push(q);
            }
          }
          if (overflow) break;
        }
        if (overflow) break;
      }
      if (overflow) return;
      var pw = right - left + 1, ph = bottom - top + 1;
      if (queue.length < 5 || queue.length > maxArea || ph < 4 || ph > maxHeight || pw > maxWidth ||
        pw > ph * 5 || ph > pw * 9 || (pw >= 4 && ph >= 4 && queue.length > pw * ph * 0.88)) continue;

      var cores = [], tones = [];
      var st = Math.max(1, Math.floor(queue.length / 384));
      for (var jj = 0; jj < queue.length; jj += st) {
        var pj = queue[jj];
        if (!(flags[pj] & 2)) continue;
        var po = pj * 4;
        var rr = d[po], gg = d[po + 1], bb = d[po + 2];
        var lt = luma(rr, gg, bb);
        if (lt > 228) continue;
        tones.push([rr, gg, bb, lt]);
        if (strokeInterior(pj, pj % w)) cores.push([rr, gg, bb, lt]);
      }
      var smp = cores.length >= 3 ? cores : tones;
      if (smp.length < 2) continue;
      smp.sort(function (A, B) { return A[3] - B[3]; });
      var cnt = Math.max(2, Math.ceil(smp.length * 0.55));
      var vR = [], vG = [], vB = [];
      for (var kk = 0; kk < cnt; kk++) { vR.push(smp[kk][0]); vG.push(smp[kk][1]); vB.push(smp[kk][2]); }
      var colR = medianOf(vR), colG = medianOf(vG), colB = medianOf(vB);
      if (parts.length === 24000 || pixels.length + queue.length > pixelBudget) return;
      var firstPx = pixels.length;
      for (var qk = 0; qk < queue.length; qk++) pixels.push(queue[qk]);
      parts.push({
        x: (left + right) * 0.5, y: (top + bottom) * 0.5, height: ph,
        cR: colR, cG: colG, cB: colB, light: luma(colR, colG, colB),
        first: firstPx, last: pixels.length, used: false
      });
    }
    if (parts.length < 3) return;

    function similarInk(a, bB) {
      if (Math.abs(a.light - bB.light) > 48) return false;
      var au = a.cR - a.cG, av = a.cB - a.cG;
      var bu = bB.cR - bB.cG, bv = bB.cB - bB.cG;
      var ac = Math.hypot(au, av), bc = Math.hypot(bu, bv);
      var lo = Math.min(ac, bc), hi = Math.max(ac, bc);
      return hi < 16 || (lo > 9 && lo / hi > 0.54 && (au * bu + av * bv) / (ac * bc) > 0.95);
    }

    var cellSize = Math.max(16, Math.round(Math.min(w, h) * 0.035));
    var gridCols = Math.floor((w - 1) / cellSize) + 1;
    var gridRows = Math.floor((h - 1) / cellSize) + 1;
    var grid = {};
    for (var gi = 0; gi < parts.length; gi++) {
      var pt = parts[gi];
      var key = Math.floor(pt.y / cellSize) * gridCols + Math.floor(pt.x / cellSize);
      (grid[key] || (grid[key] = [])).push(gi);
    }
    var group = [];
    for (var idx = 0; idx < parts.length; idx++) {
      var sd = parts[idx];
      if (sd.used) continue;
      group.length = 0; group.push(idx); sd.used = true;
      for (var gI = 0; gI < group.length; gI++) {
        var a = parts[group[gI]];
        var radius = Math.max(9, a.height * 4);
        var yEnd = Math.min(gridRows - 1, Math.floor((a.y + a.height) / cellSize));
        var xEnd = Math.min(gridCols - 1, Math.floor((a.x + radius) / cellSize));
        for (var gy = Math.max(0, Math.floor((a.y - a.height) / cellSize)); gy <= yEnd; gy++) {
          for (var gx = Math.max(0, Math.floor((a.x - radius) / cellSize)); gx <= xEnd; gx++) {
            var cellArr = grid[gy * gridCols + gx];
            if (!cellArr) continue;
            for (var ci = 0; ci < cellArr.length; ci++) {
              var cand = cellArr[ci], bPt = parts[cand];
              var taller = Math.max(a.height, bPt.height);
              if (bPt.used || Math.abs(a.x - bPt.x) > radius || Math.abs(a.y - bPt.y) > taller * 0.57 ||
                Math.min(a.height, bPt.height) < taller * 0.45 || !similarInk(a, bPt) || !similarInk(sd, bPt)) continue;
              bPt.used = true; group.push(cand);
            }
          }
        }
      }
      if (group.length < 3) continue;
      var gR = [], gG = [], gB = [];
      for (var gk = 0; gk < group.length; gk++) { var gp = parts[group[gk]]; gR.push(gp.cR); gG.push(gp.cG); gB.push(gp.cB); }
      var tR = medianOf(gR), tG = medianOf(gG), tB = medianOf(gB);
      for (var gq = 0; gq < group.length; gq++) {
        var part = parts[group[gq]];
        for (var px = part.first; px < part.last; px++) {
          var pidx = pixels[px], po2 = pidx * 4;
          var orr = d[po2], ogg = d[po2 + 1], obb = d[po2 + 2];
          var interior = strokeInterior(pidx, pidx % w);
          var rt = (255 - luma(orr, ogg, obb)) / Math.max(20, 255 - part.light);
          var coverage = rt < 0 ? 0 : (rt > 1 ? 1 : rt);
          var blend = interior ? strength : strength * 0.6 * ease0(rt);
          var toneR = interior ? tR : orr + coverage * (tR - part.cR);
          var toneG = interior ? tG : ogg + coverage * (tG - part.cG);
          var toneB = interior ? tB : obb + coverage * (tB - part.cB);
          d[po2] = roundB(mixv0(orr, toneR, blend));
          d[po2 + 1] = roundB(mixv0(ogg, toneG, blend));
          d[po2 + 2] = roundB(mixv0(obb, toneB, blend));
        }
      }
    }
    function ease0(v) { var t = (v - 0.28) / (0.92 - 0.28); t = t < 0 ? 0 : (t > 1 ? 1 : t); return t * t * (3 - 2 * t); }
    function mixv0(a, bB, t) { return a + (bB - a) * t; }
    function roundB(v) { v = Math.round(v); return v < 0 ? 0 : (v > 255 ? 255 : v); }
  }

  // 90° 整数倍旋转：像素重排，无插值损失
  function rotateCanvas90(src, times) {
    times = ((times % 4) + 4) % 4;
    if (!times) return src;
    if (CV) {
      var m = cvMatOfCanvas(src), o = new CV.Mat();
      CV.rotate(m, o, times === 1 ? CV.ROTATE_90_CLOCKWISE
        : (times === 2 ? CV.ROTATE_180 : CV.ROTATE_90_COUNTERCLOCKWISE));
      var rc = cvCanvasOfMat(o);
      m.delete(); o.delete();
      return rc;
    }
    var w = src.width, h = src.height;
    var sd = src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
    var nw = times === 2 ? w : h, nh = times === 2 ? h : w;
    var out = new Uint8ClampedArray(nw * nh * 4);
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var si = (y * w + x) * 4, di;
        if (times === 1) di = (x * nw + (nw - 1 - y)) * 4;
        else if (times === 2) di = ((h - 1 - y) * w + (w - 1 - x)) * 4;
        else di = ((w - 1 - x) * nw + y) * 4;
        out[di] = sd[si]; out[di + 1] = sd[si + 1]; out[di + 2] = sd[si + 2]; out[di + 3] = sd[si + 3];
      }
    }
    var c = document.createElement('canvas');
    c.width = nw; c.height = nh;
    var ctx = c.getContext('2d', { willReadFrequently: true });
    var img = ctx.createImageData(nw, nh);
    img.data.set(out);
    ctx.putImageData(img, 0, 0);
    return c;
  }

  // 四边形四个角点指派各试一次，小幅拉正后与模板比边缘 IoU，选出内容方向。
  // 返回 { rot: 0..3, score, base }，rot 为角点轮转数（即内容需旋转的 90° 倍数），base 为 0° 的评分。
  function orientQuadScore(src, q, bg, opts) {
    opts = opts || {};
    var W = opts.orientSide || CONFIG.orientSide;
    var H = Math.round(W * bg.height / bg.width);
    var tpl = edgeMaskOf(drawPose(bg, W, H, {}));
    var Bd = dilateMask(tpl.e, W, H);
    var stepPx = Math.max(1, Math.round(W * 0.01));
    var spanPx = Math.round(W * (opts.orientMaxShift || CONFIG.orientMaxShift));
    var best = { rot: 0, score: -1 };
    var base = 0;
    var chain = Promise.resolve();
    for (var r = 0; r < 4; r++) {
      chain = (function (r) {
        return chain.then(function () {
          var qr = [q[r % 4], q[(r + 1) % 4], q[(r + 2) % 4], q[(r + 3) % 4]];
          return warpPerspective(src, qr, W, H).then(function (cv) {
            var A = edgeMaskOf(cv);
            var s = 0;
            for (var dy = -spanPx; dy <= spanPx; dy += stepPx) {
              for (var dx = -spanPx; dx <= spanPx; dx += stepPx) {
                var v = shiftedIoU(A, Bd, dx, dy);
                if (v > s) s = v;
              }
            }
            if (r === 0) base = s;
            if (s > best.score) best = { rot: r, score: s };
          });
        });
      })(r);
    }
    return chain.then(function () { best.base = base; return best; });
  }


  // Sobel 梯度幅值（纯数组，便于单独测试）
  function sobelMagnitude(g, w, h) {
    if (CV) {
      // 除以 4 与 JS 实现的量纲一致：edgeMinMag / regEdgeRatio 都是按这个刻度标定的
      var gm = cvMatOfGray(g, w, h), gx = new CV.Mat(), gy = new CV.Mat();
      CV.Sobel(gm, gx, CV.CV_32F, 1, 0, 3, 1, 0, CV.BORDER_REPLICATE);
      CV.Sobel(gm, gy, CV.CV_32F, 0, 1, 3, 1, 0, CV.BORDER_REPLICATE);
      var ax = new CV.Mat(), ay = new CV.Mat(), sq = new CV.Mat(), rt = new CV.Mat();
      CV.multiply(gx, gx, ax); CV.multiply(gy, gy, ay);
      CV.add(ax, ay, sq); CV.sqrt(sq, rt);
      var fd = rt.data32F, mag = new Float32Array(w * h);   // CV_32F 取 data32F，不是 .data
      for (var i = 0; i < mag.length; i++) mag[i] = fd[i] / 4;
      gm.delete(); gx.delete(); gy.delete(); ax.delete(); ay.delete(); sq.delete(); rt.delete();
      return mag;
    }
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
  // 纸幅比例吸附：把实测的纸张宽高比就近取整到常见标准纸幅（A 系 √2、Letter、B5 短边），
  // 偏差超过 8% 视为非标准纸不吸附。用于无模板时按"应有幅面"输出。
  var PAPER_RATIOS = [1.4142, 0.7071, 1.2941, 0.7728];
  function snapPaperRatio(r) {
    for (var i = 0; i < PAPER_RATIOS.length; i++) {
      if (Math.abs(r - PAPER_RATIOS[i]) / PAPER_RATIOS[i] <= 0.08) return PAPER_RATIOS[i];
    }
    return 0;
  }

  function outputSize(q, aspect, maxSide) {
    var w = (distPoint(q[0], q[1]) + distPoint(q[3], q[2])) / 2;
    var h = (distPoint(q[0], q[3]) + distPoint(q[1], q[2])) / 2;
    if (aspect && aspect > 0) {
      if (w / h > aspect) h = w / aspect; else w = h * aspect;
    }
    var cap = (maxSide || CONFIG.sourceMaxSide) / Math.max(w, h);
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
   * 有 OpenCV 时走 getPerspectiveTransform + warpPerspective（WASM 单次调用，
   * 不再需要分块让出主线程）；退化四边形求不出单应时回落到下面的 JS 采样实现。
   */
  function warpPerspective(src, quad, outW, outH) {
    if (CV) {
      try {
        var sm = cvMatOfCanvas(src);
        var sp = cvPtsOfQuad(quad);
        var dp = cvPtsOfQuad([[0, 0], [outW - 1, 0], [outW - 1, outH - 1], [0, outH - 1]]);
        var M = CV.getPerspectiveTransform(sp, dp);
        var om = new CV.Mat();
        CV.warpPerspective(sm, om, M, new CV.Size(outW, outH), CV.INTER_LINEAR, CV.BORDER_REPLICATE);
        var oc = cvCanvasOfMat(om);
        sm.delete(); sp.delete(); dp.delete(); M.delete(); om.delete();
        return Promise.resolve(oc);
      } catch (e) { /* 单应退化，走 JS 兜底 */ }
    }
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

  /**
   * 拉正后的纸面矩形复裁：四角检测吃进少量桌面（纸缘弯曲时直边四边形只能外切），
   * 拉正后纸面是轴对齐亮块，从四边向内扫"亮像素占比"直到连续两行/列达标即停。
   * 判据取"纸亮"一侧而非"边暗"，中灰木纹桌面在暗边判据下漏裁。
   * 仅在透视拉正成功时调用；探测在 probeSide 小图上做，裁框映射回全分辨率。
   */
  function trimToPaper(src, opts) {
    opts = opts || {};
    var none = { image: src, box: null, trimmed: false };
    var probe = scaleCanvas(src, CONFIG.probeSide);
    var gd = grayData(probe), g = gd.g, w = gd.w, h = gd.h;
    var paper = paperLevel(g, w, h);
    if (paper < 90) return none;
    var thr = clamp(Math.round(paper * (opts.paperRatio || CONFIG.paperBrightRatio)), 80, 215);
    var need = opts.paperNeed || CONFIG.paperBrightNeed;
    var cap = Math.max(1, Math.floor(Math.min(w, h) * (opts.maxFrac || CONFIG.paperTrimMaxFrac)));
    var brightRow = function (y) {
      var d = 0; for (var x = 0; x < w; x++) if (g[y * w + x] > thr) d++; return d / w;
    };
    var brightCol = function (x) {
      var d = 0; for (var y = 0; y < h; y++) if (g[y * w + x] > thr) d++; return d / h;
    };
    var scan = function (n, bright) {
      for (var i = 0; i < n; i++) if (bright(i) >= need && (i + 1 >= n || bright(i + 1) >= need)) return Math.min(i, cap);
      return Math.min(n, cap);
    };
    var top = scan(h, brightRow);
    var bot = scan(h, function (i) { return brightRow(h - 1 - i); });
    var lft = scan(w, brightCol);
    var rgt = scan(w, function (i) { return brightCol(w - 1 - i); });
    // 每边守卫：带区必须明显"不是纸"（比纸面中位暗 45% 以上，或暖色木纹），
    // 否则那是纸面自身的阴影带，硬扫"变亮"会切进内容（左侧竖排信息栏被吃过）。
    var px = probe.getContext('2d').getImageData(0, 0, w, h).data;
    var bandIsDesk = function (x0, y0, bw, bh) {
      if (bw <= 0 || bh <= 0) return false;
      var gs = 0, ss = 0, n = 0;
      for (var y = y0; y < y0 + bh; y += 2) for (var x = x0; x < x0 + bw; x += 2) {
        var i = (y * w + x) * 4, r = px[i], gg = px[i + 1], b = px[i + 2];
        gs += (77 * r + 150 * gg + 29 * b) >> 8;
        ss += Math.max(r, gg, b) - Math.min(r, gg, b);
        n++;
      }
      if (!n) return false;
      return gs / n < paper * 0.55 || ss / n > 18;
    };
    if (top && !bandIsDesk(0, 0, w, top)) top = 0;
    if (bot && !bandIsDesk(0, h - bot, w, bot)) bot = 0;
    if (lft && !bandIsDesk(0, 0, lft, h)) lft = 0;
    if (rgt && !bandIsDesk(w - rgt, 0, rgt, h)) rgt = 0;
    if (!top && !bot && !lft && !rgt) return none;
    var s = src.width / probe.width;
    var x = clamp(Math.round(lft * s), 0, src.width - 2);
    var y = clamp(Math.round(top * s), 0, src.height - 2);
    var cw = clamp(Math.round((w - lft - rgt) * s), 2, src.width - x);
    var ch = clamp(Math.round((h - top - bot) * s), 2, src.height - y);
    if (cw < src.width * 0.5 || ch < src.height * 0.5) return none;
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

  /**
   * 双页跨页拆分：在已拉正（轴对齐）的跨页图上找两页分界，切成左右（或上下）两半。
   * 判据优先级（对齐 ScanTailor）：中缝折痕阴影 → 中缝最大空白带 → 50% 兜底。
   * 返回 { cut, frac, method, first, second }，first/second 为裁出的两页画布。
   */
  function splitSpreadPages(src, opts) {
    opts = opts || {};
    var W = src.width, H = src.height;
    var s = Math.min(1, (opts.splitProbe || CONFIG.splitProbe) / Math.max(W, H));
    var pw = Math.max(2, Math.round(W * s)), ph = Math.max(2, Math.round(H * s));
    var pc = document.createElement('canvas');
    pc.width = pw; pc.height = ph;
    var pctx = pc.getContext('2d', { willReadFrequently: true });
    pctx.drawImage(src, 0, 0, pw, ph);
    var px = pctx.getImageData(0, 0, pw, ph).data;
    var horiz = pw >= ph;                 // 横版按列投影，竖版按行投影
    var n = horiz ? pw : ph, m = horiz ? ph : pw;
    var sums = new Float64Array(n), inks = new Float64Array(n);
    var vals = [];
    for (var a = 0; a < n; a++) {
      var g = 0, ink = 0;
      for (var b = 0; b < m; b++) {
        var i = ((horiz ? b : a) * pw + (horiz ? a : b)) * 4;
        var gray = (77 * px[i] + 150 * px[i + 1] + 29 * px[i + 2]) >> 8;
        g += gray; vals.push(gray);
      }
      sums[a] = g;
    }
    vals.sort(function (x, y) { return x - y; });
    var paper = vals[vals.length >> 1];
    var inkTh = paper * (opts.splitInkRatio || CONFIG.splitInkRatio);
    for (var a2 = 0; a2 < n; a2++) {
      var c = 0;
      for (var b2 = 0; b2 < m; b2++) {
        var i2 = ((horiz ? b2 : a2) * pw + (horiz ? a2 : b2)) * 4;
        if (((77 * px[i2] + 150 * px[i2 + 1] + 29 * px[i2 + 2]) >> 8) < inkTh) c++;
      }
      inks[a2] = c / m;
    }
    var band = opts.splitBand || CONFIG.splitBand;
    var lo = Math.max(1, Math.round(n * (0.5 - band))), hi = Math.min(n - 2, Math.round(n * (0.5 + band)));
    // 纸面基线：中缝带以外页身列的均灰中位数
    var outside = [];
    for (var a3 = 0; a3 < n; a3++) if (a3 < lo || a3 > hi) outside.push(sums[a3] / m);
    outside.sort(function (x, y) { return x - y; });
    var base = outside[outside.length >> 1] || paper;
    var cut = Math.round(n / 2), method = 'center';
    var mi = lo, mv = 1e9;
    for (var a4 = lo; a4 <= hi; a4++) if (sums[a4] / m < mv) { mv = sums[a4] / m; mi = a4; }
    if (mv < base * (opts.splitShadowRatio || CONFIG.splitShadowRatio)) {
      cut = mi; method = 'fold';
    } else {
      // 最大空白带：带内连续空白列（墨迹占比 < splitInkMax）取最长段中心
      var bestRun = 0, run = 0, runMid = -1;
      for (var a5 = lo; a5 <= hi; a5++) {
        if (inks[a5] < (opts.splitInkMax || CONFIG.splitInkMax)) { run++; if (run > bestRun) { bestRun = run; runMid = a5 - (run >> 1); } }
        else run = 0;
      }
      if (runMid >= 0 && bestRun >= Math.max(3, n * 0.008)) { cut = runMid; method = 'gap'; }
    }
    var cutPx = Math.min(Math.max(2, Math.round(cut / s)), (horiz ? W : H) - 2);
    function sub(x0, y0, w, h) {
      var c2 = document.createElement('canvas');
      c2.width = w; c2.height = h;
      c2.getContext('2d', { willReadFrequently: true }).drawImage(src, x0, y0, w, h, 0, 0, w, h);
      return c2;
    }
    var first = horiz ? sub(0, 0, cutPx, H) : sub(0, 0, W, cutPx);
    var second = horiz ? sub(cutPx, 0, W - cutPx, H) : sub(0, cutPx, W, H - cutPx);
    return {
      cut: cutPx, frac: +(cutPx / (horiz ? W : H)).toFixed(4),
      method: method, horiz: horiz, first: first, second: second
    };
  }

  // 拆分出的单页回补到目标幅面：给定页模板宽高比（w/h）则拉伸对齐，
  // 否则吸附标准纸幅；以页自身长边为准不放大，避免无谓插值
  function pageFrameCanvas(pg, aspect) {
    var pa = aspect > 0 ? aspect : snapPaperRatio(pg.width / pg.height);
    if (!pa) return pg;
    var tw, th;
    if (pa >= 1) { tw = pg.width; th = Math.round(pg.width / pa); }
    else { th = pg.height; tw = Math.round(pg.height * pa); }
    var c = document.createElement('canvas');
    c.width = tw; c.height = th;
    c.getContext('2d', { willReadFrequently: true }).drawImage(pg, 0, 0, tw, th);
    return c;
  }

  /* ---------------- 统一入口 ---------------- */

  /* ============ OSS-DocumentScanner DocumentDetector 移植（OpenCV.js） ============
   * 对照 cpp/src/DocumentDetector.cpp scanPoint/findSquares：medianBlur → 逐通道(R,G,B)
   * threshold+close+dilate → findSquares，再 Canny(t·f,2t·f) 扫描 t=60→10 → findSquares；
   * weight 从 3e6 递减（越早的通道/越低 canny 权重越高），排序因子 area+weight·(1−maxCos)，
   * 命中 maxCos<optimal 且 area>areaFactor 提前退出。borderSize=0（高拍仪纸面贴边）。
   * cv 由页面先加载 vendor/opencv/opencv.js 注入 window.cv（thenable），此处异步解析缓存。
   * Node 离线验证环境直接 require('@techstark/opencv-js')（同为 thenable），拿不到就退回纯 JS 路径。
   * 该 build（OpenCV.js 5.0.0）未编入 createCLAHE 与 createLineSegmentDetector，
   * 所以 CLAHE 增强与 LSD 线段检测仍走本模块的 JS 实现，其余阶段一律交给 OpenCV。 */
  var CV = null;
  var CV_PROMISE = (function () {
    function adopt(m) { if (m && m.Mat) CV = m; return CV; }
    function none() { return null; }
    if (global && global.cv) return Promise.resolve(global.cv).then(adopt, none);
    if (typeof require === 'function') {
      try { return Promise.resolve(require('@techstark/opencv-js')).then(adopt, none); }
      catch (e) { /* 无该包：纯 JS 路径 */ }
    }
    return Promise.resolve(null);
  })();

  function cvReady() { return CV_PROMISE; }

  /* ---------------- OpenCV 桥接 ----------------
   * matFromImageData 直接包 ImageData 字节，通道序保持 RGBA（切勿按 BGR 解读）。
   * 所有 Mat 用完必须 delete()，否则 WASM 堆会一路涨到崩。 */

  function cvMatOfCanvas(src) {
    var id = src.getContext('2d', { willReadFrequently: true })
      .getImageData(0, 0, src.width, src.height);
    return CV.matFromImageData(id);
  }

  function cvCanvasOfMat(mat) {
    var c = document.createElement('canvas');
    c.width = mat.cols; c.height = mat.rows;
    var ctx = c.getContext('2d', { willReadFrequently: true });
    var id = ctx.createImageData(mat.cols, mat.rows);
    id.data.set(mat.data);
    ctx.putImageData(id, 0, 0);
    return c;
  }

  function cvMatOfGray(g, w, h) {
    var m = new CV.Mat(h, w, CV.CV_8UC1);
    m.data.set(g);
    return m;
  }

  // 单通道 Mat -> Uint8Array（拷出，Mat 随后 delete）
  function cvGrayOfMat(mat) {
    var out = new Uint8Array(mat.rows * mat.cols);
    out.set(mat.data);
    return out;
  }

  function cvGrayCanvas(g, w, h) {
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var ctx = c.getContext('2d', { willReadFrequently: true });
    var d = ctx.createImageData(w, h);
    for (var p = 0, q = 0; p < g.length; p++, q += 4) {
      d.data[q] = g[p]; d.data[q + 1] = g[p]; d.data[q + 2] = g[p]; d.data[q + 3] = 255;
    }
    ctx.putImageData(d, 0, 0);
    return c;
  }

  // 4 个角点 -> CV_32FC2 的 4x1 Mat（getPerspectiveTransform 的入参格式）
  function cvPtsOfQuad(pts) {
    var buf = [];
    for (var i = 0; i < 4; i++) { buf.push(pts[i][0], pts[i][1]); }
    return CV.matFromArray(4, 1, CV.CV_32FC2, buf);
  }

  function cvConstMat(rows, cols, type, v) {
    return new CV.Mat(rows, cols, type, new CV.Scalar(v));
  }

  // 矩形局部最大核（膨胀即滑窗最大值），核大小取奇数
  function cvMaxKernel(k) {
    var n = Math.max(1, k | 0);
    if (!(n & 1)) n++;
    return CV.getStructuringElement(CV.MORPH_RECT, new CV.Size(n, n));
  }

  function angleOss(p1, p2, p0) {
    var dx1 = p1[0] - p0[0], dy1 = p1[1] - p0[1], dx2 = p2[0] - p0[0], dy2 = p2[1] - p0[1];
    return (dx1 * dx2 + dy1 * dy2) / Math.sqrt((dx1 * dx1 + dy1 * dy1) * (dx2 * dx2 + dy2 * dy2) + 1e-10);
  }
  function sortPointsOss(pts) {
    pts.sort(function (a, b) { return a[1] - b[1]; });
    var top = pts.slice(0, 2).sort(function (a, b) { return a[0] - b[0]; });
    var bot = pts.slice(2, 4).sort(function (a, b) { return b[0] - a[0]; });
    pts[0] = top[0]; pts[1] = top[1]; pts[2] = bot[0]; pts[3] = bot[1];
  }
  function polyArea(pts) {
    var s = 0;
    for (var i = 0; i < pts.length; i++) {
      var a = pts[i], b = pts[(i + 1) % pts.length];
      s += a[0] * b[1] - b[0] * a[1];
    }
    return s / 2;
  }

  function detectQuadOssds(src, opts) {
    opts = opts || {};
    if (!CV) return null;
    var w = src.width, h = src.height;
    var id = src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h);
    var mat = CV.matFromImageData(id);
    var thr = opts.dsResizeThreshold != null ? opts.dsResizeThreshold : CONFIG.dsResizeThreshold;
    var maxSide = Math.max(w, h), rs = 1, work = mat;
    if (thr > 0 && maxSide > thr) {
      rs = maxSide / thr;
      var nw = Math.max(1, Math.floor(w / rs)), nh = Math.max(1, Math.floor(h / rs));
      var rz = new CV.Mat();
      CV.resize(mat, rz, new CV.Size(nw, nh), 0, 0, CV.INTER_AREA);
      work = rz; mat.delete();
    }
    var W = work.cols, H = work.rows;
    var bl = new CV.Mat();
    var mb = opts.dsMedianBlur != null ? opts.dsMedianBlur : CONFIG.dsMedianBlur;
    if (mb > 0) CV.medianBlur(work, bl, mb); else work.copyTo(bl);
    var bytes = bl.data;
    var morphK = CV.getStructuringElement(CV.MORPH_RECT, new CV.Size(4, 4));
    var dilK = CV.getStructuringElement(CV.MORPH_RECT, new CV.Size(3, 3));
    var maxCosOpt = opts.dsMaxCosine != null ? opts.dsMaxCosine : CONFIG.dsMaxCosine;
    var optCos = opts.dsOptimalMaxCosine != null ? opts.dsOptimalMaxCosine : CONFIG.dsOptimalMaxCosine;
    var areaFac = opts.dsAreaFactor != null ? opts.dsAreaFactor : CONFIG.dsAreaFactor;
    var minFac = opts.dsAreaMinFactor != null ? opts.dsAreaMinFactor : CONFIG.dsAreaMinFactor;
    var eps = opts.dsApproxEps != null ? opts.dsApproxEps : CONFIG.dsApproxEps;
    var cf = opts.dsCannyFactor != null ? opts.dsCannyFactor : CONFIG.dsCannyFactor;
    var threshV = opts.dsThresh != null ? opts.dsThresh : CONFIG.dsThresh;
    var squares = [], weight = 3000000;

    function findSquares(bin, wt) {
      var contours = new CV.MatVector(), hier = new CV.Mat();
      CV.findContours(bin, contours, hier, CV.RETR_TREE, CV.CHAIN_APPROX_SIMPLE);
      var cs = [], areas = [];
      for (var i = 0; i < contours.size(); i++) { var c = contours.get(i); cs.push(c); areas.push(CV.contourArea(c)); }
      var idx = areas.map(function (a, ii) { return ii; }).sort(function (a, b) { return areas[b] - areas[a]; });
      var maxAllowed = W * H * 0.92, minArea = W * H * minFac;
      for (var k = 0; k < idx.length; k++) {
        var cc = cs[idx[k]], area = areas[idx[k]];
        var arc = CV.arcLength(cc, true);
        if (arc < 100 || area < minArea || area >= maxAllowed) continue;
        var ap = new CV.Mat();
        CV.approxPolyDP(cc, ap, arc * eps, true);
        if (ap.rows === 4 && CV.isContourConvex(ap)) {
          var pts = [];
          for (var q = 0; q < 4; q++) pts.push([ap.data32S[q * 2], ap.data32S[q * 2 + 1]]);
          var mc = 0;
          for (var j = 2; j < 6; j++) { var vv = Math.abs(angleOss(pts[j % 4], pts[j - 2], pts[(j - 1) % 4])); if (vv > mc) mc = vv; }
          if (mc < maxCosOpt) squares.push({ pts: pts, area: area, maxCos: mc, weight: wt });
        }
        ap.delete();
      }
      for (var d2 = 0; d2 < cs.length; d2++) cs[d2].delete();
      contours.delete(); hier.delete();
    }
    function topGood() {
      if (!squares.length) return false;
      squares.sort(function (a, b) { return (b.area + b.weight * (1 - b.maxCos)) - (a.area + a.weight * (1 - a.maxCos)); });
      var t = squares[0];
      return t.maxCos < optCos && t.area > W * H * areaFac;
    }

    var done = false;
    for (var chn = 0; chn < 3 && !done; chn++) {
      var chm = new CV.Mat(H, W, CV.CV_8UC1);
      for (var pi = 0; pi < W * H; pi++) chm.data[pi] = bytes[pi * 4 + chn];
      var th = new CV.Mat(); CV.threshold(chm, th, threshV, 256, CV.THRESH_BINARY);
      var cl = new CV.Mat(); CV.morphologyEx(th, cl, CV.MORPH_CLOSE, morphK);
      var dl = new CV.Mat(); CV.dilate(cl, dl, dilK);
      findSquares(dl, weight--);
      th.delete(); cl.delete(); dl.delete();
      if (topGood()) { done = true; }
      else {
        var t = 60;
        while (t >= 10 && !done) {
          var can = new CV.Mat(); CV.Canny(chm, can, t * cf, 2 * t * cf);
          var cd = new CV.Mat(); CV.dilate(can, cd, dilK);
          findSquares(cd, weight--);
          can.delete(); cd.delete();
          if (topGood()) done = true;
          t -= 10;
        }
      }
      chm.delete();
    }
    bl.delete(); work.delete(); morphK.delete(); dilK.delete();
    if (!squares.length) return null;
    squares.sort(function (a, b) { return (b.area + b.weight * (1 - b.maxCos)) - (a.area + a.weight * (1 - a.maxCos)); });
    var quad = squares[0].pts.map(function (p) { return [p[0] * rs, p[1] * rs]; });
    sortPointsOss(quad);
    if (Math.abs(polyArea(quad)) < w * h * (opts.minQuadAreaRatio != null ? opts.minQuadAreaRatio : CONFIG.minQuadAreaRatio)) return null;
    return { quad: quad, scale: 1, method: 'ossds', coarse: null };
  }

  /* 今日技术方案（OpenCV-Document-Scanner 重构版）的角点检测：
   * GaussianBlur → Otsu → 7×7 闭运算×2 → RETR_EXTERNAL 取面积前 5 的轮廓 → minAreaRect 四角。
   * 面积不足 minQuadAreaRatio 直接判 null（高拍仪铺满取景时轮廓法会选中卷内作答框，
   * 这条闸门是真机标定的，不做"留边兜底"，以免把未矫正照片硬套成模板幅面）。 */
  function detectQuadByDocScan(src, opts) {
    if (!CV) return null;
    opts = opts || {};
    var w = src.width, h = src.height;
    var id = src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h);
    var mat = CV.matFromImageData(id);
    var thr = opts.dsResizeThreshold != null ? opts.dsResizeThreshold : CONFIG.dsResizeThreshold;
    var maxSide = Math.max(w, h), rs = 1, work = mat;
    if (thr > 0 && maxSide > thr) {
      rs = maxSide / thr;
      var rz = new CV.Mat();
      CV.resize(mat, rz, new CV.Size(Math.max(1, Math.floor(w / rs)), Math.max(1, Math.floor(h / rs))), 0, 0, CV.INTER_AREA);
      work = rz;
    }
    var W = work.cols, H = work.rows;
    var gray = new CV.Mat(), bl = new CV.Mat(), th = new CV.Mat(), closed = new CV.Mat();
    CV.cvtColor(work, gray, CV.COLOR_RGBA2GRAY);
    CV.GaussianBlur(gray, bl, new CV.Size(5, 5), 0);
    CV.threshold(bl, th, 0, 255, CV.THRESH_BINARY + CV.THRESH_OTSU);
    var k7 = CV.getStructuringElement(CV.MORPH_RECT, new CV.Size(7, 7));
    CV.morphologyEx(th, closed, CV.MORPH_CLOSE, k7, new CV.Point(-1, -1), 2);

    var contours = new CV.MatVector(), hier = new CV.Mat();
    CV.findContours(closed, contours, hier, CV.RETR_EXTERNAL, CV.CHAIN_APPROX_SIMPLE);
    var cs = [], areas = [], order = [];
    for (var i = 0; i < contours.size(); i++) { var cc = contours.get(i); cs.push(cc); areas.push(CV.contourArea(cc)); order.push(i); }
    order.sort(function (a, b) { return areas[b] - areas[a]; });
    var minArea = W * H * (opts.docAreaMinFactor != null ? opts.docAreaMinFactor : CONFIG.docAreaMinFactor);
    var quad = null;
    for (var j = 0; j < order.length && j < 5; j++) {
      if (areas[order[j]] < minArea) continue;
      var rect = CV.boxPoints(CV.minAreaRect(cs[order[j]]));
      quad = [];
      // 浏览器 vendor build 的 boxPoints 返回 [{x,y}] 数组，Node @techstark 包返回 Mat，两种形状都兼容
      if (Array.isArray(rect)) {
        for (var q = 0; q < 4; q++) quad.push([rect[q].x, rect[q].y]);
      } else {
        var bd = rect.data32F || rect.data;
        for (var q = 0; q < 4; q++) quad.push([bd[q * 2], bd[q * 2 + 1]]);
        rect.delete();
      }
      break;
    }
    for (var d = 0; d < cs.length; d++) cs[d].delete();
    contours.delete(); hier.delete(); closed.delete(); k7.delete();
    th.delete(); bl.delete(); gray.delete();
    if (work !== mat) work.delete();
    mat.delete();
    if (!quad) return null;
    quad = quad.map(function (p) { return [p[0] * rs, p[1] * rs]; });
    sortPointsOss(quad);
    if (Math.abs(polyArea(quad)) < w * h * (opts.minQuadAreaRatio != null ? opts.minQuadAreaRatio : CONFIG.minQuadAreaRatio)) return null;
    return { quad: quad, scale: 1, method: 'docscan', coarse: null };
  }

  // 四角检测器优先级：OpenCV 两条（OSS-DS 多通道 Canny 穷举 → Otsu+闭运算+minAreaRect），
  // 未命中或没有 OpenCV 时回落纯 JS 的两阶段检测（轮廓 → Hough）。opts.detector 可钉死某一条。
  function detectQuadAuto(src, opts) {
    opts = opts || {};
    if (opts.detector !== 'js' && CV) {
      var found;
      if (opts.detector === 'docscan') found = detectQuadByDocScan(src, opts);
      else if (opts.detector === 'ossds') found = detectQuadOssds(src, opts);
      else found = detectQuadOssds(src, opts) || detectQuadByDocScan(src, opts);
      if (found) return found;
    }
    return detectPaperQuad(src);
  }

  // 提白/清纸阶段切换：默认走 OSS-DS cleanColorCanvas；opts.clean===false 回退旧 whitenCanvas（供调参对比）
  function cleanStage(cv, opts) {
    return (opts && opts.clean === false) ? whitenCanvas(cv, opts) : cleanColorCanvas(cv, opts);
  }

  // 凸四边形 IoU（Sutherland–Hodgman 裁剪），用于判定全分辨率细化结果与取景边界是否同一区域
  function quadIoU(pa, pb) {
    function sa(p) { var s = 0; for (var i = 0; i < p.length; i++) { var a = p[i], b = p[(i + 1) % p.length]; s += a[0] * b[1] - b[0] * a[1]; } return s / 2; }
    function norm(p) { var q = p.map(function (x) { return [x[0], x[1]]; }); return sa(q) < 0 ? q.reverse() : q; }
    var A = norm(pa), B = norm(pb), out = A;
    for (var i = 0; i < B.length && out.length; i++) {
      var a = B[i], b = B[(i + 1) % B.length], input = out; out = [];
      var cp = function (R) { return (b[0] - a[0]) * (R[1] - a[1]) - (b[1] - a[1]) * (R[0] - a[0]); };
      for (var j = 0; j < input.length; j++) {
        var P = input[j], Q = input[(j + 1) % input.length];
        var Pin = cp(P) >= 0, Qin = cp(Q) >= 0;
        if (Pin) out.push(P);
        if (Pin !== Qin) {
          var t = cp(P) / (cp(P) - cp(Q));
          out.push([P[0] + t * (Q[0] - P[0]), P[1] + t * (Q[1] - P[1])]);
        }
      }
    }
    var inter = Math.abs(sa(out));
    var union = Math.abs(sa(A)) + Math.abs(sa(B)) - inter;
    return union > 0 ? inter / union : 0;
  }

  // 纸缘吸附：检测框受纸缘阴影与桌面暗带影响系统性偏松（右/下富余）。
  // 沿每条边法线采明暗剖面，把边线平移到"暗→亮"跳变处，各边取中位数偏移。
  function snapQuadEdges(cv, quad, opts) {
    opts = opts || {};
    if (opts.quadSnap === false || !quad || quad.length !== 4) return quad;
    var w = cv.width, h = cv.height;
    var img;
    try { img = cv.getContext('2d').getImageData(0, 0, w, h).data; } catch (e) { return quad; }
    function lum(x, y) {
      x = clamp(Math.round(x), 0, w - 1); y = clamp(Math.round(y), 0, h - 1);
      var i = (y * w + x) * 4; return (77 * img[i] + 150 * img[i + 1] + 29 * img[i + 2]) >> 8;
    }
    var n = quad.length, cx = 0, cy = 0;
    for (var k = 0; k < n; k++) { cx += quad[k][0] / n; cy += quad[k][1] / n; }
    // 纸面亮度基准：四边形中心附近采样中位
    var lv = [];
    for (var sy = 0; sy < 5; sy++) for (var sx = 0; sx < 5; sx++) lv.push(lum(cx + (sx - 2) * w * 0.03, cy + (sy - 2) * h * 0.03));
    lv.sort(function (a, b) { return a - b; });
    var paper = lv[lv.length >> 1];
    if (paper < 90) return quad;
    var search = clamp(Math.round(Math.max(w, h) * (opts.quadSnapRange || 0.045)), 12, 200);
    var thr = Math.round(paper * (opts.quadSnapThr || 0.7));
    var shifts = [], normals = [];
    for (var i = 0; i < n; i++) {
      var A = quad[i], B = quad[(i + 1) % n];
      var dx = B[0] - A[0], dy = B[1] - A[1], len = Math.sqrt(dx * dx + dy * dy);
      if (len < 10) { shifts.push(0); normals.push([0, 0]); continue; }
      var nx = -dy / len, ny = dx / len;
      if ((cx - A[0]) * nx + (cy - A[1]) * ny < 0) { nx = -nx; ny = -ny; }
      var offs = [];
      for (var t = 0.08; t <= 0.921; t += 0.08) {
        var px = A[0] + dx * t, py = A[1] + dy * t, prof = [];
        for (var o = -search; o <= search; o += 2) prof.push(lum(px + nx * o, py + ny * o));
        if (prof[prof.length - 1] < thr) continue;
        // 由外向内找首个"连续亮"起点即纸缘。旧版从纸内向外退会把装订线虚线、
        // 竖排学生字这类纸内墨迹当成纸缘向内吸，框已贴缘时直接裁掉内容
        var brightRun = 0, hit = -1;
        for (var j = 1; j < prof.length; j++) {
          if (prof[j] >= thr) { brightRun++; if (brightRun >= 3) { hit = j - 2; break; } } else brightRun = 0;
        }
        if (hit >= 0) { offs.push(hit * 2 - search); continue; }
        // 亮桌面（灰度高于阈值）时改找向内最陡的"外暗内亮"台阶，仍只许向内；
        // 并要求台阶外侧暗面持续到框外缘，墨迹笔画边缘外侧仍是纸面不会误吸
        var bg = 0, bgAt = 0, bgLo = 0;
        for (var j2 = 4; j2 < prof.length - 4; j2++) {
          if (j2 * 2 - search < 0) continue; // 只向内侧找台阶
          var lo = (prof[j2 - 4] + prof[j2 - 3] + prof[j2 - 2]) / 3;
          var hi = (prof[j2 + 2] + prof[j2 + 3] + prof[j2 + 4]) / 3;
          if (hi - lo > bg) { bg = hi - lo; bgAt = j2 * 2 - search; bgLo = lo; }
        }
        if (bg >= 16) {
          var idx = Math.round((bgAt + search) / 2) - 3, outSum = 0;
          for (var j3 = 0; j3 < idx; j3++) outSum += prof[j3];
          var outMean = idx > 0 ? outSum / idx : 0;
          if (outMean <= bgLo + 30) offs.push(bgAt);
        }
      }
      var s = 0;
      if (offs.length >= 4) { offs.sort(function (a, b) { return a - b; }); s = offs[offs.length >> 1]; }
      // 只许向内收紧：向外扩会把边推到阴影外的桌面边界上，反而更松
      shifts.push(clamp(s, 0, search)); normals.push([nx, ny]);
    }
    var out = [];
    for (var i2 = 0; i2 < n; i2++) {
      // 角点 = 相邻两条"已平移边线"的交点（取平均会让被吸附的边只走一半）
      var e0 = (i2 - 1 + n) % n, e1 = i2;
      var A0 = quad[e0], B0 = quad[(e0 + 1) % n];
      var A1 = quad[e1], B1 = quad[(e1 + 1) % n];
      var p0 = [A0[0] + normals[e0][0] * shifts[e0], A0[1] + normals[e0][1] * shifts[e0]];
      var p1 = [A1[0] + normals[e1][0] * shifts[e1], A1[1] + normals[e1][1] * shifts[e1]];
      var d0 = [B0[0] - A0[0], B0[1] - A0[1]];
      var d1 = [B1[0] - A1[0], B1[1] - A1[1]];
      var cr = d0[0] * d1[1] - d0[1] * d1[0];
      if (Math.abs(cr) < 1e-6) { out.push([(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2]); continue; }
      var tt = ((p1[0] - p0[0]) * d1[1] - (p1[1] - p0[1]) * d1[0]) / cr;
      out.push([p0[0] + tt * d0[0], p0[1] + tt * d0[1]]);
    }
    // 安全阀：吸附后面积只允许在 0.45~1.25 倍之间，异常时保持原框
    var a0 = Math.abs(polyArea(quad)), a1 = Math.abs(polyArea(out));
    if (!a0 || a1 < a0 * 0.45 || a1 > a0 * 1.25) return quad;
    return out;
  }

  function prepare(dataUrl, opts) {
    opts = opts || {};
    var bgPromise = opts.templateBg ? canvasFromDataUrl(opts.templateBg) : Promise.resolve(null);
    // OpenCV 就绪后再开工：否则首张照片会静默走纯 JS 路径，两条链的结果不可比
    return cvReady().then(function () { return canvasFromDataUrl(dataUrl); }).then(function (original) {
      var src = scaleCanvas(original, opts.maxSide || CONFIG.sourceMaxSide);
      var result = { angle: 0, perspective: false, quad: null, method: null, trim: null, binar: null };

      function tailOf(cv, resObj) {
        if (opts.shadow !== false) cv = removeShadow(cv, opts);

        // CLAHE 会把纸纹噪声一并放大，二值化必须吃增强前的灰度，阈值才稳
        var raw = cv;
        if (opts.enhance) cv = enhanceCanvas(cv, opts);
        // 色阶微调只作用于展示图，不进二值化阈值链
        if (opts.lvWhite || opts.lvInk) cv = colorLevelsCanvas(cv, opts);
        // 出图一律 PNG 无损：JPEG 会在增强后的灰度上再压一轮，块效应直接污染 OCR 与涂卡阈值
        resObj.image = cv.toDataURL('image/png');
        resObj.width = cv.width;
        resObj.height = cv.height;
        // 二值化只额外产出一张纯黑白图：客观题（涂卡）用干净的二值切图，
        // 主观题仍用增强灰度图，避免手写铅笔淡痕被阈值吃掉。
        if (opts.binarize) {
          var bi = binarizeCanvas(raw, opts);
          resObj.binar = bi.canvas.toDataURL('image/png');
          resObj.binarMethod = bi.method;
          resObj.binarRadius = bi.radius;
        }
        return resObj;
      }

      function enhanceAndOutput() {
        // 去阴影（默认开启，opts.shadow=false 显式关闭）：局部最大背景除法把
        // 阴影区抬亮到全局白，后续增强与二值化都吃均匀化后的灰度
        return tailOf(src, result);
      }

      function finish() {
        if (opts.deskew && !result.perspective) {
          result.angle = detectTilt(src);
          if (result.angle) src = rotateCanvas(src, result.angle);
        }
        if (opts.trim !== false) {
          // 拉正成功时纸面已轴对齐，按"纸亮轮廓"复裁桌面残边；拉正失败仍走黑边判据兜底
          var tr = result.perspective ? trimToPaper(src, opts) : trimBlackBorder(src, opts);
          if (tr.trimmed) {
            result.trim = tr.box;
            // 模板区域是归一化坐标，裁切不能改变画幅比例，否则整张卡的坐标会被拉伸错位
            if (result.perspective && result.size) {
              var back = document.createElement('canvas');
              if (opts.aspect) {
                back.width = result.size.width; back.height = result.size.height;
              } else {
                // 无模板基准时按纸张真实尺寸出图：裁出的纸面矩形吸附到标准纸幅比例，
                // 内容等比铺满应有幅面，不再拉回四角外切框的旧画幅
                var pa = snapPaperRatio(tr.image.width / tr.image.height) || (tr.image.width / tr.image.height);
                var outMax = opts.maxSide || CONFIG.sourceMaxSide;
                if (pa >= 1) { back.width = outMax; back.height = Math.round(outMax / pa); }
                else { back.height = outMax; back.width = Math.round(outMax * pa); }
                result.size = { width: back.width, height: back.height };
              }
              back.getContext('2d').drawImage(tr.image, 0, 0, back.width, back.height);
              src = back;
            } else {
              src = tr.image;
            }
          }
        }
        // 双页拆分：在提白之前切页，折缝阴影还在，切完每页各自走提白→配准→增强→二值化
        if (opts.split && result.perspective && result.size) {
          var sp = splitSpreadPages(src, opts);
          if (sp) {
            result.split = { cut: sp.cut, frac: sp.frac, method: sp.method, horiz: sp.horiz };
            var pageBgs = opts.templateBgPages || [];
            var pageAspects = opts.pageAspects || [];
            return Promise.all([sp.first, sp.second].map(function (pg, i) {
              var frame = pageFrameCanvas(pg, pageAspects[i]);
              if (opts.whiten !== false) frame = cleanStage(frame, opts);
              var pr = { pageIndex: i };
              var bgP = pageBgs[i] ? canvasFromDataUrl(pageBgs[i]) : Promise.resolve(null);
              return bgP.then(function (bg) {
                if (bg) {
                  var reg = registerToTemplate(frame, bg, opts);
                  pr.reg = { dx: reg.dx, dy: reg.dy, deg: reg.deg, s: reg.s, score: +reg.score.toFixed(4) };
                  if (reg.score >= (opts.regMinScore || CONFIG.regMinScore)) {
                    frame = applyRegistration(frame, reg, frame.width, frame.height);
                    pr.registered = true;
                  }
                }
                return tailOf(frame, pr);
              });
            })).then(function (pages) {
              result.pages = pages;
              if (opts.whiten !== false) src = cleanStage(src, opts);
              return enhanceAndOutput();
            });
          }
        }
        // 扫描提白：除背景把纸面钉成均匀白，配准与二值化都吃提白后的图
        if (opts.whiten !== false) src = cleanStage(src, opts);
        // 有模板背景图时，先把实拍拉回模板坐标系，再增强/二值化，
        // 这样灰度图和二值图共用同一套归一化区域坐标，切图不会错行。
        if (!opts.templateBg || !result.perspective) return enhanceAndOutput();
        return bgPromise.then(function (bg) {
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
        return bgPromise.then(function (bg) {
          // opts.quadSize 声明 quad 所在的像素空间（如相机全分辨率取景帧）；
          // prepare 已把原图降到 sourceMaxSide，不换算会把边界整体放大裁进桌面
          var found = (opts.quad && opts.quad.length === 4)
            ? (function () {
                var qsx = (opts.quadSize && opts.quadSize.w) ? src.width / opts.quadSize.w : 1;
                var qsy = (opts.quadSize && opts.quadSize.h) ? src.height / opts.quadSize.h : 1;
                var mapped = opts.quad.map(function (p) { return [p[0] * qsx, p[1] * qsy]; });
                var out = { quad: mapped, scale: 1, method: 'manual', coarse: null };
                result.stages = { mapped: mapped, ref: null, refIoU: 0, snapped: null };
                // 取景边界来自 ~700px 小帧但已做过纸缘吸附；全分辨率重检只在
                // 吸附后仍与取景框高度一致时才采纳，否则以用户看到的取景框为准
                if (opts.quadRefine === true) {
                  var det = detectQuadAuto(src, opts);
                  if (det && det.quad && det.quad.length === 4) {
                    var ref = det.quad.map(function (p) { return [p[0] * (det.scale || 1), p[1] * (det.scale || 1)]; });
                    ref = snapQuadEdges(src, ref, opts);
                    if (quadIoU(ref, mapped) >= 0.8) { out.quad = ref; out.method = 'manual+refine'; }
                    result.stages.ref = ref; result.stages.refIoU = +quadIoU(ref, mapped).toFixed(3);
                  }
                }
                out.quad = snapQuadEdges(src, out.quad, opts);
                // 全分辨率吸附若与取景框差异过大（吸附失败/跑偏），回退到用户看到的取景框边界
                if (quadIoU(out.quad, mapped) < 0.8) { out.quad = mapped; out.method = 'manual'; }
                result.stages.snapped = out.quad;
                return out;
              })()
            : (function () {
                var f = detectQuadAuto(src, opts);
                if (f && f.quad && f.quad.length === 4) {
                  var sc = f.scale || 1;
                  var snapped = snapQuadEdges(src, f.quad.map(function (p) { return [p[0] * sc, p[1] * sc]; }), opts);
                  f.quad = snapped.map(function (p) { return [p[0] / sc, p[1] / sc]; });
                  result.stages = { mapped: null, ref: null, refIoU: 0, snapped: snapped };
                }
                return f;
              })();
          if (!found) return finish();
          var q = found.quad.map(function (p) { return [p[0] * found.scale, p[1] * found.scale]; });
          var orientP = (bg && opts.orient !== false)
            ? orientQuadScore(src, q, bg, opts)
            : Promise.resolve({ rot: 0, score: 0 });
          return orientP.then(function (ob) {
            var minScore = opts.orientMinScore || CONFIG.orientMinScore;
            var minGain = opts.orientMinGain || CONFIG.orientMinGain;
            var rot = (ob.score >= minScore && (ob.rot === 0 || ob.score - ob.base >= minGain)) ? ob.rot : 0;
            result.orientScore = +ob.score.toFixed(4);
            if (rot) result.orient = rot * 90;
            var qr = rot ? [q[rot % 4], q[(rot + 1) % 4], q[(rot + 2) % 4], q[(rot + 3) % 4]] : q;
            var size = outputSize(qr, opts.aspect, opts.maxSide);
            if (size.width < 100 || size.height < 100) return finish();
            return warpPerspective(src, qr, size.width, size.height).then(function (image) {
              src = image;
              result.perspective = true;
              result.quad = qr;
              result.method = found.method;
              result.size = size;
              // 纸缘裁切留档：清纸/配准/增强之前的拉正纸面原貌
              if (opts.keepCrop) result.crop = image.toDataURL('image/png');
              return finish();
            });
          });
        });
      }
      return finish();
    });
  }

  global.YsnpImagePreprocess = {
    VERSION: '20261229a',
    CONFIG: CONFIG,
    prepare: prepare,
    cvReady: cvReady,
    hasCv: function () { return !!CV; },
    detectQuadAuto: detectQuadAuto,
    snapQuadEdges: snapQuadEdges,
    quadIoU: quadIoU,
    detectQuadByDocScan: detectQuadByDocScan,
    perspectiveCorrect: perspectiveCorrect,
    detectPaperQuad: detectPaperQuad,
    detectQuadOssds: detectQuadOssds,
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
    whitenCanvas: whitenCanvas,
    colorLevelsCanvas: colorLevelsCanvas,
    cleanColorCanvas: cleanColorCanvas,
    cleanStage: cleanStage,
    rotateCanvas90: rotateCanvas90,
    orientQuadScore: orientQuadScore,
    backgroundOf: backgroundOf,
    trimBlackBorder: trimBlackBorder,
    trimToPaper: trimToPaper,
    registerToTemplate: registerToTemplate,
    applyRegistration: applyRegistration,
    splitSpreadPages: splitSpreadPages,
    pageFrameCanvas: pageFrameCanvas,
    edgeMaskOf: edgeMaskOf,
    dilateMask: dilateMask,
    shiftedIoU: shiftedIoU,
    drawPose: drawPose,
    contentBox: contentBox,
    paperLevel: paperLevel,
    edgeScan: edgeScan,
    outputSize: outputSize,
    snapPaperRatio: snapPaperRatio,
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
