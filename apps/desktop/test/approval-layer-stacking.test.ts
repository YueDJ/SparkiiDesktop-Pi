/**
 * 层叠回归（真 Chromium 排版）：960 / 1024 最小窗口宽度下
 * - 审批抽屉（ui-approval-drawer，z-modal+1）必须在合同导出弹窗（cr-modal-layer，z-modal）之上，
 *   否则「允许」按钮点不到；
 * - 普通模态/命令面板（ui-modal-mask / ui-palette-mask，z-modal+2）必须在审批抽屉之上，
 *   否则高风险审批弹窗（HighRiskApprovalDialog）右半的「允许」会被 420px 抽屉盖住。
 *
 * 旧 CSS（抽屉 z-modal+1、模态仍 z-modal）会让高风险弹窗按钮命中抽屉 —— 本测试用 !important
 * 覆盖回旧 z-index 验证断言能区分旧行为，防止回归成"只测自己当前值"。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from '@playwright/test';
import { cssVariables, sparkiiLight } from '@sparkii/theme';

const repoRoot = join(__dirname, '..', '..', '..');
const uiCss = readFileSync(join(repoRoot, 'packages/ui/src/styles.css'), 'utf8');
const contractCss = readFileSync(join(repoRoot, 'apps/desktop/agents/contract-review/surface/styles.css'), 'utf8');
const radarCss = readFileSync(join(repoRoot, 'apps/desktop/agents/tender-radar/surface/radar.css'), 'utf8');
const tokensCss = cssVariables(sparkiiLight);

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
  await browser?.close();
}, 60_000);

function fixtureHtml(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${tokensCss}</style><style>${uiCss}</style><style>${contractCss}</style><style>${radarCss}</style>
  <style>html,body{margin:0;height:100%;} .ui-shell{height:100vh;} .ui-shell-main{height:100%;} .ui-rail{background:#eee;} #agent-host{position:relative;height:100%;overflow:hidden;background:#fff;} .ui-topbar{height:48px;} .ui-shell>footer{height:36px;} #highrisk-mask{display:none;} #palette-mask{display:none;} #radar-layer{display:none;} #radar-modal-overlay{display:none;}</style>
  </head><body>
    <div class="ui-shell">
      <header class="ui-topbar">top</header>
      <div class="ui-shell-main">
        <aside class="ui-rail"></aside>
        <main id="agent-host">
          <div class="cr-modal-layer" id="export-layer">
            <div class="cr-modal" id="export-modal">
              <div class="cr-modal-foot"><button type="button" id="export-submit">提交导出</button></div>
            </div>
          </div>
        </main>
      </div>
      <footer>status</footer>
    </div>
    <button type="button" class="ui-drawer-backdrop fixed" id="drawer-backdrop" aria-label="关闭面板"></button>
    <aside class="ui-drawer ui-approval-drawer fixed" id="approval-drawer" role="dialog" aria-label="需要你确认">
      <div class="ui-drawer-head"><span>需要你确认</span></div>
      <div class="ui-drawer-body">
        <div class="ui-approval-queue"><section class="ui-approval-group">
          <button type="button" id="approval-allow" style="position:absolute;right:48px;top:200px;width:160px;height:40px">允许</button>
        </section></div>
      </div>
    </aside>
    <div class="ui-modal-mask" id="highrisk-mask">
      <div class="ui-modal" id="highrisk-modal" style="min-height:180px;display:flex;flex-direction:column;justify-content:flex-end;">
        <div class="ui-panel-actions" style="display:flex;justify-content:flex-end;gap:8px;padding:0 16px 16px;">
          <button type="button" id="highrisk-reject" style="flex:0 0 120px;height:36px">拒绝</button>
          <button type="button" id="highrisk-allow" style="flex:0 0 160px;height:36px">允许</button>
        </div>
      </div>
    </div>
    <div class="ui-palette-mask" id="palette-mask"><div class="ui-palette"><button type="button" id="palette-item">命令</button></div></div>
    <div class="layer-overlay" id="radar-layer">
      <aside class="drawer wide" id="radar-drawer">
        <button type="button" id="radar-drawer-action" style="position:fixed;right:40px;top:140px;width:160px;height:36px">保存商机</button>
      </aside>
    </div>
    <div class="modal-overlay" id="radar-modal-overlay">
      <section class="modal" id="radar-modal">
        <div class="modal-foot"><button type="button" id="radar-modal-confirm" style="position:fixed;right:40px;top:340px;width:160px;height:36px">确认</button></div>
      </section>
    </div>
  </body></html>`;
}

async function openFixture(width: number) {
  const context = await browser.newContext({ viewport: { width, height: 720 } });
  const page = await context.newPage();
  await page.setContent(fixtureHtml(), { waitUntil: 'load' });
  return { context, page };
}

async function hitId(page: import('@playwright/test').Page, selector: string): Promise<string | null> {
  return await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    let cur: Element | null = hit;
    while (cur) {
      if (cur.id) return cur.id;
      cur = cur.parentElement;
    }
    return hit ? `${hit.tagName}.${hit.className}` : null;
  }, selector);
}

async function zIndex(page: import('@playwright/test').Page, selector: string): Promise<number> {
  return await page.evaluate((sel) => Number(getComputedStyle(document.querySelector(sel)!).zIndex), selector);
}

describe.each([960, 1024])('审批层叠 @ %ipx', (width) => {
  it('审批抽屉高于导出弹窗且「允许」可点击；模态/命令面板高于审批抽屉', async () => {
    const { context, page } = await openFixture(width);
    try {
      const crZ = await zIndex(page, '#export-layer');
      const drawerZ = await zIndex(page, '#approval-drawer');
      const modalZ = await zIndex(page, '#highrisk-mask');
      const paletteZ = await zIndex(page, '#palette-mask');
      const radarLayerZ = await zIndex(page, '#radar-layer');
      const radarModalZ = await zIndex(page, '#radar-modal-overlay');
      expect(drawerZ, '审批抽屉必须压在合同导出弹窗之上').toBeGreaterThan(crZ);
      expect(modalZ, '高风险审批模态必须压在审批抽屉之上').toBeGreaterThan(drawerZ);
      expect(paletteZ, '命令面板必须压在审批抽屉之上').toBeGreaterThanOrEqual(modalZ);
      expect(radarLayerZ, 'tender-radar 抽屉覆盖层必须压在审批抽屉之上').toBeGreaterThan(drawerZ);
      expect(radarModalZ, 'tender-radar 模态覆盖层必须压在审批抽屉之上').toBeGreaterThan(drawerZ);

      // 导出弹窗的「允许」在抽屉里：真实命中测试必须落到抽屉按钮上（模态/面板场景关闭时）。
      expect(await hitId(page, '#approval-allow')).toBe('approval-allow');
      let clicked = 0;
      await page.exposeFunction('__markApprovalClick', () => { clicked += 1; });
      await page.evaluate(() => {
        document.querySelector('#approval-allow')!.addEventListener('click', () => {
          (window as any).__markApprovalClick();
        });
      });
      await page.click('#approval-allow');
      expect(clicked).toBe(1);

      // 高风险审批模态的「允许」按钮位于右半（与 420px 抽屉重叠）：新 CSS 下必须命中按钮。
      await page.evaluate(() => { (document.querySelector('#highrisk-mask') as HTMLElement).style.display = 'flex'; });
      expect(await hitId(page, '#highrisk-allow')).toBe('highrisk-allow');
      let highRiskClicked = 0;
      await page.exposeFunction('__markHighRiskClick', () => { highRiskClicked += 1; });
      await page.evaluate(() => {
        document.querySelector('#highrisk-allow')!.addEventListener('click', () => {
          (window as any).__markHighRiskClick();
        });
      });
      await page.click('#highrisk-allow');
      expect(highRiskClicked).toBe(1);

      // 命令面板打开时同样在审批抽屉之上（可命中面板项）。
      await page.evaluate(() => {
        (document.querySelector('#highrisk-mask') as HTMLElement).style.display = 'none';
        (document.querySelector('#palette-mask') as HTMLElement).style.display = 'flex';
      });
      expect(await hitId(page, '#palette-item')).toBe('palette-item');
      await page.evaluate(() => {
        (document.querySelector('#palette-mask') as HTMLElement).style.display = 'none';
        (document.querySelector('#highrisk-mask') as HTMLElement).style.display = 'flex';
      });

      // tender-radar 抽屉/模态覆盖层也要在审批抽屉之上：右侧操作按钮可命中。
      await page.evaluate(() => {
        (document.querySelector('#radar-layer') as HTMLElement).style.display = 'flex';
      });
      expect(await hitId(page, '#radar-drawer-action')).toBe('radar-drawer-action');
      await page.evaluate(() => {
        (document.querySelector('#radar-layer') as HTMLElement).style.display = 'none';
        (document.querySelector('#radar-modal-overlay') as HTMLElement).style.display = 'flex';
      });
      expect(await hitId(page, '#radar-modal-confirm')).toBe('radar-modal-confirm');

      // 反证：把模态/面板/radar 覆盖层 z-index 覆盖回旧值 50（抽屉 51）时，高风险与 radar 按钮都会被抽屉盖住，
      // 证明这条命中测试能真正区分旧行为。
      await page.evaluate(() => {
        const style = document.createElement('style');
        style.textContent = '.ui-modal-mask{z-index:50!important}.ui-palette-mask{z-index:50!important}.layer-overlay,.modal-overlay{z-index:50!important}';
        document.head.appendChild(style);
      });
      expect(await hitId(page, '#highrisk-allow')).not.toBe('highrisk-allow');
      expect(await hitId(page, '#radar-modal-confirm')).not.toBe('radar-modal-confirm');
    } finally {
      await context.close();
    }
  });
});
