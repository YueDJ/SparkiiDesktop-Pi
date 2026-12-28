import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPiRuntimeTools, actionResultToToolResult } from '../src/pi-runtime-tools.js';
import { declareExternalTool } from '@sparkii/connectors';

describe('buildPiRuntimeTools unified requestAction', () => {
  it('routes every external/connector/memory tool through requestAction without propose/connectorRead', async () => {
    const handler = vi.fn();
    const tools = ['report.export', 'personal.notes.save', 'tender.generate_analysis', 'knowledge.search', 'document.read', 'memory_forget'].map((name) =>
      declareExternalTool({
        name, description: 'x', params: { type: 'object', properties: {} },
        sideEffect: name.includes('read') ? 'read' : 'write',
      } as any, handler),
    );
    const requestAction = vi.fn(async () => ({
      requestId: 'c1', status: 'executed' as const,
      decision: { decision: 'allow' as const, ruleId: 'platform.connector-read', reason: 'ok' },
      result: { ok: true, images: [{ data: 'AAA', mimeType: 'image/png', page: 1 }] },
    }));
    for (const tool of tools) {
      const [def] = buildPiRuntimeTools({ tools: [tool], requestAction });
      await def.execute('c1', { query: 'x' });
    }
    expect(requestAction).toHaveBeenCalledTimes(tools.length);
    expect(handler).not.toHaveBeenCalled();
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'pi-runtime-tools.ts'), 'utf8');
    expect(src).not.toContain('opts.propose');
    expect(src).not.toContain('connectorWriteProposal');
    expect(src).not.toContain('connectorRead');
    const registrySrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'tool-registry.ts'), 'utf8');
    expect(registrySrc).not.toContain('propose:');
    expect(registrySrc).not.toContain('connectorRead');
  });

  it('exposes a promptSnippet so runtime tools appear in Pi system prompt <tools> section', () => {
    const tool = declareExternalTool({
      name: 'knowledge.search',
      description: '在知识库中检索与查询最相关的条款片段。',
      params: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      sideEffect: 'read',
    } as any, vi.fn());
    const [def] = buildPiRuntimeTools({ tools: [tool], requestAction: vi.fn() });
    expect(def.name).toBe('knowledge_search');
    expect(def.promptSnippet).toContain('知识库');
  });

  it('maps denied/failed action results to tool error and never calls handler', async () => {
    const handler = vi.fn();
    const tool = declareExternalTool({ name: 'tender.status', description: 'x', params: { type: 'object', properties: {} }, sideEffect: 'write' } as any, handler);
    const requestAction = vi.fn(async () => ({
      requestId: 'c1', status: 'denied' as const,
      decision: { decision: 'deny' as const, ruleId: 'profile.tool-not-declared', reason: 'not declared' },
      error: { code: 'TOOL_NOT_DECLARED', message: 'not declared' },
    }));
    const [def] = buildPiRuntimeTools({ tools: [tool], requestAction });
    const out = await def.execute('c1', {});
    expect(out.isError).toBe(true);
    expect(out.content[0]?.type).toBe('text');
    expect((out.content[0] as { text: string }).text).toContain('TOOL_NOT_DECLARED');
    expect(handler).not.toHaveBeenCalled();
  });

  it('forwards executionHints and images gate through unified action result mapping', async () => {
    const read = declareExternalTool({
      name: 'document.read', description: 'read', host: 'main', sideEffect: 'read',
      params: { type: 'object', properties: {} },
    } as any, vi.fn());
    const requestAction = vi.fn(async (req: any) => ({
      requestId: req.requestId, status: 'executed' as const,
      decision: { decision: 'allow' as const, ruleId: 'workspace.read', reason: 'ok' },
      result: { ok: true, data: { text: 'ok' }, images: [{ data: 'AAA', mimeType: 'image/png', page: 1 }] },
    }));
    const [def] = buildPiRuntimeTools({ tools: [read], requestAction });
    const out = await def.execute('c1', { documents: ['a.pdf'] }, undefined, undefined, {
      model: { input: ['text'], inputLimits: { images: { resize: { maxWidth: 1200, jpegQuality: 70 } } } },
    });
    expect(requestAction).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'document.read', args: { documents: ['a.pdf'] },
      executionHints: { supportsImages: false, imageLimits: { maxWidth: 1200, jpegQuality: 70 } },
    }));
    expect(JSON.stringify(out.content)).not.toContain('AAA');
    const denied = actionResultToToolResult({
      requestId: 'c2', status: 'denied',
      decision: { decision: 'deny', ruleId: 'x', reason: 'nope' },
      error: { code: 'ACTION_DENIED', message: 'nope' },
    });
    expect(denied.isError).toBe(true);
  });
});
