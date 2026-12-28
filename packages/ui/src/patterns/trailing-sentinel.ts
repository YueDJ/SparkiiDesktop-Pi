const DONE_SENTINEL = '[DONE]';
export const PLATFORM_GATEWAY_PROVIDER_ID = 'sparkii-gateway';

export type DoneSentinelSource = 'platform' | 'local' | 'unknown';

/** Only exact platform provider gets sentinel cleanup; local providers are never touched. */
export function doneSentinelSourceForProvider(provider?: string | null): DoneSentinelSource {
  if (!provider) return 'unknown';
  return provider === PLATFORM_GATEWAY_PROVIDER_ID ? 'platform' : 'local';
}

function hasUnclosedCodeFence(text: string): boolean {
  let openFence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(`{3,}|~{3,})/.exec(line);
    if (!match) continue;
    const marker = match[1][0];
    if (openFence === null) openFence = marker;
    else if (openFence === marker) openFence = null;
  }
  return openFence !== null;
}

/**
 * Defensive cleanup for the legacy platform gateway bug that appended the transport sentinel
 * `[DONE]` as model text. Source-aware and conservative:
 *  - local provider output is never modified;
 *  - unknown source only collapses output that consists solely of sentinel tokens;
 *  - platform source only removes a trailing sentinel block that is directly adjacent to
 *    non-whitespace text (`你好[DONE]`) or starts a line (`line\n[DONE]`), never inside an
 *    unclosed code fence, and never a normal body mention (`结束标记是 [DONE]`, `data: [DONE]`).
 */
export function stripTrailingDoneSentinels(
  input: string,
  source: DoneSentinelSource = 'unknown',
): string {
  if (typeof input !== 'string' || input.length === 0 || source === 'local') return input;
  const trimmed = input.trim();
  if (/^(?:\s*\[DONE\])+\s*$/.test(trimmed)) return '';
  if (source !== 'platform') return input;
  if (hasUnclosedCodeFence(input)) return input;
  let out = input;
  let changed = false;
  for (;;) {
    const match = /(\[DONE\])+(\s*)$/.exec(out);
    if (!match) break;
    const before = out.slice(0, match.index);
    const atLineStart = before.length === 0 || /\r?\n[ \t]*$/.test(before);
    const directlyAdjacent = before.length > 0 && !/\s$/.test(before);
    if (!atLineStart && !directlyAdjacent) break;
    out = atLineStart
      ? before.replace(/(?:\r?\n)[ \t]*$/, '')
      : before.replace(/[ \t]+$/, '');
    changed = true;
  }
  return changed ? out : input;
}

export function stripDoneSentinelsForProvider(input: string, provider?: string | null): string {
  return stripTrailingDoneSentinels(input, doneSentinelSourceForProvider(provider));
}
