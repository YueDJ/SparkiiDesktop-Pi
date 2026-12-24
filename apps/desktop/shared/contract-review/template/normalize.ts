/**
 * 模板文本归一化与占位符字面段匹配（spec §4.11.2）。
 * 纯函数；无 Node/Electron/网络依赖。
 */
export const PLACEHOLDER_SPLIT_RE = /(?:_{2,}|\(\s*\)|【\s*】|\[\s*\]|待填|待补充|待填写)/g;

export const DEFAULT_BLANK_PATTERNS: string[] = [
  '_{2,}',
  '＿{2,}',
  '（\\s*）',
  '\\(\\s*\\)',
  '【\\s*】',
  '\\[\\s*\\]',
  '待填',
  '待补充',
  '待填写',
];

/**
 * 模板文本归一化：Unicode NFKC → 去全部空白 → 去 Unicode P 类标点（保留 % 与币种符号；
 * ￥ 经 NFKC 统一为 ¥）→ 仅拉丁字母 toLowerCase。
 */
export function normalizeTemplateText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .replace(/\p{P}/gu, (ch) => (ch === '%' ? ch : ''))
    .toLowerCase();
}

/** 按占位符（`_{2,}`/全角下划线/空括号/方括号/待填等）拆分模板条款字面段。 */
export function splitTemplateLiteralSegments(text: string): string[] {
  const normalized = text.normalize('NFKC').replace(PLACEHOLDER_SPLIT_RE, '\u0000');
  return normalized
    .split('\u0000')
    .map((segment) => normalizeTemplateText(segment))
    .filter((segment) => segment.length > 0);
}

export function containsInOrder(haystack: string, segments: readonly string[]): boolean {
  if (segments.length === 0) return true;
  let from = 0;
  for (const segment of segments) {
    const at = haystack.indexOf(segment, from);
    if (at < 0) return false;
    from = at + segment.length;
  }
  return true;
}

/** 合同条款文本是否按顺序包含模板字面段（allow_fillable_values: 占位填入值不误报）。 */
export function templateClauseMatchesContract(
  templateText: string,
  contractText: string,
  minLiteralChars = 1,
): { matched: boolean; literalSegments: string[] } {
  const segments = splitTemplateLiteralSegments(templateText)
    .filter((segment) => segment.length >= Math.max(1, minLiteralChars));
  if (segments.length === 0) {
    // 模板条款全部是占位符/空文本：视为匹配（无可比字面内容）。
    return { matched: true, literalSegments: segments };
  }
  return {
    matched: containsInOrder(normalizeTemplateText(contractText), segments),
    literalSegments: segments,
  };
}
