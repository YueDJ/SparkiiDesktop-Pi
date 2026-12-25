export const P0B_UNIFIED_TOOL_NAMES = [
  'tender.search', 'tender.get', 'analysis.get', 'news.list',
  'sources.health', 'knowledge.search', 'personal.notes.get', 'radar.view.get',
  'tender.generate_analysis', 'tender.status', 'tender.claim', 'tender.feedback',
  'personal.notes.save', 'personal.manual.update', 'personal.followup', 'bid.create_project',
  'report.export',
  'document.read',
  'knowledge.fetch_document',
  'memory_search', 'memory_remember', 'memory_forget',
] as const;
export const P0B_UNIFIED_TOOLS: ReadonlySet<string> = new Set<string>(P0B_UNIFIED_TOOL_NAMES);
export type LegacyProposalRejection = { rejected: true; error: { code: 'TOOL_ROUTE_MIGRATED' | 'TOOL_NOT_DECLARED'; message: string } };
export function rejectLegacyProposalTool(toolName: string, declaredTools: ReadonlySet<string>): LegacyProposalRejection | null {
  if (P0B_UNIFIED_TOOLS.has(toolName)) {
    return { rejected: true, error: { code: 'TOOL_ROUTE_MIGRATED', message: `${toolName} already routes through the unified action engine` } };
  }
  if (!declaredTools.has(toolName.toLowerCase())) {
    return { rejected: true, error: { code: 'TOOL_NOT_DECLARED', message: `${toolName} is not declared for the current profile` } };
  }
  return null;
}
export function isP0bUnifiedTool(toolName: string): boolean { return P0B_UNIFIED_TOOLS.has(toolName); }
