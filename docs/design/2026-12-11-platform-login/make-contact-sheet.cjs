#!/usr/bin/env node
/* 生成 contact-sheet.html：把 shots/ 里 41 张截图排成缩略拼版（浅 / 深两栏，每张下标注屏号与尺寸）。
   用法：node make-contact-sheet.js
   然后用无头 Chrome 截 contact-sheet.png（见 shots.sh / README）。 */
const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const SHOTS = path.join(DIR, 'shots');

const NAMES = {
  '01': '登录 · 首启态',
  '02': '登录 · 常驻态',
  '03': '登录 · 五种错误态',
  '04': '115 · 客户端版本过低',
  '05': '知识库 · 已登录',
  '06': '知识库 · 未登录',
  '07': '知识库 · 112 降级',
  '08': '招标雷达 · 有服务',
  '09': '招标雷达 · 未提供能力',
  '10': '标书写作 · 未登录',
  '11': '账号抽屉 · 已连接',
  '12': '知识库 · 旧连接过渡',
  '13': '平台不支持登录 · 有旧连接',
  '14': '平台不支持登录 · 无旧连接',
};

const files = fs.readdirSync(SHOTS).filter((f) => f.endsWith('.png')).sort();
const groups = { light: { '1440': [], '1024': [] }, dark: { '1440': [], '1024': [] } };

for (const f of files) {
  const m = /^(\d+)-.+__(\d+)-(light|dark)\.png$/.exec(f);
  if (!m) throw new Error('unexpected shot name: ' + f);
  const [, no, width, theme] = m;
  groups[theme][width].push({ no, width, file: f, name: NAMES[no] || '' });
}

const thumb = (s) => {
  const label = `${s.no} · ${s.name}`;
  return `      <figure class="thumb">
        <img src="shots/${s.file}" alt="${label} ${s.width}×900" loading="eager">
        <figcaption><span class="no">${s.no}</span><span class="nm">${s.name}</span><span class="sz">${s.width}×900</span></figcaption>
      </figure>`;
};

const column = (theme, title) => {
  const total = groups[theme]['1440'].length + groups[theme]['1024'].length;
  return `  <section class="col">
    <h2>${title}<span class="count">${total} 张</span></h2>
    <h3>1440 × 900</h3>
    <div class="grid">
${groups[theme]['1440'].map(thumb).join('\n')}
    </div>
    <h3>1024 × 900</h3>
    <div class="grid">
${groups[theme]['1024'].map(thumb).join('\n')}
    </div>
  </section>`;
};

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>contact sheet</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;padding:28px 30px 34px;background:#E4E5E8;color:#14161A;
    font:14px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
  .head{display:flex;align-items:baseline;justify-content:space-between;gap:24px;margin-bottom:18px}
  .head h1{margin:0;font-size:18px;font-weight:650;letter-spacing:-.01em}
  .head .meta{font:11.5px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace;color:#646A72;text-align:right}
  .cols{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:24px;align-items:start}
  .col{background:#FFFFFF;border:1px solid rgba(0,0,0,.14);border-radius:12px;padding:16px 16px 6px;
    box-shadow:0 1px 2px rgba(16,18,23,.06)}
  .col h2{margin:0 0 10px;font-size:15px;font-weight:650;display:flex;align-items:center;gap:8px}
  .col h2 .count{font-size:11.5px;font-weight:550;color:#646A72;padding:1px 8px;border:1px solid rgba(0,0,0,.14);
    border-radius:999px;background:#F7F8FA}
  .col h3{margin:12px 0 8px;font-size:11.5px;font-weight:600;letter-spacing:.04em;color:#646A72}
  .grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 12px}
  .thumb{margin:0;min-width:0}
  .thumb img{display:block;width:100%;height:auto;border:1px solid rgba(0,0,0,.14);border-radius:8px;background:#F2F3F5}
  .thumb figcaption{display:flex;align-items:baseline;gap:6px;margin-top:5px;
    font:11.5px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;color:#646A72}
  .thumb .no{color:#14161A;font-weight:600}
  .thumb .nm{color:#4E545C;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
  .thumb .sz{margin-left:auto;white-space:nowrap}
</style>
</head>
<body>
  <div class="head">
    <h1>平台登录 + 配置自动下发 · 形态稿截图拼版</h1>
    <div class="meta">2026-12-11 · ${files.length} 张 · 浅色 / 深色两栏，每张下方标屏号与尺寸<br>索引见 README.md，源文件见 shots/</div>
  </div>
  <div class="cols">
${column('light', '浅色')}
${column('dark', '深色')}
  </div>
  <script>window.addEventListener('load', function(){ requestAnimationFrame(function(){ document.title = 'H=' + Math.ceil(document.body.scrollHeight); }); });</script>
</body>
</html>
`;

fs.writeFileSync(path.join(DIR, 'contact-sheet.html'), html, 'utf8');
console.log('wrote contact-sheet.html with', files.length, 'shots');
