/**
 * 文本匹配归一化与原文 offset 映射（spec §4.5.1）：
 * - 统一空白（PDF 断行/多空格→单空格）、去零宽字符；
 * - 保留中英文标点；
 * - 同时建归一化串 → 原文 index 映射，回查后可校正为原文 charStart/charEnd。
 */
export interface NormalizedWithMap {
  normalized: string;
  /** map[i] = 归一化串第 i 个 code unit 对应的原文 code unit 起始下标 */
  map: number[];
}

const ZERO_WIDTH = new Set([0x200b, 0x200c, 0x200d, 0xfeff]);

export function normalizeForMatchWithMap(text: string): NormalizedWithMap {
  let normalized = '';
  const map: number[] = [];
  let pendingSpace = false;
  let pendingSpaceIndex = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const code = ch.charCodeAt(0);
    if (ZERO_WIDTH.has(code)) continue;
    if (/\s/.test(ch)) {
      if (normalized.length > 0 && !normalized.endsWith(' ')) {
        pendingSpace = true;
        pendingSpaceIndex = i;
      }
      continue;
    }
    if (pendingSpace) {
      normalized += ' ';
      map.push(pendingSpaceIndex);
      pendingSpace = false;
    }
    normalized += ch;
    map.push(i);
  }
  return { normalized, map };
}

export function normalizeForMatch(text: string): string {
  return normalizeForMatchWithMap(text).normalized;
}

/** 把归一化串 [start, end) 映射回原文区间（返回 UTF-16 offset）。 */
export function mapNormalizedRangeToOriginal(
  value: NormalizedWithMap,
  start: number,
  end: number,
  originalLength: number,
): { charStart: number; charEnd: number } {
  if (start < 0 || end <= start || value.map.length === 0) {
    return { charStart: 0, charEnd: 0 };
  }
  const safeStart = Math.min(start, value.map.length - 1);
  const safeEnd = Math.min(end, value.map.length);
  const charStart = value.map[safeStart] ?? 0;
  const last = value.map[safeEnd - 1];
  const charEnd = last === undefined ? Math.min(charStart, originalLength) : Math.min(originalLength, last + 1);
  return { charStart: Math.max(0, charStart), charEnd: Math.max(charStart, charEnd) };
}

/** 所有 exact 命中起始位置（归一化串上）。 */
export function findAllNormalizedMatches(haystack: string, needle: string): number[] {
  if (!needle) return [];
  const out: number[] = [];
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    out.push(at);
    from = at + Math.max(1, needle.length);
  }
  return out;
}
