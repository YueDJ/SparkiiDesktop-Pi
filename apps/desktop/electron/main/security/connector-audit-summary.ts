import { createHash } from 'node:crypto';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export function documentReadAuditSummary(args: Record<string, unknown>, result: unknown): string {
  const documents = Array.isArray(args.documents) ? args.documents : [];
  const ok = Boolean(result && typeof result === 'object' && (result as { ok?: boolean }).ok);
  return JSON.stringify({ documents: documents.length, ok, tools: ['document.read'] });
}
export function searchAuditSummary(query: string, data: unknown): string {
  const rec = data && typeof data === 'object' ? data as { chunks?: unknown[]; documents?: unknown[] } : {};
  return JSON.stringify({ queryLength: query.length, querySha256: sha(query), chunks: rec.chunks?.length ?? 0, documents: rec.documents?.length ?? 0 });
}
export function ontologyAuditSummary(toolName: string, args: Record<string, unknown>, result: unknown): string {
  const query = typeof args.query === 'string' ? args.query : '';
  const ok = Boolean(result && typeof result === 'object' && (result as { ok?: boolean }).ok);
  return JSON.stringify({ toolName, ok, queryLength: query.length, querySha256: sha(query) });
}
