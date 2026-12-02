/**
 * 标书写作智能体 — 与 DESIGN.md 的一致性（样式层）。
 * 判据：颜色走设计令牌（暗色主题自动生效）、字号只用 DESIGN.md 刻度、
 * 大纲滚动容器不被嵌套割裂、窄屏（≤1024）不把正文挤成零宽。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sparkiiLight } from '@sparkii/theme';

describe('bid-writing polish — 与 DESIGN.md 的一致性', () => {
  const css = readFileSync(join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'styles.css'), 'utf8');
  // 令牌声明块（含浅色/暗色兜底）允许出现原始色值；CSS 其余部分必须走 var()。
  const tokenBlock = css.slice(css.indexOf('.bw-root'), css.indexOf('}', css.indexOf('.bw-root')) + 1);
  const rest = css.replace(tokenBlock, '');

  it('drives colours from design tokens so the dark theme reaches the surface', () => {
    expect(tokenBlock).toMatch(/var\(--color-bg/);
    // 令牌声明块以外不得出现任何原始色值。
    expect(rest).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(rest).toMatch(/var\(--bw-surface\)/);
    // 语义色不得自造：等待态用 warn，风险态用 risk。
    expect(tokenBlock).toMatch(/--bw-warn:\s*var\(--color-warn/);
    expect(tokenBlock).toMatch(/--bw-risk:\s*var\(--color-risk/);
  });

  it('keeps the DESIGN.md type scale (11.5/12/13/14/15/18/22/28)', () => {
    const scale = [11.5, 12, 13, 14, 15, 18, 22, 28];
    // 刻度现在只存在于真源（packages/theme/src/sparkii.ts，DESIGN.md 同步声明），
    // 表面只能引用 --font-size-*：别名的落地值必须落在刻度内，且不许再写字面字号。
    const declared = [...tokenBlock.matchAll(/--bw-font-[a-z0-9]+:\s*var\((--font-size-[a-z0-9]+)\)/g)]
      .map((m) => m[1].replace('--font-size-', 'size-'));
    expect(declared.length).toBeGreaterThan(0);
    for (const token of declared) expect(scale).toContain(Number.parseFloat(sparkiiLight.font[token]));
    expect(tokenBlock).not.toMatch(/--bw-font-[a-z0-9]+:\s*[0-9.]+px/);
    // 正文以外的字号一律走令牌，不再写死 10/11/16/20px 这类刻度外数值。
    expect(rest).not.toMatch(/font-size:\s*[0-9.]+px/);
    expect(rest).not.toMatch(/font-size:\s*(10|11|16|20|24|26)px/);
  });

  it('scopes the outline scroll container and keeps a ≤1024px layout', () => {
    expect(rest).not.toMatch(/\.bw-outline ul\s*\{/);
    expect(css).toMatch(/@media \(max-width: 1024px\)/);
    // 窄屏下 Workbench 不能因为抽屉 padding 把正文挤成零宽。
    const media = css.slice(css.indexOf('@media (max-width: 1024px)'));
    expect(media).toMatch(/bw-drawer-open/);
    // 窄窗形态由 surface 的 matchMedia 打 `.is-narrow`（与同一断点），
    // CSS 不再用媒体查询自己排网格：两份规则各算各的正是正文被挤没的原因。
    expect(media).not.toMatch(/grid-template-rows:\s*auto minmax\(0, 1fr\) minmax\(240px/);
    expect(css).toMatch(/\.bw-columns\.is-narrow \{/);
  });

  it('窄窗：正文独占一列，大纲/对话是覆盖式抽屉（不堆三行、不占高度）', () => {
    const block = (selector: string) =>
      css.slice(css.indexOf(selector), css.indexOf('}', css.indexOf(selector)));
    // 单栏：一行一列，正文纵得整列；没有第二/三行给大纲和对话抢高度。
    const narrow = block('.bw-columns.is-narrow {');
    expect(narrow).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/);
    expect(narrow).toMatch(/grid-template-rows:\s*minmax\(0, 1fr\)/);
    expect(narrow).toMatch(/position:\s*relative/);
    // 抽屉默认 display:none：零几何占位，不盖也不挤正文。
    const drawers = block('.bw-columns.is-narrow .bw-outline,');
    expect(drawers).toMatch(/position:\s*absolute/);
    expect(drawers).toMatch(/display:\s*none/);
    expect(css).toMatch(/\.bw-columns\.is-narrow\.is-drawer-outline \.bw-outline \{[^}]*display:\s*flex/);
    expect(css).toMatch(/\.bw-columns\.is-narrow\.is-drawer-chat \.bw-conversation \{[^}]*display:\s*flex/);
    // 旧的三行堆叠模板必须彻底没了（真机 1024 量到 rows 115/0/240、正文 26px）。
    expect(css).not.toMatch(/minmax\(240px, 0\.9fr\)/);
    // 要求清单不能把正文顶出可视区：面板总高封顶，超出的行在表内滚。
    expect(block('.bw-req-panel {')).toMatch(/max-height:\s*20vh/);
    expect(block('.bw-req-table-wrap {')).toMatch(/max-height:\s*none/);
  });
  it('窄窗顶栏：只有工具条区横滚，导出 Word 钉在滚动区外', () => {
    const media = css.slice(css.indexOf('@media (max-width: 1024px)'));
    const rule = (selector: string) => media.slice(media.indexOf(selector), media.indexOf('}', media.indexOf(selector)));
    // 横滚交给内层工具条；外层顶栏自己不再横滚，否则导出按钮会跟着滚出可视区。
    const topbar = rule('.bw-topbar {');
    expect(topbar).toMatch(/overflow:\s*hidden/);
    expect(topbar).not.toMatch(/overflow-x:\s*auto/);
    const scroll = rule('.bw-topbar-scroll {');
    expect(scroll).toMatch(/overflow-x:\s*auto/);
    // min-width:0 是“窄到 400px 也不撑出横向溢出条”的关键（滚动区能收缩）。
    expect(scroll).toMatch(/min-width:\s*0/);
    expect(media).toMatch(/\.bw-topbar-scroll > \* \{ flex: none; \}/);
    // 主操作不参与横滚、不被压缩、文字不换行。
    const exportBtn = rule('.bw-export {');
    expect(exportBtn).toMatch(/flex:\s*none/);
    expect(exportBtn).toMatch(/white-space:\s*nowrap/);
    // 宽窗还是原来那一条：包装盒 display:contents，不引入第二行。
    expect(css).toMatch(/\.bw-topbar-scroll \{ display: contents; \}/);
  });

  it('keeps the row actions out of the layout and the manuscript above its floor', () => {
    // 行内操作必须脱流：常驻的 flex 子项实测占 151px，把 260px 列里的章节名压到 20px。
    const actions = css.slice(css.indexOf('.bw-outline-actions {'), css.indexOf('}', css.indexOf('.bw-outline-actions {')));
    expect(actions).toMatch(/position:\s*absolute/);
    expect(actions).toMatch(/pointer-events:\s*none/);
    // 隐身时不能被 Tab 跳过（键盘要能浮现），所以不能用 display:none。
    expect(actions).not.toMatch(/display:\s*none/);
    expect(css).toMatch(/\.bw-outline-row:focus-within \.bw-outline-actions/);
    // 正文列下限 360px + 规划变量：宽度由 column-plan.ts 决定，CSS 里只剩变量。
    expect(css).toMatch(/grid-template-columns:\s*var\(--bw-outline-width\) minmax\(360px, 1fr\)/);
    expect(css).toMatch(/\.bw-columns\.is-outline-collapsed \{[^}]*minmax\(360px, 1fr\)/);
  });

  it('大纲栏的两条检索行不借用项目列表工具条的搜索样式', () => {
    // 同一个 `.bw-search` 既当过工具条的 <input>（flex/min-width/border/padding）
    // 又当过大纲栏的检索行容器；在纵向 flex 里 flex-basis 变高度，
    // 真机 2560×1440 把盒子拉到 229.5px 高（1280 也有 71px）。
    const tsx = readFileSync(join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'index.tsx'), 'utf8');
    expect(tsx).toContain('className="bw-outline-search"');
    expect(tsx).not.toContain('className="bw-search"');
    expect(css).not.toMatch(/\.bw-search \{/);
    expect(css).toMatch(/\.bw-list-search \{[^}]*flex:\s*1 1 220px/);
    const row = css.slice(css.indexOf('.bw-outline-search {'), css.indexOf('}', css.indexOf('.bw-outline-search {')));
    // 宽度上限就是栏宽本身，不靠 min-width 把盒子撑出栏外。
    expect(row).toMatch(/max-width:\s*100%/);
    expect(row).toMatch(/min-width:\s*0/);
    expect(row).toMatch(/display:\s*flex/);
    // 「搜索」按钮不压缩、不折行（折行会让这一行比另一行高 14px）。
    expect(css).toMatch(/\.bw-outline-search \.bw-btn \{[^}]*flex:\s*none[^}]*white-space:\s*nowrap/);
  });

  it('keeps column-plan.ts numbers identical to the CSS variables', async () => {
    const plan = await import('../agents/bid-writing/surface/column-plan.js');
    const declared = (name: string) => {
      const match = new RegExp(`--${name}:\\s*([0-9.]+)px`).exec(css);
      return match ? Number.parseFloat(match[1]) : null;
    };
    expect(declared('bw-outline-width')).toBe(plan.OUTLINE_WIDE);
    expect(declared('bw-column-gap')).toBe(plan.COLUMN_GAP);
    expect(declared('bw-splitter-width')).toBe(plan.SPLITTER_WIDTH);
    expect(declared('bw-outline-status-w')).toBe(52);
    expect(plan.MANUSCRIPT_MIN).toBe(360);
    expect(plan.CHAT_MIN).toBe(320);
  });
});

describe('bid-writing 项目列表 — 表头与行列宽一致（真机 1280 回归）', () => {
  const css = readFileSync(join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'styles.css'), 'utf8');

  it('表头与行引用同一个列宽变量，操作列固定 300px', () => {
    const grid = css.match(/--bw-proj-grid:\s*([^;]+);/);
    expect(grid).toBeTruthy();
    expect(grid![1]).toContain('minmax(300px, 300px)');
    expect(grid![1]).not.toMatch(/auto\)?\s*$/);
    // 两侧都用变量，而不是各写一份（各写一份正是列错位的原因）。
    const columns = css.slice(css.indexOf('.bw-proj-columns {'), css.indexOf('}', css.indexOf('.bw-proj-columns {')));
    const row = css.slice(css.indexOf('.bw-proj-row {'), css.indexOf('}', css.indexOf('.bw-proj-row {')));
    expect(columns).toMatch(/grid-template-columns:\s*var\(--bw-proj-grid\)/);
    expect(row).toMatch(/grid-template-columns:\s*var\(--bw-proj-grid\)/);
    // 行有 1px 边框，表头补同样 1px 透明边框，列 x 才逐像素对齐。
    expect(columns).toMatch(/border:\s*1px solid transparent/);
  });

  it('路径单行省略、复制按钮不换行', () => {
    expect(css).toMatch(/\.bw-proj-path span \{[^}]*text-overflow:\s*ellipsis[^}]*white-space:\s*nowrap/);
    expect(css).toMatch(/\.bw-proj-path span \{[^}]*min-width:\s*0/);
    expect(css).toMatch(/\.bw-proj-path \.bw-link-btn \{[^}]*white-space:\s*nowrap/);
  });

  it('窄窗每段带小标签，条宽不出列', () => {
    expect(css).toMatch(/\.bw-proj-field-label \{ display: none;/);
    expect(css).toMatch(/\.bw-proj-card \.bw-proj-field-label \{ display: block; \}/);
    const narrow = css.slice(css.indexOf('@media (max-width: 1180px)'));
    expect(narrow).toMatch(/\.bw-proj-field-label \{ display: block; \}/);
    expect(narrow).toMatch(/\.bw-seg \{ max-width: 360px; \}/);
  });

  it('截止剩余天数只有 7 天内橙、过期红，其余不加粗', () => {
    expect(css).toMatch(/\.bw-proj-deadline b \{ font-weight: 400;/);
    expect(css).toMatch(/\.bw-proj-deadline\[data-tone='soon'\] b \{[^}]*font-weight: 600[^}]*color: var\(--bw-warn\)/);
    expect(css).toMatch(/\.bw-proj-deadline\[data-tone='overdue'\] b \{[^}]*color: var\(--bw-risk\)/);
  });
});

describe('bid-writing 项目四态徽标 — 同色底 + ink 字', () => {
  const css = readFileSync(join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'styles.css'), 'utf8');
  const rule = (selector: string) => css.slice(css.indexOf(selector), css.indexOf('}', css.indexOf(selector)));

  it('四态各有自己的令牌底色与 ink 文字（浅色压在同色底上仍过 AA）', () => {
    expect(rule('.bw-badge.setup {')).toMatch(/color:\s*var\(--bw-text-2\)/);
    expect(rule('.bw-badge.drafting {')).toMatch(/background:\s*var\(--bw-primary-soft\)[^}]*color:\s*var\(--bw-accent-ink\)/);
    // 待复核曾经直接用 --bw-warn 压 10% 橙底：headless 实测 #C2410C on rgb(249,236,231) = 4.48:1，
    // 差一点没过 AA，所以徽标文字一律取 ink 档（浅色 #A8390A / 深色同值）。
    expect(rule('.bw-badge.review {')).toMatch(/background:\s*var\(--bw-warn-bg\)[^}]*color:\s*var\(--bw-warn-ink\)/);
    expect(rule('.bw-badge.exported {')).toMatch(/background:\s*var\(--bw-ok-bg\)[^}]*color:\s*var\(--bw-ok-ink\)/);
    expect(rule('.bw-badge.unreadable {')).toMatch(/background:\s*var\(--bw-risk-bg\)[^}]*color:\s*var\(--bw-risk-ink\)/);
    // 徽标是 pill，不是方角块。
    expect(rule('.bw-badge {')).toMatch(/border-radius:\s*var\(--bw-r-pill\)/);
  });

  it('大纲栏章节状态的告警/完成态同样用 ink 档', () => {
    expect(css).toMatch(/\.bw-outline-status\.is-review \{ color: var\(--bw-warn-ink\)/);
    expect(css).toMatch(/\.bw-outline-status\.is-final \{ color: var\(--bw-ok-ink\)/);
    expect(css).toMatch(/\.bw-dirty-chip \{[^}]*color: var\(--bw-warn-ink\)/);
  });

  it('骨架条弧度走 token，不自造 5px', () => {
    expect(rule('.bw-skeleton-line {')).toMatch(/border-radius:\s*var\(--radius-pill\)/);
  });
});
