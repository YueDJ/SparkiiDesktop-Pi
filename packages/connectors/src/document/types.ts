export type DocumentEngine = 'native' | 'structure' | 'vision';
export type RecognitionLevel = 'high' | 'mid' | 'low';
export type DocumentKind = 'pdf' | 'docx' | 'xlsx' | 'text' | 'image';

export interface RecognitionQuality {
  score: number;
  level: RecognitionLevel;
  pages: Array<{ page: number; score: number; level: RecognitionLevel }>;
}

export interface ParsedDocument {
  text: string;
  kind: DocumentKind;
  engine: DocumentEngine;
  meta: {
    fileName: string;
    pageCount?: number;
    quality?: RecognitionQuality;
    skippedModules?: string[];
    ignoredCount?: number;
    pageStart?: number;
    pageLimit?: number;
    truncated?: boolean;
    remainingPages?: number;
    nextPage?: number;
    warnings?: string[];
  };
  /**
   * W0 接口冻结草案（W2 实现构建）：仅当 `document.read` 入参
   * `includeStructure: true` 时返回；默认路径不计算、现有调用输出保持不变。
   */
  structure?: DocumentStructure;
}

/**
 * W0 接口冻结草案（W2 实现；本 PR 不实现解析）。
 * 与现有 `ParsedDocument`/`document.read` ToolResult 兼容：只新增可选 `structure`。
 */
export interface DocumentBlock {
  /** 稳定：按块内容/位置派生；同文件同解析器版本稳定 */
  id: string;
  kind: 'heading' | 'paragraph' | 'table' | 'listItem' | 'pageBreak';
  /** 1-based */
  page?: number;
  /** 0-based 段落序（docx/txt） */
  paragraph?: number;
  /** 相对 structure.text 的 UTF-16 offset */
  charStart: number;
  charEnd: number;
  text: string;
  /** 引擎阶段回填 */
  clauseNo?: string;
  /** kind='table' 时指向 tables[].id */
  tableId?: string;
  locator?: {
    source: 'pdf' | 'docx' | 'ocr' | 'text';
    page?: number;
    itemIndex?: number;
    paragraphIndex?: number;
  };
}

export interface DocumentTable {
  id: string;
  /** 对应 kind='table' 的 DocumentBlock */
  blockId: string;
  caption?: string;
  charStart: number;
  charEnd: number;
  rows: Array<{
    rowIndex: number;
    cells: Array<{
      colIndex: number;
      text: string;
      charStart: number;
      charEnd: number;
      rowSpan?: number;
      colSpan?: number;
    }>;
  }>;
}

export interface DocumentStructure {
  /** 例如 "doc-struct-v1" */
  parserVersion: string;
  /** 不变量：与 ParsedDocument.text 完全一致（测试逐字断言） */
  text: string;
  blocks: DocumentBlock[];
  /** 表格行列模型：供修订版 docx 重建表格（B8） */
  tables?: DocumentTable[];
  pages?: Array<{ page: number; charStart: number; charEnd: number }>;
}
