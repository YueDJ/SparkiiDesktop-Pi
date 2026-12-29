import { describe, it, expect } from 'vitest';
import { present, partitionApprovals, PREVIEW_VISIBLE_LINES } from '../src/trust/present.js';

describe('present', () => {
  it('uses summary as-is and falls back when blank', () => {
    expect(present({ summary: '写入 hello.txt', risk: 'write' }).title).toBe('写入 hello.txt');
    expect(present({ summary: '  ', risk: 'write' }).title).toBe('需要你确认');
    expect(present({ summary: '', risk: 'write' }).title).toBe('需要你确认');
  });

  it('does not infer preview from payload.diff', () => {
    const proposal = { summary: '写入 a.txt', risk: 'write', payload: { diff: '--- a/a.txt\n+++ b/a.txt\n+hi' } };
    expect(present(proposal).preview.kind).toBe('none');
    expect(present(proposal).preview.lines).toEqual([]);
  });

  it('truncates preview to five visible lines', () => {
    const lines = ['1', '2', '3', '4', '5', '6', '7', '8'];
    const vm = present({ summary: '写入 a.txt', risk: 'write', preview: { kind: 'diff', lines } });
    expect(PREVIEW_VISIBLE_LINES).toBe(5);
    expect(vm.preview.kind).toBe('diff');
    expect(vm.preview.lines).toEqual(lines);
    expect(vm.preview.visibleLines).toEqual(['1', '2', '3', '4', '5']);
    expect(vm.preview.hiddenCount).toBe(3);
  });

  it('sends high-risk to a modal with risk, countdown and note', () => {
    const vm = present({ summary: '永久删除 reports/', risk: 'high-risk', preview: { kind: 'text', lines: ['$ rm -rf reports'] } });
    expect(vm.chrome).toEqual({ mode: 'modal', showRisk: true, showCountdown: true, showNote: true });
    expect(vm.subtitle).toBe('高风险操作，可能影响应用数据/系统/凭据，每次都会再次询问');
    expect(vm.preview.kind).toBe('text');
  });

  it('treats write as a routine panel without a visible countdown', () => {
    const vm = present({ summary: '写入 hello.txt', risk: 'write' });
    expect(vm.chrome).toEqual({ mode: 'panel', showRisk: false, showCountdown: false, showNote: false });
    expect(vm.subtitle).toBeNull();
  });

  it('uses reject / allow / confirm-allow labels', () => {
    const vm = present({ summary: 'x', risk: 'write' });
    expect(vm.actions).toMatchObject({
      reject: '拒绝', allow: '允许', confirmAllow: '再次确认允许',
      allowOnce: '允许', session: null, trustDir: null,
    });
  });

  it('offers session memory only for ordinary shell and trust-dir only for external path writes', () => {
    const base = { summary: 'x', risk: 'write', preview: { kind: 'text', lines: [] } };
    const shell = present({ ...base, targetSystem: 'platform:process.exec', capability: 'process.exec', memoryEligible: 'session-shell', risk: 'write' });
    expect(shell.actions.session).toBe('本会话允许普通 Shell');
    expect(shell.actions.trustDir).toBeNull();
    const external = present({ ...base, capability: 'fs.write', resourceKind: 'path', memoryEligible: null, risk: 'write' });
    expect(external.actions.trustDir).toBe('信任此目录');
    expect(external.actions.allowOnce).toBe('仅本次');
    expect(external.actions.session).toBeNull();
    const high = present({ ...base, risk: 'high-risk', highRiskCategory: 'app-data' });
    expect(high.subtitle).toContain('高风险操作，可能影响应用数据/系统/凭据，每次都会再次询问');
    expect(high.highRiskCategory).toBe('app-data');
    expect(high.actions.session).toBeNull();
    expect(high.actions.trustDir).toBeNull();
  });

  it('offers session-tool memory but never trust-dir for connector/plugin tools (including P2 pending)', () => {
    const base = { summary: 'x', risk: 'write', preview: { kind: 'text', lines: [] } };
    const sessionTool = present({ ...base, capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: 'session-tool', scope: 'plugin' });
    expect(sessionTool.actions.session).toBe('本会话允许此工具');
    expect(sessionTool.actions.trustDir).toBeNull();
    const connector = present({ ...base, capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: null });
    expect(connector.actions.session).toBeNull();
    expect(connector.actions.trustDir).toBeNull();
    const p2 = present({ ...base, id: 'p2', parentProposalId: 'p1', parentActionId: 'a1', capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: null, timeoutMs: 60_000 });
    expect(p2.chrome.mode).toBe('panel');
    expect(p2.actions.session).toBeNull();
    expect(p2.actions.trustDir).toBeNull();
  });

  it('presents real tender high-risk and plugin personal proposals without session/trust buttons', () => {
    const tender = present({
      summary: '生成团队详评', risk: 'high-risk', capability: 'connector.invoke', resourceKind: 'connector',
      memoryEligible: null, highRiskCategory: 'cost', preview: { kind: 'text', lines: ['预计成本 ¥2 · 约 1–3 分钟 · 缓存优先'] },
    });
    expect(tender.chrome.mode).toBe('modal');
    expect(tender.actions.session).toBeNull();
    expect(tender.actions.trustDir).toBeNull();
    const personal = present({
      summary: '保存笔记', risk: 'write', capability: 'connector.invoke', resourceKind: 'connector-target',
      memoryEligible: 'session-tool', scope: 'plugin', preview: { kind: 'text', lines: [] },
    });
    expect(personal.actions.session).toBe('本会话允许此工具');
    expect(personal.actions.trustDir).toBeNull();
  });

  it('requireApproval is individual-only: never offers trust-dir/session memory or dead noise-reduction hints', () => {
    const vm = present({
      summary: '写入外部文件', risk: 'write', ruleId: 'profile.require-approval',
      capability: 'fs.write', resourceKind: 'path', memoryEligible: null, individualOnly: true,
      preview: { kind: 'text', lines: ['C:/outside/a.txt'] },
    });
    expect(vm.individualOnly).toBe(true);
    expect(vm.actions.session).toBeNull();
    expect(vm.actions.trustDir).toBeNull();
    expect(vm.actions.allowOnce).toBe('仅本次');
    expect(vm.noiseHint).toContain('Profile 要求每次确认');
    expect(vm.noiseHint).toContain('不可批量');
    expect(vm.noiseHint).not.toContain('信任此目录');
    expect(vm.subtitle).toContain('每次确认');
  });

  it('partitions pending proposals by chrome mode', () => {
    const write = { id: 'w', summary: '写入', risk: 'write' };
    const high = { id: 'h', summary: '删除', risk: 'high-risk' };
    expect(partitionApprovals([write, high])).toEqual({ routine: [write], highRisk: [high] });
    expect(partitionApprovals([{ id: 'r', summary: '读', risk: 'read' }]).routine).toHaveLength(1);
  });
});
