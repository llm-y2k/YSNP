const fs = require('fs');
const SERVER = 'http://127.0.0.1:8118/v1';
const MODEL = 'PaddleOCR-VL-1.8-0.9B';

const files = process.argv.slice(2);

async function ocr(file, prompt) {
  const buf = fs.readFileSync(file);
  const ext = file.toLowerCase().endsWith('.png') ? 'png' : 'jpeg';
  const payload = {
    model: MODEL,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:image/${ext};base64,` + buf.toString('base64') } },
      ],
    }],
    temperature: 0,
    max_tokens: 1024,
  };
  const t0 = Date.now();
  const resp = await fetch(SERVER + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) throw new Error('HTTP ' + resp.status + ' ' + (await resp.text()).slice(0, 200));
  const json = await resp.json();
  return { ms: Date.now() - t0, usage: json.usage, text: json.choices[0].message.content };
}

(async () => {
  for (const f of files) {
    console.log('\n===== ' + f.split(/[\\/]/).pop() + ' =====');
    try {
      const r = await ocr(f, '识别图片中的所有文字，保持原有排版，用 Markdown 格式输出。只输出文字本身，不要解释。');
      console.log('耗时 ' + (r.ms / 1000).toFixed(1) + 's, tokens ' + (r.usage ? r.usage.completion_tokens : '?'));
      console.log(r.text);
    } catch (e) {
      console.log('失败: ' + e.message);
    }
  }
})();
