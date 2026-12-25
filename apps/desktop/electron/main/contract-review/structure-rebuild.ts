/**
 * 历史 review 缺 structure.json 时的重建入口：与审核阶段完全同一条
 * `executeDocumentRead(includeStructure:true)`（扫描 PDF → OCR → buildOcrStructure）链路，
 * 不使用 @sparkii/connectors 的 pdfjs 原生解析（扫描 PDF 文本层 0 字会得到空结构）。
 *
 * 调用方（IPC 导出服务 loadStructure）只允许传入当前会话归属校验通过后的 review meta
 * 中记录的文档路径；本模块只负责解析与返回结构，不写盘（写盘/校验由导出服务负责）。
 */
import { buildTextStructure, type DocumentStructure } from '@sparkii/connectors';
import { executeDocumentRead, type ExecuteDocumentReadDeps } from '../document-read.js';

export interface RebuildContractStructureInput {
  documentPath: string;
  sessionId: string;
  actor?: string;
  deps?: ExecuteDocumentReadDeps;
}

export async function rebuildContractStructure(
  input: RebuildContractStructureInput,
): Promise<DocumentStructure | null> {
  const result = await executeDocumentRead(
    { documents: [input.documentPath], includeStructure: true },
    {
      profileId: 'contract-review',
      sessionId: input.sessionId,
      ...(input.actor ? { actor: input.actor } : {}),
      agentDisplayName: '合同审核',
      supportsVision: false,
    },
    input.deps,
  );
  if (!result.ok) {
    throw new Error(result.error?.message ?? '合同文档解析失败，请确认文件可读后重试');
  }
  const data = result.data as {
    text?: string;
    structure?: DocumentStructure;
  };
  if (data?.structure) return data.structure;
  if (typeof data?.text === 'string' && data.text.trim()) {
    return buildTextStructure(data.text, 'text').structure;
  }
  return null;
}
