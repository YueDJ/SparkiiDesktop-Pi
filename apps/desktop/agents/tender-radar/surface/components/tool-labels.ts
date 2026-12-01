/**
 * Product-language labels for the radar agent's tools (declared in `agent/tools.yaml`,
 * mirrored by `agent/capabilities.ts`). A tender specialist must be able to read the
 * timeline: the raw identifiers (`radar.view.get`, `personal.notes.save`) are internal
 * names, so the chat surface renders these short verbs instead.
 *
 * A tool without a label is a platform tool the radar agent does not declare; it keeps
 * its own name rather than pretending to be something else.
 */
const LABELS: Record<string, string> = {
  'tender.search': '检索商机',
  'tender.get': '读取商机详情',
  'analysis.get': '读取团队详评',
  'news.list': '读取产业动态',
  'sources.health': '检查数据源',
  'knowledge.search': '检索知识库',
  'tender.generate_analysis': '生成团队详评',
  'tender.claim': '认领商机',
  'tender.status': '更新跟进状态',
  'tender.feedback': '提交详评反馈',
  'personal.notes.get': '读取我的补充',
  'personal.notes.save': '保存我的补充',
  'personal.manual.update': '更新本地商机',
  'personal.followup': '起草跟进话术',
  'radar.view.get': '查看当前界面',
  'bid.create_project': '创建投标项目',
};

export function radarToolLabel(toolName: string): string {
  return LABELS[toolName] ?? toolName;
}
