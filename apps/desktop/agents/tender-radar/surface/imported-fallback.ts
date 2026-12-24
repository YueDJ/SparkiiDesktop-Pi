import { formatImportedAt } from '../../../shared/bid-project/project-store.js';
import { normalizeSourceSnapshot, type ProjectSourceSnapshot } from '../../../shared/bid-project/project-store.js';

export interface ImportedFallbackView {
  title: string;
  buyer: string;
  deadline: string;
  importedAt: string;
  line: string;
}

function formatLocalDateTime(value: string): string {
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) return '未记录';
  const date = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * §8.3 404/403 中性降级：只读 `source.snapshot` 白名单字段，缺失写「未记录」，不编造。
 * 旧项目无 snapshot / 全 null / 非法类型都按缺失处理（不崩）。
 */
export function buildImportedFallbackView(input: {
  projectName?: string;
  snapshot?: unknown;
  importedAt?: number;
}): ImportedFallbackView {
  const snapshot: ProjectSourceSnapshot | undefined = normalizeSourceSnapshot(input.snapshot);
  const raw = input.snapshot && typeof input.snapshot === 'object' && !Array.isArray(input.snapshot)
    ? input.snapshot as Record<string, unknown>
    : {};
  const rawString = (value: unknown): string => (typeof value === 'string' && value.trim() ? value : '');
  const projectName = typeof input.projectName === 'string' && input.projectName.trim() ? input.projectName.trim() : '';
  const title = rawString(raw.title) || (snapshot?.title && snapshot.title.trim() ? snapshot.title : '') || projectName || '招标雷达（本机项目）';
  const buyerRaw = rawString(raw.buyer) || (snapshot?.buyer && snapshot.buyer.trim() ? snapshot.buyer : '');
  const buyer = buyerRaw || '未记录';
  const deadlineRaw = rawString(raw.deadline) || (snapshot?.deadline && snapshot.deadline.trim() ? snapshot.deadline : '');
  const deadline = deadlineRaw ? formatLocalDateTime(deadlineRaw) : '未记录';
  const importedAt = formatImportedAt(typeof input.importedAt === 'number' ? input.importedAt : 0) || '未记录';
  return {
    title,
    buyer,
    deadline,
    importedAt,
    line: `来源：${title} · 采购人 ${buyer} · 截止 ${deadline} · 导入于 ${importedAt}`,
  };
}
