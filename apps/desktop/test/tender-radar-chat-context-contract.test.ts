// @vitest-environment node
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TENDER_RADAR_TOOL_DECLARATIONS } from '@sparkii/connectors';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const system = readFileSync(join(root, 'agents/tender-radar/agent/prompts/system.md'), 'utf8');
const tool = (name: string) => TENDER_RADAR_TOOL_DECLARATIONS.find((declaration) => declaration.name === name)!;

describe('tender radar chat context contract', () => {
  it('tool descriptions state that visible[] rows are readable without selecting first', () => {
    for (const name of ['tender.get', 'analysis.get']) {
      const description = tool(name).description;
      expect(description).toMatch(/radar\.view\.get|visible/i);
      expect(description).toMatch(/selected/i);
      expect(description).toMatch(/null|without selecting|not required|no need to select/i);
      expect(description).not.toMatch(/exact targetTenderId/i);
    }
  });

  it('radar.view.get description states the 30-row window, truncation, row-number misalignment and all three contextModes', () => {
    const description = tool('radar.view.get').description;
    expect(description).toMatch(/30/);
    expect(description).toMatch(/100/);
    expect(description).toMatch(/window/i);
    expect(description).toMatch(/truncated/i);
    expect(description).toMatch(/row number|screen row/i);
    expect(description).toMatch(/contextMode/i);
    expect(description).toMatch(/list/);
    expect(description).toMatch(/tender/);
    expect(description).toMatch(/none/);
    expect(description).toMatch(/counts/i);
    expect(description).toMatch(/scope/i);
    expect(description).toMatch(/privacy/i);
    expect(description).not.toMatch(/use tender\.search then/i);
  });

  it('tender.search description explains privacy-limited search instead of claiming not-found', () => {
    const description = tool('tender.search').description;
    expect(description).toMatch(/private context/i);
    expect(description).toMatch(/disabled/i);
    expect(description).toMatch(/not.*not found|does not exist|limited/i);
    expect(description).toMatch(/radar\.view\.get|visible/i);
  });

  it('system prompt covers visible-without-selection, window/truncation, contextMode, fetch order and honest privacy wording', () => {
    expect(system).toContain('数据边界');
    expect(system).toMatch(/不需要.*点选|不得要求用户先.*点选|无需.*点选/);
    expect(system).toMatch(/selected.*null/);
    expect(system).toMatch(/30/);
    expect(system).toMatch(/100/);
    expect(system).toMatch(/屏幕行号/);
    expect(system).toMatch(/contextMode/);
    expect(system).toMatch(/list/);
    expect(system).toMatch(/tender/);
    expect(system).toMatch(/none/);
    expect(system).toMatch(/counts.*scope.*privacy/);
    expect(system).toMatch(/历史/);
    expect(system).toMatch(/查不到/);
    expect(system).toMatch(/错误码|CONNECTOR_DENIED/);
    expect(system).toMatch(/JSON/);
  });
});
