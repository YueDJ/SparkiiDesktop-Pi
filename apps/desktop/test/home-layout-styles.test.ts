/**
 * 首页「开工工作台」— 页面随窗口长（样式层契约）。
 *
 * 真机旧账（2026-12-02）：`.home-workspace` 上写着 `max-width: 1180px`，
 * 窗口最大化后整页钉在左上 —— 1920×1080 实测右侧白 460px、下方白 373px；
 * 2560×1440 右侧白 1100px、下方白 733px。下面几条把当时的约束钉死。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(__dirname, '..', 'src', 'platform', 'home.css'), 'utf8');
const rule = (selector: string) => css.slice(css.indexOf(selector), css.indexOf('}', css.indexOf(selector)));
// 只看声明行：注释里会提到旧账的 max-width。
const DECLARED_MAX_WIDTH = /^[ \t]*max-width:/m;

describe('home workspace — 铺满窗口而不是停在左上', () => {
  it('页面宽度不封顶，高度至少占满滚动区', () => {
    const workspace = rule('.home-workspace {');
    expect(workspace).toMatch(/width:\s*100%/);
    expect(workspace).toMatch(/min-height:\s*100%/);
    expect(workspace).not.toMatch(DECLARED_MAX_WIDTH);
    // 最后一行动态吃满剩余高度：不留底部死区。
    expect(workspace).toMatch(/grid-template-rows:\s*auto auto minmax\(0, 1fr\)/);
  });

  it('可读性上限只加在正文文字块上，不加在整页/卡片上', () => {
    expect(rule('.home-continue-copy {')).toMatch(/max-width:\s*72ch/);
    expect(rule('.home-focus {')).not.toMatch(DECLARED_MAX_WIDTH);
    expect(rule('.home-lower {')).not.toMatch(DECLARED_MAX_WIDTH);
  });

  it('大屏按可用宽度长列，而不是拉长同一列', () => {
    // 智能体格子从固定 2 列改成 auto-fit：248px 是真实智能体名放得下的下限。
    expect(css).toMatch(/\.home-platform-grid \{ display: grid; grid-template-columns: repeat\(auto-fit, minmax\(248px, 1fr\)\)/);
    expect(css).toMatch(/\.home-chat-grid \{ display: grid; grid-template-columns: repeat\(auto-fit, minmax\(248px, 1fr\)\)/);
    // 1180 以下仍是单列紧凑行（真机窄窗形态不回退）。
    const narrow = css.slice(css.indexOf('@media (max-width: 1180px)'));
    expect(narrow).toMatch(/\.home-platform-grid \{ grid-template-columns: minmax\(0, 1fr\)/);
  });

  it('最近会话在卡片内部滚，不把整页撑高', () => {
    expect(rule('.home-recent {')).toMatch(/grid-template-rows:\s*auto minmax\(0, 1fr\)/);
    const list = rule('.home-recent-list {');
    expect(list).toMatch(/overflow-y:\s*auto/);
    expect(list).toMatch(/min-height:\s*0/);
  });
});
