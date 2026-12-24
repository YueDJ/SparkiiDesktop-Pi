import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import type { ResourceRef, SecurityAction } from '@sparkii/approval';

const MAX_PREVIEW_BYTES = 64 * 1024;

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
        const hash = createHash('sha256');
        let size = 0;
        let previewBytes = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of createReadStream(resource.value)) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          size += buffer.length;
          hash.update(buffer);
          if (previewBytes < MAX_PREVIEW_BYTES) {
            const slice = buffer.subarray(0, MAX_PREVIEW_BYTES - previewBytes);
            chunks.push(slice);
            previewBytes += slice.length;
          }
        }
        const sha256 = hash.digest('hex');
        lines.push(`已存在文件：${size} bytes，sha256: ${sha256}`);
        const sensitiveCredential = action.resources.some((item) => item.highRiskReason === 'credentials');
        if (!sensitiveCredential) {
          lines.push('--- 旧文件前 20 行 ---');
          lines.push(...Buffer.concat(chunks).toString('utf8').split(/\r?\n/).slice(0, 20));
        }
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

export async function buildOldFileSummaryLines(canonicalPath: string, classified: ResourceRef): Promise<string[]> {
  try {
    const info = await lstat(canonicalPath);
    if (!info.isFile()) return [];
    const hash = createHash('sha256');
    let size = 0;
    let previewBytes = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of createReadStream(canonicalPath)) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += buffer.length;
      hash.update(buffer);
      if (previewBytes < MAX_PREVIEW_BYTES) {
        const slice = buffer.subarray(0, MAX_PREVIEW_BYTES - previewBytes);
        chunks.push(slice);
        previewBytes += slice.length;
      }
    }
    const lines = [`已存在文件：${size} bytes，sha256: ${hash.digest('hex')}`];
    if (classified.highRiskReason === 'credentials') return lines;
    lines.push('--- 旧文件前 20 行 ---');
    lines.push(...Buffer.concat(chunks).toString('utf8').split(/\r?\n/).slice(0, 20));
    return lines;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN';
    return [`无法读取旧文件摘要（${code}）`];
  }
}
