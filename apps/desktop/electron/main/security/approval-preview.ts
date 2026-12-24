import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import type { SecurityAction } from '@sparkii/approval';

const OTHER_WORKSPACE = /\/Sparkii\/workspaces\/([^/]+)\/([^/]+)/i;

export async function buildApprovalPreview(action: SecurityAction): Promise<string[]> {
  const lines: string[] = [];
  for (const resource of action.resources) {
    if (resource.kind !== 'path') continue;
    lines.push(`目标: ${resource.value}`);
    if (action.capability === 'fs.write') {
      const info = await lstat(resource.value).catch(() => undefined);
      if (!info) {
        lines.push('目标尚不存在（将创建新文件）');
      } else if (info.isDirectory()) {
        lines.push('目标是目录');
      } else {
        const buffer = await readFile(resource.value);
        const sha256 = createHash('sha256').update(buffer).digest('hex');
        lines.push(`已存在文件：${buffer.length} bytes，sha256: ${sha256}`);
        lines.push('--- 旧文件前 20 行 ---');
        lines.push(...buffer.toString('utf8').split(/\r?\n/).slice(0, 20));
      }
    }
    // 统一按正斜杠匹配（大小写不敏感），信任目录内的其他智能体工作区也要提示。
    const normalized = resource.value.replace(/\\/g, '/');
    const match = OTHER_WORKSPACE.exec(normalized);
    if (match && resource.scope !== 'workspace') {
      const agentId = match[1];
      const projectKey = match[2];
      lines.push(agentId === action.agentId
        ? `可能影响项目 ${projectKey}`
        : `可能影响其他智能体 ${agentId} 的项目 ${projectKey}`);
    }
  }
  return lines;
}
