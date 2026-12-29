import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BASH_TTL_COMMAND_PLACEHOLDER,
  SESSION_BASH_COMMAND_MAX_BYTES,
  SESSION_CONTENT_TTL_DAYS,
  SESSION_TOOL_RESULT_MAX_BYTES,
  WRITE_REFERENCE_NOTE,
  normalizeHistoryMessagesForProvider,
  redactSessionEntryForPersistence,
} from '../src/session-content-policy.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const NOW = 1_800_000_000_000;
const OLD = NOW - (SESSION_CONTENT_TTL_DAYS + 1) * 24 * 60 * 60 * 1000;
const FRESH = NOW - 2 * 24 * 60 * 60 * 1000;

function assistantToolCall(name: string, args: Record<string, unknown>, ts = FRESH) {
  return {
    type: 'message', id: 'a1', parentId: null, timestamp: new Date(ts).toISOString(),
    message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name, arguments: args }] },
  };
}

function toolResult(toolName: string, text: string, ts = FRESH) {
  return {
    type: 'message', id: 'r1', parentId: 'a1', timestamp: new Date(ts).toISOString(),
    message: { role: 'toolResult', toolCallId: 'c1', toolName, content: [{ type: 'text', text }] },
  };
}

function argsOf(entry: unknown): Record<string, unknown> {
  const rec = entry as any;
  return rec.message.content[0].arguments;
}

function resultTextOf(entry: unknown): string {
  const rec = entry as any;
  return rec.message.content[0].text;
}

describe('session content policy constants', () => {
  it('uses the spec values', () => {
    expect(SESSION_CONTENT_TTL_DAYS).toBe(30);
    expect(SESSION_TOOL_RESULT_MAX_BYTES).toBe(256 * 1024);
    expect(SESSION_BASH_COMMAND_MAX_BYTES).toBe(64 * 1024);
    expect(WRITE_REFERENCE_NOTE).toBe('正文已引用化，需要时请重新 read 该文件');
  });
});

describe('write/edit reference redaction', () => {
  it('P2-A1 write reference keeps path+sha256+bytes+lineCount and drops content', () => {
    const content = 'line-1\nline-2\n';
    const entry = assistantToolCall('write', { path: 'C:/ws/a.txt', content });
    const out = redactSessionEntryForPersistence(entry, NOW);
    expect(out.changed).toBe(true);
    expect(JSON.stringify(out.value)).not.toContain('line-1');
    expect(argsOf(out.value)).toEqual({
      path: 'C:/ws/a.txt', sha256: sha(content), bytes: Buffer.byteLength(content, 'utf8'),
      lineCount: 3, redacted: true, note: WRITE_REFERENCE_NOTE,
    });
    // 不修改原对象
    expect((entry as any).message.content[0].arguments.content).toBe(content);
    // 幂等
    const again = redactSessionEntryForPersistence(out.value, NOW);
    expect(again.changed).toBe(false);
  });

  it('P2-A1 edit reference keeps hashes/ranges and drops oldText/newText', () => {
    const entry = assistantToolCall('edit', {
      path: 'C:/ws/a.txt',
      edits: [
        { oldText: 'old-1\nold-2', newText: 'new-1' },
        { oldText: 'tail-old', newText: 'tail-new\ntail-2' },
      ],
    });
    const out = redactSessionEntryForPersistence(entry, NOW);
    expect(out.changed).toBe(true);
    const text = JSON.stringify(out.value);
    expect(text).not.toContain('old-1');
    expect(text).not.toContain('new-1');
    expect(text).not.toContain('tail-old');
    const args = argsOf(out.value);
    expect(args.path).toBe('C:/ws/a.txt');
    expect(args.redacted).toBe(true);
    expect(args.note).toBe(WRITE_REFERENCE_NOTE);
    expect(args.sha256Before).toBe(sha('old-1\nold-2\u0000tail-old'));
    expect(args.sha256After).toBe(sha('new-1\u0000tail-new\ntail-2'));
    expect(args.bytesBefore).toBe(Buffer.byteLength('old-1\nold-2', 'utf8') + Buffer.byteLength('tail-old', 'utf8'));
    expect(args.bytesAfter).toBe(Buffer.byteLength('new-1', 'utf8') + Buffer.byteLength('tail-new\ntail-2', 'utf8'));
    expect(args.edits).toEqual([
      {
        range: { startLine: 1, endLine: 2 },
        oldTextSha256: sha('old-1\nold-2'), newTextSha256: sha('new-1'),
        oldBytes: Buffer.byteLength('old-1\nold-2', 'utf8'), newBytes: Buffer.byteLength('new-1', 'utf8'),
      },
      {
        range: { startLine: 1, endLine: 1 },
        oldTextSha256: sha('tail-old'), newTextSha256: sha('tail-new\ntail-2'),
        oldBytes: Buffer.byteLength('tail-old', 'utf8'), newBytes: Buffer.byteLength('tail-new\ntail-2', 'utf8'),
      },
    ]);
    expect(redactSessionEntryForPersistence(out.value, NOW).changed).toBe(false);
  });

  it('uses top-level startLine/endLine as edit range fallback when per-edit range is absent', () => {
    const entry = assistantToolCall('edit', {
      path: 'C:/ws/a.txt', startLine: 5, endLine: 9,
      edits: [{ oldText: 'one\ntwo', newText: 'three' }],
    });
    const out = redactSessionEntryForPersistence(entry, NOW);
    expect((argsOf(out.value).edits as any[])[0].range).toEqual({ startLine: 5, endLine: 9 });
  });

  it('write/edit toolResult keeps only ok/path/bytes/backupPath metadata and is idempotent', () => {
    const writeResult = toolResult('write', JSON.stringify({ ok: true, path: 'C:/ws/a.txt', bytes: 12, backupPath: 'C:/b/a', content: 'SECRET_CONTENT' }));
    const out = redactSessionEntryForPersistence(writeResult, NOW);
    expect(out.changed).toBe(true);
    expect(resultTextOf(out.value)).not.toContain('SECRET_CONTENT');
    expect(JSON.parse(resultTextOf(out.value))).toEqual({ ok: true, path: 'C:/ws/a.txt', bytes: 12, backupPath: 'C:/b/a' });
    const again = redactSessionEntryForPersistence(out.value, NOW);
    expect(again.changed).toBe(false);
    expect(again.value).toEqual(out.value);
  });

  it('item332: Pi native write/edit plain-text acknowledgements are not treated as serialization failures', () => {
    for (const [toolName, text] of [
      ['write', 'Successfully wrote to C:/ws/a.txt'],
      ['write', 'Successfully wrote 123 bytes to C:/ws/a.txt'],
      ['edit', 'Successfully replaced 2 block(s) in C:/ws/a.txt.'],
    ] as const) {
      const entry = toolResult(toolName, text);
      const out = redactSessionEntryForPersistence(entry, NOW);
      expect(out.changed, text).toBe(false);
      expect(out.errors, text).toBeUndefined();
      expect(out.value, text).toBe(entry);
    }
  });

  it('B-item371: legacy/unrecognized plain-text write/edit toolResults are safely omitted without serialize-error errors', () => {
    for (const [toolName, text] of [
      ['write', 'LEGACY_WRITE_BODY_SECRET'],
      ['edit', 'Successfully replaced 1 block(s) in C:/ws/a.txt.\nRAW_EDIT_BODY_SECRET'],
    ] as const) {
      const out = redactSessionEntryForPersistence(toolResult(toolName, text), NOW);
      expect(out.changed, text).toBe(true);
      expect(out.errors, text).toBeUndefined();
      expect(out.action, text).toBe('omitted');
      expect(JSON.stringify(out.value), text).not.toContain('SECRET');
      expect(JSON.stringify(out.value), text).not.toContain('serialize-error');
      // 已经是中性省略标记后再次处理：幂等且不再报错
      const again = redactSessionEntryForPersistence(out.value, NOW);
      expect(again.changed).toBe(false);
      expect(again.errors).toBeUndefined();
    }
  });

  it('B-item371: isError write/edit results keep bounded readable summaries with zero error-center errors', () => {
    for (const [toolName, text] of [
      ['edit', 'Could not find the exact text in C:/ws/secret-name.txt. The old text must match exactly.'],
      ['edit', 'Found 2 occurrences in C:/ws/a.txt; specify more context.'],
      ['write', 'Error: EACCES: permission denied, open C:/Users/alice/confidential/a.txt'],
      ['write', 'Operation aborted'],
      ['write', '写入未执行:denied:用户拒绝'],
      ['edit', '编辑未执行:failed:越界'],
    ] as const) {
      const entry = { ...toolResult(toolName, text), message: { ...(toolResult(toolName, text) as any).message, isError: true } };
      const out = redactSessionEntryForPersistence(entry, NOW);
      expect(out.errors, text).toBeUndefined();
      expect(out.error, text).toBeUndefined();
      expect(JSON.stringify(out.value), text).not.toContain('serialize-error');
      const result = resultTextOf(out.value);
      expect(result.length, text).toBeLessThanOrEqual(1100);
      expect(result, text).not.toContain('\u0000');
      // 保留可读失败语义（或明确省略占位），绝不出现「内容序列化失败」误导。
      expect(result, text).not.toContain('内容序列化失败');
      if (out.changed) expect(result.length, text).toBeGreaterThan(0);
    }
  });

  it('B-item371 details: scrubs write/edit toolResult details.diff/patch while keeping ack + safe metadata, idempotent', () => {
    const ack = 'Successfully replaced 1 block(s) in C:/ws/a.txt.';
    const entry = {
      ...toolResult('edit', ack),
      message: {
        ...(toolResult('edit', ack) as any).message,
        details: {
          diff: '+SECRET_NEW_LINE\n-SECRET_OLD_LINE',
          patch: '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-SECRET_OLD_LINE\n+SECRET_NEW_LINE',
          firstChangedLine: 12,
        },
      },
    };
    const out = redactSessionEntryForPersistence(entry as any, NOW);
    expect(out.errors).toBeUndefined();
    expect(out.changed).toBe(true);
    expect(out.action).toBe('omitted');
    expect(resultTextOf(out.value)).toBe(ack);
    expect(JSON.stringify(out.value)).not.toContain('SECRET_');
    const details = (out.value as any).message.details;
    expect(details.firstChangedLine).toBe(12);
    expect(details.redacted).toBe('omitted');
    expect(details.diff).toBeUndefined();
    expect(details.patch).toBeUndefined();
    const again = redactSessionEntryForPersistence(out.value, NOW);
    expect(again.changed).toBe(false);
    expect(again.errors).toBeUndefined();
  });

  it('B-item371 details: legacy marker content still scrubs nested details and non-object details fail closed', () => {
    const marker = JSON.stringify({ redacted: 'serialize-error', note: '内容序列化失败，已省略原始正文' });
    const legacy = {
      ...toolResult('edit', marker),
      message: { ...(toolResult('edit', marker) as any).message, details: { patch: 'RAW_DIFF_SECRET', nested: { body: 'NESTED_SECRET' } } },
    };
    const out = redactSessionEntryForPersistence(legacy as any, NOW);
    expect(out.errors).toBeUndefined();
    expect(JSON.stringify(out.value)).not.toContain('RAW_DIFF_SECRET');
    expect(JSON.stringify(out.value)).not.toContain('NESTED_SECRET');
    expect(JSON.stringify(out.value)).not.toContain('serialize-error');
    expect(redactSessionEntryForPersistence(out.value, NOW).changed).toBe(false);

    const stringDetails = {
      ...toolResult('write', 'Successfully wrote to C:/ws/a.txt'),
      message: { ...(toolResult('write', 'Successfully wrote to C:/ws/a.txt') as any).message, details: 'RAW_DETAILS_SECRET' },
    };
    const stringOut = redactSessionEntryForPersistence(stringDetails as any, NOW);
    expect(JSON.stringify(stringOut.value)).not.toContain('RAW_DETAILS_SECRET');
    expect(stringOut.action).toBe('omitted');
  });

  it('B-item371 details: provider history normalization strips nested diff/patch too', () => {
    const message = {
      role: 'toolResult', toolCallId: 'c1', toolName: 'edit',
      content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in C:/ws/a.txt.' }],
      details: { diff: '+SECRET', patch: 'PATCH_SECRET', firstChangedLine: 3 },
    };
    const out = normalizeHistoryMessagesForProvider([
      { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'edit', arguments: { path: 'a.txt', edits: [{ oldText: 'a', newText: 'b' }] } }] },
      message,
    ]);
    const text = JSON.stringify(out);
    expect(text).not.toContain('SECRET');
    expect(text).toContain('firstChangedLine');
    const normalizedResult = (out as any[]).find((m) => m.role === 'toolResult');
    expect(normalizedResult.content[0].text).toContain('Successfully replaced 1 block');
    expect(JSON.stringify(normalizeHistoryMessagesForProvider(out))).toBe(text);
  });

  it('B-item371: fail-safe covers non-array toolResult content, malformed marker and non-text parts with diagnostics only', () => {
    for (const toolName of ['write', 'edit']) {
      const stringResult = redactSessionEntryForPersistence({
        type: 'message', id: 'r-string', timestamp: new Date(FRESH).toISOString(),
        message: { role: 'toolResult', toolCallId: 'c1', toolName, content: 'RAW_CONTENT_SECRET' },
      }, NOW);
      expect(stringResult.changed).toBe(true);
      expect(JSON.stringify(stringResult.value)).not.toContain('RAW_CONTENT_SECRET');
      expect(stringResult.errors).toBeUndefined();
      expect(stringResult.diagnostic?.code).toBe('write-result-content-not-array');
      expect(redactSessionEntryForPersistence(stringResult.value, NOW).changed).toBe(false);
    }
    const markerSubstring = redactSessionEntryForPersistence(toolResult('write', '{"redacted":"serialize-error" RAW_BODY_SECRET_BROKEN'), NOW);
    expect(markerSubstring.changed).toBe(true);
    expect(JSON.stringify(markerSubstring.value)).not.toContain('RAW_BODY_SECRET_BROKEN');
    expect(markerSubstring.errors).toBeUndefined();
    expect(JSON.stringify(markerSubstring.value)).not.toContain('serialize-error');
    expect(redactSessionEntryForPersistence(markerSubstring.value, NOW).changed).toBe(false);

    const oddParts = redactSessionEntryForPersistence({
      type: 'message', id: 'r-odd', timestamp: new Date(FRESH).toISOString(),
      message: {
        role: 'toolResult', toolCallId: 'c1', toolName: 'write',
        content: [{ type: 'text', text: '{"redacted":"serialize-error" RAW_ONE' }, { type: 'text', text: 123 }, { type: 'image', data: 'RAW_IMAGE_SECRET' }],
      },
    } as any, NOW);
    expect(oddParts.changed).toBe(true);
    expect(oddParts.errors).toBeUndefined();
    expect(JSON.stringify(oddParts.value)).not.toContain('RAW_');
    expect(redactSessionEntryForPersistence(oddParts.value, NOW).changed).toBe(false);
  });

  it('B-item371: malformed write/edit arguments fail closed to omitted placeholders without serialize-error', () => {
    const writeBad = redactSessionEntryForPersistence(assistantToolCall('write', {
      path: 'C:/ws/a.txt', content: { secret: 'RAW_WRITE_OBJECT' } as unknown as string,
    }), NOW);
    expect(writeBad.changed).toBe(true);
    expect(writeBad.error).toBeUndefined();
    expect(writeBad.errors).toBeUndefined();
    expect(JSON.stringify(writeBad.value)).not.toContain('RAW_WRITE_OBJECT');
    expect(argsOf(writeBad.value)).toMatchObject({ path: 'C:/ws/a.txt', redacted: 'omitted' });
    expect(JSON.stringify(writeBad.value)).not.toContain('serialize-error');
    expect(redactSessionEntryForPersistence(writeBad.value, NOW).changed).toBe(false);

    const editBad = redactSessionEntryForPersistence(assistantToolCall('edit', {
      path: 'C:/ws/a.txt',
      edits: [{ oldText: 'VALID_OLD_SECRET', newText: 'x' }, { oldText: 123, newText: 'y' }],
    }), NOW);
    expect(editBad.changed).toBe(true);
    expect(editBad.error).toBeUndefined();
    expect(JSON.stringify(editBad.value)).not.toContain('VALID_OLD_SECRET');
    expect(argsOf(editBad.value)).toMatchObject({ path: 'C:/ws/a.txt', redacted: 'omitted' });
    expect(redactSessionEntryForPersistence(editBad.value, NOW).changed).toBe(false);

    const stringArgs = assistantToolCall('write', 'RAW_STRING_ARGS' as unknown as Record<string, unknown>);
    const stringOut = redactSessionEntryForPersistence(stringArgs, NOW);
    expect(stringOut.changed).toBe(true);
    expect(stringOut.error).toBeUndefined();
    expect(JSON.stringify(stringOut.value)).not.toContain('RAW_STRING_ARGS');
    expect(argsOf(stringOut.value)).toMatchObject({ redacted: 'omitted' });
  });
});

describe('read/bash truncation and TTL', () => {
  it('caps total persisted bytes across multiple text parts of one toolResult', () => {
    const entry = {
      type: 'message', id: 'r-multi', parentId: 'a1', timestamp: new Date(FRESH).toISOString(),
      message: {
        role: 'toolResult', toolCallId: 'c-multi', toolName: 'read',
        content: [
          { type: 'text', text: 'A'.repeat(SESSION_TOOL_RESULT_MAX_BYTES - 1000) },
          { type: 'text', text: 'B'.repeat(2000) },
        ],
      },
    };
    const out = redactSessionEntryForPersistence(entry, NOW);
    expect(out.changed).toBe(true);
    const total = (out.value as any).message.content.reduce(
      (sum: number, part: any) => sum + Buffer.byteLength(part.text ?? '', 'utf8'), 0,
    );
    expect(total).toBeLessThanOrEqual(SESSION_TOOL_RESULT_MAX_BYTES);
    expect(JSON.stringify(out.value)).toContain('[truncated: totalBytes=');
    expect(redactSessionEntryForPersistence(out.value, NOW).changed).toBe(false);
  });

  it('P2-A2 truncates oversized read and bash outputs to <=256KiB with totalBytes/sha256 marker', () => {
    const huge = 'R'.repeat(SESSION_TOOL_RESULT_MAX_BYTES + 5000);
    for (const toolName of ['read', 'bash']) {
      const out = redactSessionEntryForPersistence(toolResult(toolName, huge), NOW);
      const text = resultTextOf(out.value);
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(SESSION_TOOL_RESULT_MAX_BYTES);
      expect(text).toMatch(/\[truncated: totalBytes=\d+, sha256=[0-9a-f]{64}\]$/);
      expect(text).toContain(`totalBytes=${Buffer.byteLength(huge, 'utf8')}`);
      expect(text).toContain(`sha256=${sha(huge)}`);
      expect(redactSessionEntryForPersistence(out.value, NOW).changed).toBe(false);
    }
  });

  it('P2-A2 truncates bash command >64KiB with commandSha256/commandLength/truncated', () => {
    const command = `echo ${'x'.repeat(SESSION_BASH_COMMAND_MAX_BYTES + 1000)}`;
    const out = redactSessionEntryForPersistence(assistantToolCall('bash', { command }), NOW);
    const args = argsOf(out.value);
    expect(Buffer.byteLength(String(args.command), 'utf8')).toBeLessThanOrEqual(SESSION_BASH_COMMAND_MAX_BYTES);
    expect(args.commandSha256).toBe(sha(command));
    expect(args.commandLength).toBe(Buffer.byteLength(command, 'utf8'));
    expect(args.truncated).toBe(true);
    expect(redactSessionEntryForPersistence(out.value, NOW).changed).toBe(false);
  });

  it('P2-A3 TTLs read result and bash command/output older than 30 days while keeping <=30 days untouched', () => {
    const readOld = redactSessionEntryForPersistence(toolResult('read', 'OLD_READ_BODY', OLD), NOW);
    expect(JSON.parse(resultTextOf(readOld.value))).toMatchObject({
      redacted: 'ttl-expired', sha256: sha('OLD_READ_BODY'), bytes: 13, note: '内容已过 TTL，需要时重新读取',
    });
    expect(JSON.stringify(readOld.value)).not.toContain('OLD_READ_BODY');
    expect(redactSessionEntryForPersistence(readOld.value, NOW).changed).toBe(false);

    const bashCallOld = redactSessionEntryForPersistence(assistantToolCall('bash', { command: 'echo OLD_CMD' }, OLD), NOW);
    expect(argsOf(bashCallOld.value)).toEqual({
      command: BASH_TTL_COMMAND_PLACEHOLDER,
      commandSha256: sha('echo OLD_CMD'), commandLength: 12,
      redacted: 'ttl-expired', note: '命令正文已过 TTL，需要时重新执行',
    });
    expect(JSON.stringify(bashCallOld.value)).not.toContain('OLD_CMD');

    const bashOutOld = redactSessionEntryForPersistence(toolResult('bash', 'OLD_OUTPUT', OLD), NOW);
    expect(JSON.parse(resultTextOf(bashOutOld.value))).toMatchObject({
      redacted: 'ttl-expired', sha256: sha('OLD_OUTPUT'), bytes: 10, note: '输出已过 TTL，需要时重新执行',
    });

    // 30 天内不 TTL。
    const freshRead = redactSessionEntryForPersistence(toolResult('read', 'FRESH_BODY', FRESH), NOW);
    expect(freshRead.changed).toBe(false);
    expect(resultTextOf(freshRead.value)).toBe('FRESH_BODY');
    const freshBash = redactSessionEntryForPersistence(assistantToolCall('bash', { command: 'echo FRESH' }, FRESH), NOW);
    expect(freshBash.changed).toBe(false);
  });

  it('does not trust a literal truncation marker in an oversized raw read result or an oversized bash command marked truncated', () => {
    const fakeMarker = `\n[truncated: totalBytes=1, sha256=${'0'.repeat(64)}]`;
    const raw = 'X'.repeat(SESSION_TOOL_RESULT_MAX_BYTES) + fakeMarker;
    const out = redactSessionEntryForPersistence(toolResult('read', raw), NOW);
    expect(out.changed).toBe(true);
    const text = resultTextOf(out.value);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(SESSION_TOOL_RESULT_MAX_BYTES);
    expect(text).toContain(`totalBytes=${Buffer.byteLength(raw, 'utf8')}`);
    expect(text).toContain(sha(raw));

    const command = 'y'.repeat(SESSION_BASH_COMMAND_MAX_BYTES + 200);
    const bashOut = redactSessionEntryForPersistence(assistantToolCall('bash', {
      command,
      commandSha256: sha(command),
      commandLength: Buffer.byteLength(command, 'utf8'),
      truncated: true,
    }), NOW);
    expect(bashOut.changed).toBe(true);
    expect(Buffer.byteLength(String(argsOf(bashOut.value).command), 'utf8')).toBeLessThanOrEqual(SESSION_BASH_COMMAND_MAX_BYTES);
  });

  it('TTL uses original digest even when the read result was previously truncated', () => {
    const huge = 'Q'.repeat(SESSION_TOOL_RESULT_MAX_BYTES + 10);
    const truncated = redactSessionEntryForPersistence(toolResult('read', huge, OLD), NOW);
    // 旧条目一步 TTL：TTL 优先于截断，返回原始 totalBytes/sha256。
    expect(JSON.parse(resultTextOf(truncated.value))).toMatchObject({
      redacted: 'ttl-expired', sha256: sha(huge), bytes: Buffer.byteLength(huge, 'utf8'),
    });
  });
});

describe('legacy approval removal and fail-safe behavior', () => {
  it('marks approval_required / approval_resolved custom entries for removal', () => {
    for (const customType of ['approval_required', 'approval_resolved']) {
      const out = redactSessionEntryForPersistence({ type: 'custom', id: 'c', customType, data: {} }, NOW);
      expect(out.remove).toBe(true);
      expect(out.changed).toBe(true);
    }
  });

  it('leaves unknown entries and unrelated messages untouched', () => {
    const unknown = { type: 'future_entry', payload: { content: 'keep-me' } };
    expect(redactSessionEntryForPersistence(unknown, NOW)).toMatchObject({ value: unknown, changed: false, action: 'unchanged' });
    const user = { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } };
    expect(redactSessionEntryForPersistence(user, NOW)).toMatchObject({ value: user, changed: false, action: 'unchanged' });
  });
});

describe('context projection normalization', () => {
  it('rebuilds schema-valid placeholders for redacted write/edit, keeps TTL bash, pairs toolResults, and is idempotent', () => {
    const writeArgs = { path: 'a.txt', sha256: 'a'.repeat(64), bytes: 1, lineCount: 1, redacted: true };
    const editArgs = { path: 'b.txt', sha256After: 'b'.repeat(64), redacted: true, edits: [{ range: { startLine: 1, endLine: 1 }, oldTextSha256: 'b'.repeat(64), newTextSha256: 'c'.repeat(64) }] };
    const bashArgs = { commandSha256: 'c'.repeat(64), commandLength: 3, redacted: 'ttl-expired' };
    const messages = [
      { role: 'assistant', content: [
        { type: 'toolCall', id: '1', name: 'write', arguments: writeArgs },
        { type: 'toolCall', id: '2', name: 'edit', arguments: editArgs },
        { type: 'toolCall', id: '3', name: 'bash', arguments: bashArgs },
      ] },
      { role: 'toolResult', toolCallId: '3', toolName: 'bash', content: [{ type: 'text', text: '{\"redacted\":\"ttl-expired\",\"sha256\":\"e\",\"bytes\":5,\"note\":\"输出已过 TTL\"}' }] },
    ];
    const normalized = normalizeHistoryMessagesForProvider(messages) as any[];
    const calls = normalized[0].content as any[];
    expect(calls[0].arguments.path).toBe('a.txt');
    expect(typeof calls[0].arguments.content).toBe('string');
    expect(calls[0].arguments.content).toContain('历史写入正文已省略');
    expect(calls[1].arguments.path).toBe('b.txt');
    expect(Array.isArray(calls[1].arguments.edits)).toBe(true);
    expect(typeof calls[1].arguments.edits[0].oldText).toBe('string');
    expect(typeof calls[1].arguments.edits[0].newText).toBe('string');
    expect(calls[2].arguments.command).toBe(BASH_TTL_COMMAND_PLACEHOLDER);
    expect(calls[2].arguments.commandSha256).toBe('c'.repeat(64));
    const toolResults = normalized.filter((m: any) => m.role === 'toolResult');
    expect(toolResults.map((m: any) => m.toolCallId).sort()).toEqual(['1', '2', '3']);
    expect(toolResults.find((m: any) => m.toolCallId === '3').content[0].text).toContain('ttl-expired');
    expect(JSON.stringify(normalized)).not.toContain('serialize-error');
    // 不修改原数组对象；输出幂等
    expect((messages[0] as any).content[0].arguments.note).toBeUndefined();
    expect((messages[0] as any).content[2].arguments.command).toBeUndefined();
    const again = normalizeHistoryMessagesForProvider(normalized);
    expect(JSON.stringify(again)).toBe(JSON.stringify(normalized));
  });

  it('B5 replaces a non-placeholder TTL bash command with the synthetic placeholder even when note exists', () => {
    const rawArgs = {
      command: 'echo RAW_OLD_SECRET', commandSha256: 'c'.repeat(64), commandLength: 18,
      redacted: 'ttl-expired', note: '命令正文已过 TTL，需要时重新执行',
    };
    const messages = [{ role: 'assistant', content: [{ type: 'toolCall', id: '1', name: 'bash', arguments: rawArgs }] }];
    const normalized = normalizeHistoryMessagesForProvider(messages) as any[];
    expect(normalized[0].content[0].arguments.command).toBe(BASH_TTL_COMMAND_PLACEHOLDER);
    expect(normalized[0].content[0].arguments.commandSha256).toBe('c'.repeat(64));
    expect(JSON.stringify(normalized)).not.toContain('RAW_OLD_SECRET');
    expect(rawArgs.command).toBe('echo RAW_OLD_SECRET');
  });
});
