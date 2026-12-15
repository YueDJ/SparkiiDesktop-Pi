/**
 * Tools the bid-writing agent may use inside its fixed workspace.
 *
 * File writes/deletes go through the generic P1 workspace IPC from the
 * renderer (user edits) and through these Pi tools (agent edits). Both paths
 * are fenced by Workspace Admission and audited; neither creates an Approval
 * Proposal for in-workspace CRUD (2026-10-21 capability-boundary model).
 *
 * `document.read`（主进程解析 PDF/Word/Excel）只读授权范围（工作区 / 会话输入 /
 * 临时区），是标书旅程第 1 步“读招标文件”的入口。
 */
export const bidWritingAgentTools = [
  'read',
  'ls',
  'write',
  'edit',
  'delete',
  'move',
  'document.read',
  'knowledge.search',
  'report.export',
];
