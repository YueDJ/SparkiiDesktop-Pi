/**
 * Product-language labels for the bid-writing agent's tools (declared in
 * `agent/tools.yaml`). 标书作者读时间线时应该看到"写入文件"，而不是 `write`。
 *
 * 与招标雷达的 `components/tool-labels.ts` 同一套约定：聊天副本（standard-chat-bid.tsx）
 * 从同目录的 `./tool-labels.js` 取 `toolLabel`，工具集各写各的人话文案，组件正文只有一份。
 * 没有条目的工具保留原名，不硬编一个假动作。
 */
const LABELS: Record<string, string> = {
  read: '读取文件',
  ls: '列出目录',
  find: '查找文件',
  grep: '搜索文件内容',
  write: '写入文件',
  edit: '修改文件',
  delete: '删除文件',
  move: '移动文件',
  'knowledge.search': '检索知识库',
  'report.export': '导出报告',
};

export function toolLabel(toolName: string): string {
  return LABELS[toolName] ?? toolName;
}
