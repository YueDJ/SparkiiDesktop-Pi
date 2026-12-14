/**
 * 标书写作准备阶段 1280×820 真排版回归（D2）：
 * 以前 `.bw-setup` 作为 flex 子项把下面 flex:1 的三栏工作区压成 0 高，
 * `.bw-wysiwyg-body` 量到 0px、新增章节看不到也编辑不了。
 *
 * jsdom 不做布局，所以这条用离屏 Chromium 加载真实 `styles.css` + 主题变量，
 * 按 1280×820 量 `.bw-columns` / `.bw-wysiwyg-body` 的实际高度；同时校验
 * drafting 与 narrow(1024) 不受影响。
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cssVariables, sparkiiLight } from '@sparkii/theme';
import { closeBrowser, sharedBrowser } from './support/figure-geometry.js';

const CSS = readFileSync(join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'styles.css'), 'utf8');
const THEME = cssVariables(sparkiiLight);

const TOPBAR = `
  <div class="bw-topbar" data-testid="bw-topbar">
    <div class="bw-topbar-scroll">
      <button class="bw-btn">← 项目列表</button>
      <button class="bw-btn">大纲</button>
      <button class="bw-btn">要求清单</button>
      <span class="bw-topbar-title">某园区直饮水设备采购</span>
      <span class="bw-topbar-progress">0%</span>
      <button class="bw-btn bw-workspace-btn">工作区</button>
      <span class="bw-kb-wrap"><button class="bw-btn bw-kb-btn">知识库</button></span>
    </div>
    <button class="bw-btn bw-btn-primary bw-export">导出 Word</button>
  </div>`;

const SETUP = `
  <div class="bw-setup">
    <div class="bw-setup-head">
      <span class="bw-setup-badge">准备阶段 · 尚未开始写作</span>
      <span class="bw-hint">该项目已建好空骨架，但还没开始写作。可先补全信息，全部确认后再开始协作。</span>
    </div>
    <div class="bw-setup-source">
      <span class="bw-setup-source-time">来源：招标雷达 · 2026-12-16 导入</span>
      <span class="bw-setup-source-note">已从招标雷达导入：某园区直饮水设备采购（资料 3 份）。确认信息后开始写作。</span>
    </div>
    <div class="bw-setup-grid">
      <div class="bw-setup-col">
        <div class="bw-col-title">项目基本信息（选填）</div>
        <label>甲方<input value="某园区管委会" /></label>
        <label>截止日期<input value="2026-12-31" /></label>
        <label>项目编号<input value="" /></label>
        <label>模板<input value="政府招标文件模板" /></label>
      </div>
      <div class="bw-setup-col">
        <div class="bw-col-title">参考资料（可选，可稍后补录）</div>
        <button class="bw-btn">＋ 添加资料</button>
        <ul class="bw-mat-list">
          <li>发布稿-电子竞价文件-广东省阳江监狱（第二包）.docx</li>
          <li>发布稿-电子竞价文件-广东省阳江监狱（第二包）.docx.md</li>
          <li>来源-招标雷达.md</li>
        </ul>
        <div class="bw-kb-inline">
          <span class="bw-hint">已绑定知识库：Test</span>
          <button class="bw-btn bw-btn-small">前往设置 →</button>
          <div class="bw-hint">绑定/更换统一在顶栏「知识库」，写作后仍可随时改。</div>
        </div>
      </div>
      <div class="bw-setup-col bw-setup-wide">
        <div class="bw-col-title">补充需求 / 写作要求（选填）</div>
        <textarea class="bw-setup-req" rows="4" placeholder="例如：重点突出技术方案；按甲方评分办法组织章节；报价须含三年维保…"></textarea>
      </div>
    </div>
    <div class="bw-setup-actions">
      <span class="bw-hint">以上都补充完成后再开始，写作会在你确认后才启动。</span>
      <button class="bw-btn bw-btn-primary">确认信息，开始写作 →</button>
    </div>
  </div>`;

function columnsHtml(opts: { narrow?: boolean } = {}): string {
  const narrow = opts.narrow ? ' is-narrow' : '';
  return `
  <div class="bw-columns${narrow}" data-testid="bw-columns">
    <aside class="bw-col bw-outline">
      <div class="bw-col-title">章节大纲
        <button type="button" class="bw-btn bw-btn-small bw-outline-add">＋ 新增章节</button>
      </div>
      <ul class="bw-outline-tree">
        <li><div class="bw-outline-row"><button class="bw-outline-title"><span class="bw-outline-label">第一章 投标函</span></button></div></li>
        <li><div class="bw-outline-row"><button class="bw-outline-title"><span class="bw-outline-label">第二章 技术方案</span></button></div></li>
        <li><div class="bw-outline-row"><button class="bw-outline-title"><span class="bw-outline-label">新章节</span></button></div></li>
      </ul>
      <div class="bw-col-title bw-conv-title">资料检索</div>
      <div class="bw-outline-search"><input placeholder="搜索项目资料…" /><button class="bw-btn bw-btn-small">搜索</button></div>
      <div class="bw-col-title bw-conv-title">对话记录</div>
      <div class="bw-outline-search"><input placeholder="搜索对话…" /></div>
      <div class="bw-conv-list"><button class="bw-conv-item active"><span class="bw-conv-name">某园区直饮水设备采购</span><span class="bw-conv-time">刚刚</span></button></div>
    </aside>
    <main class="bw-col bw-manuscript">
      <div class="bw-col-title">全文 · 只读</div>
      <div class="bw-wysiwyg">
        <div class="bw-wysiwyg-bar"><span class="bw-wysiwyg-hint">点击正文进入编辑</span></div>
        <div class="bw-wysiwyg-body">
          <div class="bw-block"><div class="bw-block-view"><h2>新章节</h2></div></div>
          <div class="bw-block"><div class="bw-block-view">这是一段用于验收的正文，准备阶段也必须能看到并编辑。</div></div>
          <div class="bw-block"><div class="bw-block-view">第二段正文。</div></div>
          <div class="bw-block"><div class="bw-block-view">第三段正文。</div></div>
        </div>
      </div>
      <div class="bw-editor-bar"><button class="bw-btn">重新检查并补齐</button></div>
    </main>
    <div class="bw-splitter"></div>
    <aside class="bw-col bw-conversation">
      <div class="chat-surface">
        <header class="chat-surface-head"><b>某园区直饮水设备采购</b></header>
        <div class="chat-list"><div class="chat-hint">发送消息开始写作或微调…</div></div>
      </div>
    </aside>
  </div>`;
}

function pageHtml(opts: { setup: boolean; narrow?: boolean }): string {
  return `<!doctype html><html><head><style>
    html, body { margin: 0; height: 100%; }
    body { font-family: system-ui, "Microsoft YaHei", sans-serif; }
    #root { height: 100%; }
    ${THEME}
    ${CSS}
  </style></head><body><div id="root">
    <div class="bw-root bw-workbench">
      ${TOPBAR}
      ${opts.setup ? SETUP : ''}
      ${columnsHtml(opts)}
    </div>
  </div></body></html>`;
}

async function measure(html: string, viewport: { width: number; height: number }, evidenceName?: string) {
  const browser = await sharedBrowser();
  const page = await browser.newPage({ viewport });
  try {
    await page.setContent(html, { waitUntil: 'load' });
    const measured = await page.evaluate(() => {
      const box = (selector: string) => {
        const el = document.querySelector(selector) as HTMLElement | null;
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return {
          height: Math.round(rect.height * 10) / 10,
          width: Math.round(rect.width * 10) / 10,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          overflowY: style.overflowY,
        };
      };
      return {
        columns: box('.bw-columns'),
        manuscript: box('.bw-manuscript'),
        body: box('.bw-wysiwyg-body'),
        setup: box('.bw-setup'),
        conversation: box('.bw-conversation'),
      };
    });
    const evidenceDir = process.env.SPARKII_D2_EVIDENCE_DIR;
    if (evidenceDir && evidenceName) {
      mkdirSync(evidenceDir, { recursive: true });
      await page.screenshot({ path: join(evidenceDir, `${evidenceName}.png`) });
      writeFileSync(join(evidenceDir, `${evidenceName}.json`), JSON.stringify({ viewport, ...measured }, null, 2));
    }
    return measured;
  } finally {
    await page.close();
  }
}

afterAll(async () => {
  await closeBrowser();
});

describe('bid-writing setup layout at 1280×820', () => {
  it('准备阶段三栏不被 setup 面板挤成 0 高，正文编辑区可见可滚动', async () => {
    const m = await measure(pageHtml({ setup: true }), { width: 1280, height: 820 }, 'd2-setup-1280x820');
    expect(m.setup).toBeTruthy();
    expect(m.columns).toBeTruthy();
    expect(m.body).toBeTruthy();
    // 修复前：.bw-columns 高 0，bw-wysiwyg-body 高 0（被 overflow hidden 裁剪）。
    expect(m.columns!.height).toBeGreaterThan(200);
    expect(m.manuscript!.height).toBeGreaterThan(200);
    expect(m.body!.height).toBeGreaterThan(120);
    expect(m.body!.overflowY).toBe('auto');
    expect(m.conversation!.height).toBeGreaterThan(200);
    // setup 面板自己限高并在卡片内滚动，不能吃掉整个工作台。
    expect(m.setup!.height).toBeLessThanOrEqual(820 * 0.4 + 2);
    expect(m.setup!.overflowY).toBe('auto');
  });

  it('drafting 阶段（无 setup 面板）三栏仍占满可用高度', async () => {
    const m = await measure(pageHtml({ setup: false }), { width: 1280, height: 820 });
    expect(m.columns!.height).toBeGreaterThan(600);
    expect(m.manuscript!.height).toBeGreaterThan(600);
    expect(m.body!.height).toBeGreaterThan(450);
  });

  it('窄窗 1024 单栏模式不回归：正文独占整列高度', async () => {
    const m = await measure(pageHtml({ setup: false, narrow: true }), { width: 1024, height: 768 });
    expect(m.columns!.height).toBeGreaterThan(550);
    expect(m.manuscript!.height).toBeGreaterThan(550);
    expect(m.body!.height).toBeGreaterThan(400);
    expect(m.columns!.width).toBeGreaterThan(700);
  });
});
