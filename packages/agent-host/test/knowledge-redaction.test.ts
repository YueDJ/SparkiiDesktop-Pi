import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import {
  redactKnowledgeMessageForPersistence,
  wrapSessionManagerPersistence,
} from '../src/knowledge-redaction.js';

const BODY = 'GenerativeAl 检索正文片段';

function userMessage(text: string) {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() };
}

function knowledgeToolResult() {
  return {
    role: 'toolResult',
    toolCallId: 'call-1',
    toolName: 'knowledge_search',
    content: [{
      type: 'text',
      text: JSON.stringify({
        ok: true,
        data: {
          chunks: [
            { documentId: 'd1', documentName: 'AI Engineering.pdf', datasetId: 'test', content: BODY },
          ],
          documents: [{ documentId: 'd1', documentName: 'AI Engineering.pdf', datasetId: 'test' }],
        },
      }),
    }],
    timestamp: Date.now(),
  };
}

let dir = '';
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = '';
});

describe('knowledge redaction before persistence', () => {
  it('keeps the body in memory for the current turn but never writes it to the real session jsonl', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-redact-'));
    const manager = SessionManager.create(dir, dir);
    const file = manager.getSessionFile();
    manager.appendMessage(userMessage('what is ai engineering?') as never);
    wrapSessionManagerPersistence(manager);
    const toolMessage = knowledgeToolResult();
    manager.appendMessage(toolMessage as never);
    const raw = await readFile(file!, 'utf8');
    expect(raw).not.toContain(BODY);
    expect(raw).toContain('redacted');
    expect(raw).toContain('AI Engineering.pdf');
    expect(raw).toContain('hits');
    // 当前轮内存里的工具结果仍保留正文（模型回答需要）。
    expect(JSON.stringify(toolMessage)).toContain(BODY);
  });

  it('control: without wrapping, the same message leaves the body on disk', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-redact-control-'));
    const manager = SessionManager.create(dir, dir);
    const file = manager.getSessionFile();
    manager.appendMessage(userMessage('what is ai engineering?') as never);
    manager.appendMessage(knowledgeToolResult() as never);
    const raw = await readFile(file!, 'utf8');
    expect(raw).toContain(BODY);
  });

  it('does not mutate non-knowledge messages when redacting a copy', () => {
    const message = { role: 'toolResult', toolCallId: 'c', toolName: 'read', content: [{ type: 'text', text: 'plain' }] };
    const { value, changed } = redactKnowledgeMessageForPersistence(message);
    expect(changed).toBe(false);
    expect(value).toBe(message);
  });
});
