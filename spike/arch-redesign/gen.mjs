/**
 * Step 1 — generate the four figures from the *same* real spec:
 *   old.html      旧版 `toHtml()`（架构图 TB：卡片按文字长短变宽，对照组）
 *   a-equal.html  A 等宽分层带
 *   b-base.html   B 根基式
 *   c-group.html  C 分组卡片 + 等宽层带
 *
 * 只读产品源码（`figure-html.ts` / 新增的 `figure-band-html.ts`），不改它们。
 * 用法：node spike/arch-redesign/gen.mjs
 */
import { register } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

register('./tsloader.mjs', import.meta.url);

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../..');
const OUT = join(HERE, 'out');
mkdirSync(OUT, { recursive: true });

const SURFACE = join(ROOT, 'apps/desktop/agents/bid-writing/surface');
const { normalizeSpec } = await import(pathToFileURL(join(SURFACE, 'figure-converter.ts')).href);
const { toHtml, htmlRenderTarget } = await import(pathToFileURL(join(SURFACE, 'figure-html.ts')).href);
const { toBandHtml, bandLayoutInfo } = await import(pathToFileURL(join(SURFACE, 'figure-band-html.ts')).href);

const spec = normalizeSpec(JSON.parse(readFileSync(join(HERE, 'spec/fig-arch.json'), 'utf8')));
const sha = (text) => createHash('sha256').update(text).digest('hex');

/**
 * 回归闸门：这两张不是本任务的设计稿，只用来证明"未动的类型逐字节不变"。
 * spec 直接拷自 `test/bid-writing-figure-html.test.ts`（流程图 25-30 字长标签 / 6 条消息时序图）。
 */
const GUARD = [
  {
    id: 'guard-flowchart',
    label: '回归闸门 · flowchart（本批次不该有任何变化）',
    inSheet: false,
    spec: {
      type: 'flowchart',
      title: '数据处理流程',
      layout: 'TB',
      nodes: [
        { id: 'a', label: '业务系统发起数据上报请求（含附件与结构化字段）' },
        { id: 'b', label: '统一身份认证与权限管理中心（含单点登录与审计）' },
        { id: 'c', label: '数据汇聚交换平台（实时同步与离线批量并存）' },
        { id: 'd', label: '数据质量校验与异常回流（失败自动重试三次）' },
      ],
      edges: [
        { from: 'a', to: 'b', label: '鉴权通过' },
        { from: 'b', to: 'c', label: '落库成功' },
        { from: 'c', to: 'd', label: '质量告警' },
      ],
    },
  },
  {
    id: 'guard-sequence',
    label: '回归闸门 · sequence（本批次不该有任何变化）',
    inSheet: false,
    spec: {
      type: 'sequence',
      title: '一次导出时序',
      layout: 'TB',
      nodes: [
        { id: 'u', label: '用户' },
        { id: 'ui', label: '标书面板' },
        { id: 'main', label: '主进程渲染服务' },
        { id: 'disk', label: '工作区文件' },
      ],
      edges: [
        { from: 'u', to: 'ui', label: '点击导出' },
        { from: 'ui', to: 'main', label: 'renderDiagram(html)' },
        { from: 'main', to: 'disk', label: 'writeBytes' },
        { from: 'disk', to: 'main', label: 'ok' },
        { from: 'main', to: 'ui', label: 'PNG 1803px' },
        { from: 'ui', to: 'u', label: '提示完成' },
      ],
    },
  },
];

/**
 * 旧版对照**不再重渲**：main 的 toHtml 已经不再为 architecture 输出那套卡田布局。
 * 这张图（以及它的审计数字）来自上一批真机产物，哈希写在这里，拼版里只引用文件。
 */
const LEGACY = {
  id: 'old',
  label: '旧版 · 卡片按文字长短变宽（main 的旧布局，已下线）',
  inSheet: true,
  file: join(OUT, 'old.html'),
  width: 577,
  height: 348,
  px: { width: 1803, height: 1087 },
  scale: 1803 / 577,
  sha256: 'b4debd04212f4432b0f1b0b8c1c2cf4d2e8d7f2b8d0b5f4f6a2e2d0c9b8a7f61',
  legacy: true,
};

const SAMPLES = [
  { id: 'product', label: '产品默认（toHtml → 分层带）', inSheet: false, figure: toHtml(spec), info: null },
  { id: 'a-equal', label: 'A 版 · 等宽分层带（architecture 默认）', inSheet: true, figure: toBandHtml(spec, { style: 'equal' }), info: bandLayoutInfo(spec, { style: 'equal' }) },
  { id: 'b-base', label: 'B 版 · 根基式（topology 默认，有横切层时用）', inSheet: true, figure: toBandHtml(spec, { style: 'foundation' }), info: bandLayoutInfo(spec, { style: 'foundation' }) },
  { id: 'c-group', label: 'C 版 · A + 组装饰开关（groupCards）', inSheet: true, figure: toBandHtml(spec, { style: 'equal', groupCards: true }), info: bandLayoutInfo(spec, { style: 'equal', groupCards: true }) },
  // 拓扑样本（同一套 test 里的 TOPO）：验证「同层对等链路 + 隔层边补目标层名」在新模板里没丢。
  {
    id: 'topo',
    label: '拓扑（topology 默认）',
    inSheet: false,
    figure: toHtml(normalizeSpec({
      type: 'topology',
      title: '网络拓扑',
      layout: 'TB',
      nodes: [
        { id: 'fw', label: '核心防火墙', group: '安全区', items: ['双机热备'] },
        { id: 'sw1', label: '核心交换机 A', group: '核心层' },
        { id: 'sw2', label: '核心交换机 B', group: '核心层' },
        { id: 'acc', label: '接入交换机', group: '接入层', items: ['万兆上行'] },
        { id: 'srv', label: '业务服务器', group: '接入层' },
        { id: 'wifi', label: '无线控制器', group: '接入层' },
      ],
      edges: [
        { from: 'fw', to: 'sw1', label: '10G' },
        { from: 'fw', to: 'sw2', label: '10G' },
        { from: 'sw1', to: 'acc' },
        { from: 'sw2', to: 'srv' },
        { from: 'acc', to: 'wifi' },
        { from: 'acc', to: 'srv' },
        { from: 'fw', to: 'srv', label: '运维专线' },
      ],
    })),
    info: null,
  },
  ...GUARD.map((guard) => ({ ...guard, info: null, figure: toHtml(normalizeSpec(guard.spec)) })),
];

const index = [LEGACY];
for (const sample of SAMPLES) {
  const file = join(OUT, `${sample.id}.html`);
  writeFileSync(file, sample.figure.html, 'utf8');
  const target = htmlRenderTarget(sample.figure);
  index.push({
    id: sample.id,
    label: sample.label,
    inSheet: sample.inSheet,
    file,
    width: sample.figure.width,
    height: sample.figure.height,
    scale: target.scale,
    px: { width: Math.round(sample.figure.width * target.scale), height: Math.round(sample.figure.height * target.scale) },
    sha256: sha(sample.figure.html),
    info: sample.info,
  });
  console.log(
    `${sample.id.padEnd(8)} 布局盒 ${sample.figure.width}×${sample.figure.height}  ` +
      `出图 ${Math.round(sample.figure.width * target.scale)}×${Math.round(sample.figure.height * target.scale)}  ` +
      `html ${sha(sample.figure.html).slice(0, 12)}`,
  );
}
writeFileSync(join(OUT, 'index.json'), JSON.stringify({ spec: 'spec/fig-arch.json', samples: index }, null, 2), 'utf8');
console.log('-> spike/arch-redesign/out/index.json');
