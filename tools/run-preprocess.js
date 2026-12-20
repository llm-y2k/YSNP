/* 服务端运行 image-preprocess.js：修复 Image 桩 */
const fs = require('fs');
const vm = require('vm');

const rgb = fs.readFileSync('.tmp/original.rgb');
const W = 1706, H = 1280;
const rgba = Buffer.alloc(W * H * 4);
for (let i = 0, p = 0; i < rgb.length; i += 4, p++) {
  rgba[p * 4] = rgb[i]; rgba[p * 4 + 1] = rgb[i + 1]; rgba[p * 4 + 2] = rgb[i + 2]; rgba[p * 4 + 3] = 255;
}

function makeCanvas(w, h) {
  const c = {
    width: w, height: h,
    _data: new Uint8ClampedArray(w * h * 4),
    _whiteFill: true,
    getContext() {
      const ctx = {
        fillStyle: '',
        fillRect() {
          if (this.canvas._whiteFill === false) return;
          const d = this.canvas._data;
          for (let i = 0; i < d.length; i += 4) { d[i] = 255; d[i + 1] = 255; d[i + 2] = 255; d[i + 3] = 255; }
        },
        drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh) {
          const n = arguments.length;
          if (n === 1) { sx = 0; sy = 0; sw = img.width; sh = img.height; }
          const c = this.canvas;
          const d = c._data, id = img._data;
          const iw = img.width;
          for (let y = 0; y < sh; y++) {
            const syy = sy + y;
            if (syy < 0 || syy >= img.height) continue;
            for (let x = 0; x < sw; x++) {
              const sxx = sx + x;
              if (sxx < 0 || sxx >= iw) continue;
              const si = (syy * iw + sxx) * 4;
              const di = ((dy + y) * dw + (dx + x)) * 4;
              d[di] = id[si]; d[di + 1] = id[si + 1]; d[di + 2] = id[si + 2]; d[di + 3] = 255;
            }
          }
        },
        createImageData(width, height) {
          return { data: new Uint8ClampedArray(width * height * 4), width, height };
        },
        save() {},
        restore() {},
        translate(x, y) {},
        rotate(angle) {},
        getImageData() {
          return {
            data: this.canvas._data,
            width: this.canvas.width, height: this.canvas.height
          };
        },
        putImageData(imgData) {
          const d = this.canvas._data;
          for (let i = 0; i < d.length; i++) d[i] = imgData.data[i];
        }
      };
      ctx.canvas = this;
      return ctx;
    },
    toDataURL() {
      return 'data:image/png;base64,' + Buffer.from(this._data).toString('base64');
    }
  };
  return c;
}

const sandbox = {
  setTimeout,
  Math,
  Uint8Array, Uint32Array, Int32Array, Float32Array, Float64Array, Uint8ClampedArray,
  document: {
    createElement(tag) {
      if (tag === 'canvas') return makeCanvas(0, 0);
      return {};
    }
  },
  Image: class {
    constructor() {
      this.width = W; this.height = H; this.naturalWidth = W; this.naturalHeight = H;
      this._data = rgba;
    }
    set src(v) {
      this._data = Buffer.from(v.split(',')[1], 'base64');
      if (typeof this.onload === 'function') setTimeout(() => this.onload(), 0);
    }
  },
  console
};
sandbox.window = {};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync('prototype/image-preprocess.js', 'utf8'), sandbox);
const M = sandbox.window.YsnpImagePreprocess;

(async () => {
  const dataUrl = 'data:image/png;base64,' + Buffer.from(rgba).toString('base64');
  const result = await M.prepare(dataUrl, {
    perspective: true,
    deskew: true,
    enhance: true,
    aspect: 210 / 297
  });

  console.log('RESULT:', JSON.stringify({
    angle: result.angle,
    perspective: result.perspective,
    method: result.method,
    width: result.width,
    height: result.height,
    imageLength: result.image.length
  }));

  const b64 = result.image.split(',')[1];
  const buf = Buffer.from(b64, 'base64');
  const rgbOut = Buffer.alloc(result.width * result.height * 3);
  for (let i = 0, p = 0; i < buf.length; i += 4, p++) {
    rgbOut[p * 3] = buf[i]; rgbOut[p * 3 + 1] = buf[i + 1]; rgbOut[p * 3 + 2] = buf[i + 2];
  }
  fs.writeFileSync('.tmp/processed.rgb', rgbOut);
  console.log('processed.rgb written:', result.width, 'x', result.height);
})().catch(err => { console.error('ERROR:', err); process.exit(1); });
