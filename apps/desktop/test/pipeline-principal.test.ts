/**
 * 内部 principal（任务 §5 / 设计 §3.3 / 附录 B4）。
 *
 * 断的是"不是裸写路径"：同一个 fence（admission + verifyTarget）、窄白名单、
 * 四处禁写（穿越 / 0 字节 / 无出处 PNG / 无出处 .drawio），被拒时**不落盘**，
 * 且审计顺序可断言（自动：admit → write → audit(allowed)；人工：admit → backup →
 * write → audit(allowed)；被拒：admit 拒 → 无 write → audit(denied)）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { WorkspacePathProbe } from '@sparkii/approval';
import { createWorkspaceFileFence } from '../electron/main/security/workspace-file-service.js';
import {
  createPipelinePrincipal,
  isPipelineWritablePath,
  type PipelinePrincipalIo,
} from '../electron/main/artifacts/pipeline-principal.js';
import { embedFigureProvenance } from '../shared/artifacts/figure-provenance.js';
import { fakePng } from './support/fake-png.js';

function key(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function makeProbe(): WorkspacePathProbe {
  return {
    inspect: async (target) => {
      const abs = resolve(target);
      const exists = existsSync(abs);
      const { statSync } = await import('node:fs');
      return {
        displayPath: target,
        canonicalPath: abs,
        identity: `mock:${key(abs)}`,
        nearestExistingAncestor: abs,
        isDirectory: exists ? statSync(abs).isDirectory() : false,
        isReparsePoint: false,
        exists,
      };
    },
    isSameOrDescendant: async (root, target) => {
      const r = key(root);
      const t = key(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async (left, right) => key(left) === key(right),
  };
}

interface Fixture {
  workspace: string;
  order: string[];
  audits: Array<{ decision?: string; ruleId?: string; actor?: string; action?: string; resource?: string; sessionId?: string; payloadSummary?: string; risk?: string; scope?: string }>;
  principal: ReturnType<typeof createPipelinePrincipal>;
  writeBoard(path: string): void;
}

function setup(): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'pipeline-principal-'));
  const workspace = join(base, 'bid');
  mkdirSync(join(workspace, 'output', 'figures'), { recursive: true });
  mkdirSync(join(workspace, 'output', 'manuscript'), { recursive: true });
  writeFileSync(join(workspace, 'output', 'manuscript', 'x.md'), '# 正文');

  const order: string[] = [];
  const audits: Fixture['audits'] = [];

  const fence = createWorkspaceFileFence({ pathProbe: makeProbe(), protectedRoots: [] } as never);
  const spiedFence = {
    admit: async (root: string, profileId?: string) => {
      order.push('admit');
      return fence.admit(root, profileId);
    },
    verifyTarget: async (ctx: never, rel: string, allowMissing: boolean) => {
      order.push(`verify:${rel}`);
      return fence.verifyTarget(ctx, rel, allowMissing);
    },
  };

  const io: PipelinePrincipalIo = {
    async read(target) {
      try {
        return readFileSync(target);
      } catch {
        return null;
      }
    },
    async write(target, bytes) {
      order.push(`write:${target.replace(/\\/g, '/').split('/').slice(-2).join('/')}`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    },
  };

  const principal = createPipelinePrincipal({
    fence: spiedFence as never,
    audit: {
      append: async (event: never) => {
        const record = event as Fixture['audits'][number];
        audits.push(record);
        order.push(`audit:${record.decision}`);
        return event;
      },
    } as never,
    io,
    now: () => 1_700_000_000_000,
  });

  return {
    workspace,
    order,
    audits,
    principal,
    writeBoard: (path) => writeFileSync(join(workspace, path), 'board'),
  };
}

const baseRequest = (workspace: string, extra: Record<string, unknown>) => ({
  workspaceRoot: workspace,
  workspaceId: 'ws1',
  sessionId: 's1',
  derivedFrom: { specPath: 'output/figures/x.json', specVersion: 'v1' },
  ...extra,
}) as never;

describe('principal 白名单与出处', () => {
  it('自动推导正例：admit → verify → write → audit(allowed)，provenance 落盘', async () => {
    const fixture = setup();
    const png = embedFigureProvenance(fakePng(), { specHash: 'v1', printProfile: 'p', renderer: 'r' });
    const result = await fixture.principal.writeDerived(baseRequest(fixture.workspace, {
      path: 'output/figures/x.png',
      bytesBase64: png.toString('base64'),
    }));
    expect(result.ok).toBe(true);
    expect(fixture.order[0]).toBe('admit');
    expect(fixture.order).toContain('write:figures/x.png');
    expect(fixture.order.at(-1)).toBe('audit:allowed');
    expect(fixture.order.indexOf('write:figures/x.png')).toBeLessThan(fixture.order.indexOf('audit:allowed'));
    const audit = fixture.audits.at(-1)!;
    expect(audit.actor).toBe('artifact-pipeline');
    expect(audit.action).toBe('workspace-file.writeBytes');
    expect(audit.ruleId).toBe('workspace-file.pipeline-derived');
    expect(audit.sessionId).toBe('s1');
    const provenance = JSON.parse(String(audit.payloadSummary));
    expect(provenance).toMatchObject({ workspaceId: 'ws1', specPath: 'output/figures/x.json', specVersion: 'v1' });
    expect(provenance.bytes).toBeGreaterThan(0);
    expect(String(provenance.sha256)).toMatch(/^[0-9a-f]{64}$/);
    expect(audit.risk).toBe('write');
    expect(audit.scope).toBe('workspace');
    expect(existsSync(join(fixture.workspace, 'output/figures/x.png'))).toBe(true);
  });

  it('路径穿越被拒：admission 拒/白名单拒 → 无落盘 → 审计 denied', async () => {
    const fixture = setup();
    const result = await fixture.principal.writeDerived(baseRequest(fixture.workspace, {
      path: 'output/figures/../manuscript/x.md',
      content: 'pwn',
    }));
    expect(result).toMatchObject({ ok: false, code: 'DENIED' });
    expect(fixture.order.some((entry) => entry.startsWith('write:'))).toBe(false);
    expect(fixture.order.at(-1)).toBe('audit:denied');
    expect(fixture.audits.filter((event) => event.decision === 'denied')).toHaveLength(1);
    expect(readFileSync(join(fixture.workspace, 'output/manuscript/x.md'), 'utf8')).toBe('# 正文');
  });

  it('0 字节写被拒（等于变相删除）', async () => {
    const fixture = setup();
    fixture.writeBoard('output/figures/x.png');
    const result = await fixture.principal.writeDerived(baseRequest(fixture.workspace, {
      path: 'output/figures/x.png',
      bytesBase64: '',
    }));
    expect(result).toMatchObject({ ok: false, code: 'INVALID' });
    expect(fixture.order.some((entry) => entry.startsWith('write:'))).toBe(false);
    expect(fixture.order.at(-1)).toBe('audit:denied');
    expect(readFileSync(join(fixture.workspace, 'output/figures/x.png'), 'utf8')).toBe('board');
  });

  it('覆盖无出处 PNG（manual）被拒：verify 之后、write 之前拒绝', async () => {
    const fixture = setup();
    fixture.writeBoard('output/figures/x.png'); // 普通字节 = 人工图
    const result = await fixture.principal.writeDerived(baseRequest(fixture.workspace, {
      path: 'output/figures/x.png',
      bytesBase64: embedFigureProvenance(fakePng(), { specHash: 'v1', printProfile: 'p', renderer: 'r' }).toString('base64'),
    }));
    expect(result).toMatchObject({ ok: false, code: 'MANUAL_CONFLICT' });
    expect(fixture.order).toContain('verify:output/figures/x.png');
    expect(fixture.order.some((entry) => entry.startsWith('write:'))).toBe(false);
    expect(fixture.order.at(-1)).toBe('audit:denied');
    expect(readFileSync(join(fixture.workspace, 'output/figures/x.png'), 'utf8')).toBe('board');
  });

  it('白名单外的 op/path 被拒：.svg / 别的目录 / rename-delete 没有入口', async () => {
    const fixture = setup();
    for (const path of ['output/figures/x.svg', 'output/manuscript/x.md', 'output/figures/.hidden']) {
      expect(isPipelineWritablePath(path), path).toBe(false);
    }
    expect(isPipelineWritablePath('output/figures/x.png')).toBe(true);
    expect(isPipelineWritablePath('output/figures/x.drawio')).toBe(true);
    expect(isPipelineWritablePath('output/.pipeline/manual-backup/x.png.bak')).toBe(true);
    expect(isPipelineWritablePath('output/.pipeline/staging/pending-x.txt')).toBe(true);

    const result = await fixture.principal.writeDerived(baseRequest(fixture.workspace, {
      path: 'output/figures/x.svg',
      content: '<svg/>',
    }));
    expect(result).toMatchObject({ ok: false, code: 'DENIED' });
    expect(existsSync(join(fixture.workspace, 'output/figures/x.svg'))).toBe(false);
    // 没有 rename/delete 变体：api 只有 writeDerived / writeUserConfirmed。
    expect(Object.keys(fixture.principal).sort()).toEqual(['writeDerived', 'writeUserConfirmed']);
  });

  it('.drawio 也判出处：无标记拒绝；有标记可覆盖', async () => {
    const fixture = setup();
    writeFileSync(join(fixture.workspace, 'output/figures/x.drawio'), '<mxfile/>');
    const denied = await fixture.principal.writeDerived(baseRequest(fixture.workspace, {
      path: 'output/figures/x.drawio',
      content: '<mxfile><diagram/></mxfile>',
    }));
    expect(denied).toMatchObject({ ok: false, code: 'MANUAL_CONFLICT' });
    expect(readFileSync(join(fixture.workspace, 'output/figures/x.drawio'), 'utf8')).toBe('<mxfile/>');

    writeFileSync(
      join(fixture.workspace, 'output/figures/x.drawio'),
      '<!-- sparkii-provenance: {"specHash":"v0"} -->\n<mxfile/>',
    );
    const allowed = await fixture.principal.writeDerived(baseRequest(fixture.workspace, {
      path: 'output/figures/x.drawio',
      content: '<mxfile><diagram/></mxfile>',
    }));
    expect(allowed.ok).toBe(true);
  });
});

describe('人工图写回（userConfirmed 令牌）', () => {
  it('带令牌：admit → verify → backup → write → audit(user-confirmed)', async () => {
    const fixture = setup();
    writeFileSync(join(fixture.workspace, 'output/figures/x.png'), 'manual-bytes');
    const png = embedFigureProvenance(fakePng(), { specHash: 'v2', printProfile: 'p', renderer: 'r' });
    const result = await fixture.principal.writeUserConfirmed(baseRequest(fixture.workspace, {
      path: 'output/figures/x.png',
      bytesBase64: png.toString('base64'),
      userConfirmed: { token: 'confirm-1' },
    }));
    expect(result.ok).toBe(true);
    const writes = fixture.order.filter((entry) => entry.startsWith('write:'));
    expect(writes).toHaveLength(2);
    expect(writes[0]).toContain('manual-backup/');
    expect(writes[1]).toContain('figures/x.png');
    expect(fixture.order.at(-1)).toBe('audit:allowed');
    expect(fixture.audits.at(-1)!.ruleId).toBe('workspace-file.pipeline-user-confirmed');
    expect(fixture.order.indexOf(writes[0])).toBeLessThan(fixture.order.indexOf(writes[1]));
    // 备份里是原字节。
    const backups = fixture.order
      .filter((entry) => entry.startsWith('write:'))
      .find((entry) => entry.includes('manual-backup/'))!;
    const backupName = backups.split('manual-backup/')[1];
    expect(readFileSync(join(fixture.workspace, 'output/.pipeline/manual-backup', backupName), 'utf8')).toBe('manual-bytes');
  });

  it('不带令牌：MANUAL_CONFLICT + denied，备份目录无新增，目标未变', async () => {
    const fixture = setup();
    writeFileSync(join(fixture.workspace, 'output/figures/x.png'), 'manual-bytes');
    const result = await fixture.principal.writeUserConfirmed(baseRequest(fixture.workspace, {
      path: 'output/figures/x.png',
      bytesBase64: embedFigureProvenance(fakePng(), { specHash: 'v2', printProfile: 'p', renderer: 'r' }).toString('base64'),
    }));
    expect(result).toMatchObject({ ok: false, code: 'MANUAL_CONFLICT' });
    expect(fixture.order.at(-1)).toBe('audit:denied');
    expect(fixture.order.some((entry) => entry.startsWith('write:'))).toBe(false);
    expect(existsSync(join(fixture.workspace, 'output/.pipeline/manual-backup'))).toBe(false);
    expect(readFileSync(join(fixture.workspace, 'output/figures/x.png'), 'utf8')).toBe('manual-bytes');
  });

  it('无活跃会话（sessionId:null）仍能写：审计 sessionId 缺省，不因为没租约卡死', async () => {
    const fixture = setup();
    const result = await fixture.principal.writeDerived(baseRequest(fixture.workspace, {
      sessionId: null,
      path: 'output/figures/y.png',
      bytesBase64: embedFigureProvenance(fakePng(), { specHash: 'v1', printProfile: 'p', renderer: 'r' }).toString('base64'),
    }));
    expect(result.ok).toBe(true);
    expect(fixture.audits.at(-1)!.sessionId).toBeUndefined();
  });
});
