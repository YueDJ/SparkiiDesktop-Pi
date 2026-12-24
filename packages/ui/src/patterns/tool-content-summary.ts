const BASH_TTL_COMMAND_PLACEHOLDER = '<命令正文已过 TTL，已省略>';
const TRUNCATION_MARKER_RE = /\[truncated: totalBytes=(\d+), sha256=([0-9a-f]{64})\]$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function shortHash(value: unknown): string {
  return typeof value === 'string' && value.length >= 12 ? value.slice(0, 12) : String(value ?? '');
}

function rangeText(args: Record<string, unknown>): string {
  if (!Array.isArray(args.edits)) return '';
  const ranges = args.edits.flatMap((edit) => {
    if (!isRecord(edit) || !isRecord(edit.range)) return [];
    const start = Number(edit.range.startLine);
    const end = Number(edit.range.endLine);
    return Number.isFinite(start) && Number.isFinite(end) ? [`${start}-${end}`] : [];
  });
  return ranges.length ? `行 ${ranges.join(',')}` : '';
}

export function summarizeToolInput(toolName: string, input: unknown): string {
  const rec = isRecord(input) ? input : {};
  const path = typeof rec.path === 'string' ? rec.path : '';
  const looksLikeEdit = rec.redacted === true && (Array.isArray(rec.edits) || typeof rec.sha256After === 'string');
  const looksLikeWrite = rec.redacted === true && !looksLikeEdit && (typeof rec.sha256 === 'string' || typeof rec.lineCount === 'number');
  if ((toolName === 'write' && rec.redacted === true) || looksLikeWrite) {
    return `已引用化 · ${path} · sha256:${shortHash(rec.sha256)} · ${String(rec.bytes ?? 0)} B · ${String(rec.lineCount ?? 0)} 行`;
  }
  if ((toolName === 'edit' && rec.redacted === true) || looksLikeEdit) {
    const range = rangeText(rec);
    return `已引用化 · ${path} · ${(Array.isArray(rec.edits) ? rec.edits.length : 0)} 处 · sha256→${shortHash(rec.sha256After)} · ${String(rec.bytesAfter ?? 0)} B${range ? ` · ${range}` : ''}`;
  }
  if (toolName === 'bash' || rec.redacted === 'ttl-expired' || (rec.truncated === true && typeof rec.commandSha256 === 'string')) {
    if (rec.redacted === 'ttl-expired') {
      return `TTL 已过期 · sha256:${shortHash(rec.commandSha256)} · ${String(rec.commandLength ?? 0)} B · ${BASH_TTL_COMMAND_PLACEHOLDER}`;
    }
    if (rec.truncated === true) {
      return `已截断 · sha256:${shortHash(rec.commandSha256)} · ${String(rec.commandLength ?? 0)} B`;
    }
    return typeof rec.command === 'string' ? rec.command : '';
  }
  if (path) return path;
  return '';
}

export function summarizeToolResult(result: unknown): string | undefined {
  const texts = extractResultTexts(result);
  if (!texts.length) return undefined;
  for (const text of texts) {
    const truncation = TRUNCATION_MARKER_RE.exec(text);
    if (truncation) {
      return `已截断 · 原始 ${truncation[1]} B · sha256:${shortHash(truncation[2])}`;
    }
  }
  for (const text of texts) {
    try {
      const parsed = JSON.parse(text);
      if (isRecord(parsed) && parsed.redacted === 'ttl-expired') {
        return `TTL 已过期 · sha256:${shortHash(parsed.sha256)} · ${String(parsed.bytes ?? 0)} B`;
      }
    } catch {
      // 非 JSON 正文：继续检查其余 part。
    }
  }
  return undefined;
}

function extractResultTexts(result: unknown): string[] {
  if (typeof result === 'string') return [result];
  if (!isRecord(result)) return [];
  const texts: string[] = [];
  const pushContent = (content: unknown): void => {
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') texts.push(part.text);
    }
  };
  pushContent(result.content);
  if (isRecord(result.message)) pushContent(result.message.content);
  if (typeof result.output === 'string') texts.push(result.output);
  return texts;
}
