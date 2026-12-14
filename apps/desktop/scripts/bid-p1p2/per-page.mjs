/** 逐页汇总：页码 / 章节 / 留白 / 行数 / 最小字 / 图 / 表 / 页眉页脚。输出 raw/per-page.csv + raw/per-page.md */
import fs from 'node:fs';

const AUDIT = process.env.AUDIT_DIR ?? 'C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/bid-visual-audit/docs/superpowers/reports/2026-12-14-bid-visual-audit';
const pages = JSON.parse(fs.readFileSync(`${AUDIT}/raw/pdf-pages.json`, 'utf8'));
const facts = JSON.parse(fs.readFileSync(`${AUDIT}/raw/docx-facts.json`, 'utf8'));

const CHAPTERS = [
  [5, 6, '第 1 章 响应函及报价表'],
  [7, 9, '第 2 章 法定代表人身份证明与授权委托书'],
  [10, 18, '第 3 章 供应商资格与资信证明'],
  [19, 20, '第 4 章 项目理解与需求分析'],
  [21, 25, '第 5 章 设备选型与技术方案'],
  [26, 30, '第 6 章 安装施工与实施组织方案'],
  [31, 34, '第 7 章 运维服务及水质保障方案'],
  [35, 37, '第 8 章 质量、安全与应急管理'],
  [38, 39, '第 9 章 商务条款响应与服务承诺'],
  [40, 44, '第 10 章 类似业绩与履约能力证明'],
];
const chapterOf = (p) => {
  if (p === 1) return '封面';
  if (p >= 2 && p <= 4) return '目录 / 图目录 / 表目录';
  const hit = CHAPTERS.find(([a, b]) => p >= a && p <= b);
  return hit ? hit[2] : '?';
};
const sectionOf = (pg) => {
  const secs = pg.lines.filter((l) => /^\d+\.\d+\s?\S/.test(l.text) && !/\.{3,}/.test(l.text));
  return secs.length ? secs[secs.length - 1].text.slice(0, 22) : '';
};

const rows = pages.map((pg) => {
  const last = pg.lines[pg.lines.length - 1] ?? {};
  const imgs = pg.images.map((i) => `${i.wCm}×${i.hCm}`).join(' ');
  const minWhat = (pg.minItems ?? []).join('').slice(0, 18);
  return {
    页: pg.page,
    章节: chapterOf(pg.page),
    起始小节: sectionOf(pg),
    版心占用率: pg.fillRatioV,
    行数: pg.lineCount,
    末行距页底mm: pg.bottomGapPt === null ? '' : +(pg.bottomGapPt / 72 * 25.4).toFixed(1),
    最小字pt: pg.minSize,
    最小字文本: minWhat,
    图cm: imgs,
    图数: pg.images.length,
    页眉: pg.header ? 'y' : 'n',
    页脚: pg.footer,
    末行文本: (last.text ?? '').slice(0, 26),
  };
});

const cols = Object.keys(rows[0]);
const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => {
  const v = String(r[c] ?? '');
  return /[",]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}).join(','))].join('\n');
fs.writeFileSync(`${AUDIT}/raw/per-page.csv`, csv);

const md = [
  '| ' + cols.join(' | ') + ' |',
  '|' + cols.map(() => '---').join('|') + '|',
  ...rows.map((r) => '| ' + cols.map((c) => String(r[c] ?? '')).join(' | ') + ' |'),
].join('\n');
fs.writeFileSync(`${AUDIT}/raw/per-page.md`, md);

const low = rows.filter((r) => r.版心占用率 < 55);
console.log('pages', rows.length, '| <55% :', low.map((r) => `p${r.页} ${r.版心占用率}%`).join(', '));
const sizes = {};
for (const r of rows) sizes[r.最小字pt] = (sizes[r.最小字pt] ?? 0) + 1;
console.log('min font histogram', JSON.stringify(sizes));
console.log('figures/placeholders:', rows.reduce((n, r) => n + r.图数, 0));
console.log(md.slice(0, 400));
