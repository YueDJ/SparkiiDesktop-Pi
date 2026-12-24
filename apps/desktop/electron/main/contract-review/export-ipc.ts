/**
 * 合同审核导出 IPC（`sparkii:contractExport`）。
 * 只接收 renderer 的 {sessionId, reviewId, kind, fileName}（不传内容/路径）；
 * 权限/归属/路径穿越/文件名拒绝校验全部由 Main 的 ContractExportService 完成。
 */
import { ipcMain } from 'electron';
import { CONTRACT_IPC_CHANNELS } from '../../../shared/contract-review/types-config.js';
import type { ContractExportKind, ContractExportRequest, ContractExportResult } from '../../../shared/contract-review/types-config.js';
import type { ContractExportService } from './export-service.js';

export interface ContractExportIpcContext {
  exportService?: ContractExportService;
}

function sanitizeRequest(input: unknown): ContractExportRequest | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const rec = input as Record<string, unknown>;
  if (typeof rec.sessionId !== 'string' || typeof rec.reviewId !== 'string' || typeof rec.fileName !== 'string') return null;
  if (rec.kind !== 'opinion' && rec.kind !== 'revised' && rec.kind !== 'clean') return null;
  return {
    sessionId: rec.sessionId,
    reviewId: rec.reviewId,
    kind: rec.kind as ContractExportKind,
    fileName: rec.fileName,
  };
}

export function registerContractExportIpc(ctx: ContractExportIpcContext): void {
  const service = ctx.exportService;
  if (!service) return;
  ipcMain.handle(CONTRACT_IPC_CHANNELS.export, async (_event, input: unknown): Promise<ContractExportResult> => {
    const request = sanitizeRequest(input);
    if (!request) {
      return {
        ok: false,
        error: { code: 'INVALID_EXPORT_REQUEST', message: '导出请求格式无效', retryable: false },
      };
    }
    try {
      return await service.export(request);
    } catch {
      return {
        ok: false,
        kind: request.kind,
        error: { code: 'EXPORT_FAILED', message: '导出失败，请稍后重试', retryable: true },
      };
    }
  });
}
