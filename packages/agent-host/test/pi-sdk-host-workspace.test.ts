import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentSession, SessionManager } from '@earendil-works/pi-coding-agent';
import { createPiSdkSessionHost, resolveRuntimeAnchorCwd } from '../src/pi-sdk-runtime.js';
import type { PiRuntimeEnvelope } from '../src/pi-runtime-transport.js';

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkill(root: string, name: string): void {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(
    join(root, name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} only.\n---\n# ${name}\n`,
    'utf8',
  );
}

function makeActionTransport() {
  const sent: PiRuntimeEnvelope[] = [];
  const actionRequests: Array<{ toolName: string; args: Record<string, unknown> }> = [];
  let receive: ((envelope: PiRuntimeEnvelope) => void) | undefined;
  const transport = {
    sessionGeneration: 0,
    postMessage: (envelope: PiRuntimeEnvelope) => {
      sent.push(envelope);
      if ('action' in envelope) {
        actionRequests.push({ toolName: envelope.action.toolName, args: envelope.action.args });
        const requestId = envelope.action.requestId;
        const target = String(envelope.action.args.path ?? envelope.action.args.to ?? '');
        queueMicrotask(() => receive?.({
          direction: 'main-to-runtime',
          requestId,
          sessionGeneration: envelope.sessionGeneration ?? 0,
          actionResult: {
            requestId,
            status: 'executed',
            decision: { decision: 'allow', ruleId: 'test.workspace', reason: 'ok' },
            result: { authorized: true, canonicalPath: target },
          },
        }));
      }
    },
    onMessage: (callback: (envelope: PiRuntimeEnvelope) => void) => {
      receive = callback;
      return () => { receive = undefined; };
    },
  };
  return { transport, sent, actionRequests };
}

type ActionCall = { id: string; name: string; params: Record<string, unknown>; ctxCwd?: string };
type ToolOutcome = { name: string; ok: boolean; text?: string; error?: string; isError?: boolean };

function installPromptDriver(actions: ActionCall[], outcomes: ToolOutcome[], captures: Array<Record<string, unknown>> = []) {
  return vi.spyOn(AgentSession.prototype as any, 'prompt').mockImplementation(async function (this: any) {
    captures.push({
      cwd: this.sessionManager.getCwd?.() ?? this.sessionManager.getHeader?.()?.cwd,
      agentsFiles: this.resourceLoader.getAgentsFiles().agentsFiles.map((f: any) => f.path),
      skills: this.resourceLoader.getSkills().skills.map((s: any) => s.name),
    });
    const tools = new Map(this.agent.state.tools.map((tool: any) => [tool.name, tool]));
    for (const action of actions) {
      const tool = tools.get(action.name);
      if (!tool) {
        outcomes.push({ name: action.name, ok: false, error: `missing tool ${action.name}` });
        continue;
      }
      try {
        const result = await tool.execute(
          action.id,
          action.params,
          undefined,
          undefined,
          { cwd: action.ctxCwd ?? '/wrong/apps/desktop' },
        );
        outcomes.push({
          name: action.name,
          ok: true,
          text: result?.content?.map((c: any) => c.text ?? '').join('') ?? '',
          isError: result?.isError === true,
        });
      } catch (error) {
        outcomes.push({ name: action.name, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
  });
}

describe('real pi sdk host workspace resolution and context isolation', () => {
  it('resolves relative tools against workspaceRoot when session ctx.cwd is the app anchor, across configure/newSession and old JSONL switchSession', async () => {
    const agentDir = tempDir('pi-host-agent-');
    const anchor = tempDir('apps-desktop-anchor-');
    const ws1 = tempDir('ws-one-');
    const ws2 = tempDir('ws-two-');
    mkdirSync(join(ws1, 'input'), { recursive: true });
    mkdirSync(join(ws2, 'input'), { recursive: true });
    writeFileSync(join(ws1, 'project.json'), '{"name":"one"}', 'utf8');
    writeFileSync(join(ws1, 'input', 'manifest.md'), '# list one', 'utf8');
    writeFileSync(join(ws1, 'input', 'requirements.json'), '{"old":true}', 'utf8');
    writeFileSync(join(ws2, 'project.json'), '{"name":"two"}', 'utf8');
    writeFileSync(join(ws2, 'input', 'manifest.md'), '# list two', 'utf8');

    const { transport, actionRequests } = makeActionTransport();
    const host = await createPiSdkSessionHost({ transport, cwd: anchor, agentDir });
    await host.configureSaddle({
      cwd: anchor,
      workspaceRoot: ws1,
      tools: ['read', 'ls', 'write', 'edit', 'delete', 'move'],
    });

    const wrongCwd = tempDir('legacy-apps-desktop-');
    const outcomes: ToolOutcome[] = [];
    const captures: Array<Record<string, unknown>> = [];
    const actions: ActionCall[] = [
      { id: 'c-ls', name: 'ls', params: { path: 'input' }, ctxCwd: wrongCwd },
      { id: 'c-read', name: 'read', params: { path: 'project.json' }, ctxCwd: wrongCwd },
      {
        id: 'c-write',
        name: 'write',
        params: { path: 'output/notes.md', content: 'x' },
        ctxCwd: wrongCwd,
      },
      {
        id: 'c-edit',
        name: 'edit',
        params: { path: 'input/requirements.json', edits: [{ oldText: 'true', newText: 'false' }] },
        ctxCwd: wrongCwd,
      },
      { id: 'c-delete', name: 'delete', params: { path: 'generated' }, ctxCwd: wrongCwd },
      { id: 'c-move', name: 'move', params: { from: 'a.txt', to: 'b.txt' }, ctxCwd: wrongCwd },
    ];
    installPromptDriver(actions, outcomes, captures);

    await host.current().prompt('run-one', { originToken: 'origin-one' });
    await vi.waitFor(() => expect(outcomes).toHaveLength(actions.length));

    const readOutcome = outcomes.find((o) => o.name === 'read' && o.text?.includes('one'));
    expect(readOutcome).toBeTruthy();
    const lsOutcome = outcomes.find((o) => o.name === 'ls');
    expect(lsOutcome?.text).toContain('manifest.md');
    expect(lsOutcome?.isError).not.toBe(true);
    expect(outcomes).toHaveLength(actions.length);
    expect(outcomes.every((o) => o.ok && !o.isError)).toBe(true);

    expect(actionRequests).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolName: 'ls', args: expect.objectContaining({ path: join(ws1, 'input') }) }),
      expect.objectContaining({ toolName: 'read', args: expect.objectContaining({ path: join(ws1, 'project.json') }) }),
      expect.objectContaining({ toolName: 'write', args: expect.objectContaining({ path: join(ws1, 'output', 'notes.md') }) }),
      expect.objectContaining({ toolName: 'edit', args: expect.objectContaining({ path: join(ws1, 'input', 'requirements.json'), content: '{"old":false}' }) }),
      expect.objectContaining({ toolName: 'delete', args: expect.objectContaining({ path: join(ws1, 'generated') }) }),
      expect.objectContaining({ toolName: 'move', args: expect.objectContaining({ from: join(ws1, 'a.txt'), to: join(ws1, 'b.txt') }) }),
    ]));
    expect(actionRequests.every((req) => !String(req.args.path ?? req.args.to ?? req.args.from ?? '').includes(wrongCwd))).toBe(true);

    // Same slot/session reconfigured for another workspace (configure_session / relocation).
    const beforeReconfigure = actionRequests.length;
    await host.configureSaddle({
      cwd: anchor,
      workspaceRoot: ws2,
      tools: ['read', 'ls', 'write', 'edit', 'delete', 'move'],
    });
    await host.newSession();
    await host.configureSaddle({
      cwd: anchor,
      workspaceRoot: ws2,
      tools: ['read', 'ls', 'write', 'edit', 'delete', 'move'],
    });
    const crossActions: ActionCall[] = [
      { id: 'c2-write', name: 'write', params: { path: 'input/requirements.json', content: '{}' }, ctxCwd: wrongCwd },
      { id: 'c2-read', name: 'read', params: { path: 'input/manifest.md' }, ctxCwd: wrongCwd },
    ];
    installPromptDriver(crossActions, outcomes, captures);
    await host.current().prompt('run-two', { originToken: 'origin-two' });
    await vi.waitFor(() => expect(outcomes.length).toBe(actions.length + crossActions.length));
    expect(actionRequests.slice(beforeReconfigure)).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolName: 'write', args: expect.objectContaining({ path: join(ws2, 'input', 'requirements.json') }) }),
      expect.objectContaining({ toolName: 'read', args: expect.objectContaining({ path: expect.stringContaining(join(ws2, 'input')) }) }),
    ]));
    expect(outcomes.at(-1)?.text).toContain('list two');

    // Legacy JSONL header cwd=apps/desktop: switchSession still resolves tools against ws2.
    const oldCwd = tempDir('legacy-jsonl-cwd-');
    writeFileSync(join(oldCwd, 'AGENTS.md'), '# repo agents canary', 'utf8');
    const legacyManager = SessionManager.create(oldCwd, join(agentDir, 'sessions'));
    legacyManager.appendMessage({ role: 'user', content: 'legacy', timestamp: Date.now() });
    const legacyFile = legacyManager.getSessionFile() as string;
    expect(readFileSync(legacyFile, 'utf8').split('\n')[0]).toContain(oldCwd.replace(/\\/g, '\\\\'));
    await host.switchSession(legacyFile);
    const legacyActions: ActionCall[] = [
      { id: 'c3-write', name: 'write', params: { path: 'project.json', content: '{"name":"two"}' }, ctxCwd: oldCwd },
    ];
    const outcomeStart = outcomes.length;
    installPromptDriver(legacyActions, outcomes, captures);
    await host.current().prompt('run-three', { originToken: 'origin-three' });
    await vi.waitFor(() => expect(outcomes.length).toBe(outcomeStart + 1));
    expect(actionRequests.at(-1)).toEqual(expect.objectContaining({
      toolName: 'write',
      args: expect.objectContaining({ path: join(ws2, 'project.json') }),
    }));
    expect(captures.at(-1)?.cwd).toBe(oldCwd);
    expect(captures.at(-1)?.agentsFiles).toEqual([]);
  });

  it('uses a controlled anchor cwd by default and never loads old cwd AGENTS.md or .pi skills', async () => {
    const agentDir = tempDir('pi-host-isolation-');
    const anchor = tempDir('apps-desktop-');
    const oldCwd = tempDir('old-apps-desktop-');
    const profileSkills = tempDir('profile-skills-');
    writeSkill(profileSkills, 'profile-only-skill');
    writeSkill(join(oldCwd, '.pi', 'skills'), 'rogue-project-skill');
    writeFileSync(join(oldCwd, 'AGENTS.md'), '# rogue project instructions', 'utf8');
    writeFileSync(join(oldCwd, '.pi', 'settings.json'), '{"cacheWarming":"streaming"}', 'utf8');

    // Explicit temp agentDir without cwd -> stable controlled anchor under agentDir.
    expect(resolveRuntimeAnchorCwd(agentDir)).toBe(join(agentDir, 'runtime-anchor'));

    const { transport } = makeActionTransport();
    const host = await createPiSdkSessionHost({ transport, agentDir });
    await host.configureSaddle({
      tools: ['read'],
      skillsDir: profileSkills,
      cwd: anchor,
      workspaceRoot: oldCwd,
      systemPrompt: 'saddle prompt',
    });
    await host.newSession();

    const outcomes: ToolOutcome[] = [];
    const captures: Array<Record<string, unknown>> = [];
    installPromptDriver([], outcomes, captures);
    await host.current().prompt('hi', { originToken: 'origin-anchor' });
    await vi.waitFor(() => expect(captures).toHaveLength(1));
    expect(captures[0].cwd).toBe(join(agentDir, 'runtime-anchor'));
    expect(captures[0].agentsFiles).toEqual([]);
    expect(captures[0].skills).toContain('profile-only-skill');
    expect(captures[0].skills).not.toContain('rogue-project-skill');

    // Old JSONL session whose header cwd is apps/desktop: project resources stay out.
    const legacyManager = SessionManager.create(oldCwd, join(agentDir, 'sessions'));
    legacyManager.appendMessage({ role: 'user', content: 'legacy', timestamp: Date.now() });
    const legacyFile = legacyManager.getSessionFile() as string;
    await host.switchSession(legacyFile);
    installPromptDriver([], outcomes, captures);
    await host.current().prompt('hi', { originToken: 'origin-legacy' });
    await vi.waitFor(() => expect(captures).toHaveLength(2));
    expect(captures[1].cwd).toBe(oldCwd);
    expect(captures[1].agentsFiles).toEqual([]);
    expect(captures[1].skills).toContain('profile-only-skill');
    expect(captures[1].skills).not.toContain('rogue-project-skill');
  });
});
