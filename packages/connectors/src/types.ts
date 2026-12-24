export type SideEffect = 'read' | 'write' | 'high-risk';
export type JSONSchema = Record<string, unknown>;
export interface ToolContext { profileId: string; sessionId: string; actor: string; requestId: string; }
export interface ToolImage {
  page: number;
  total: number;
  mimeType: 'image/jpeg';
  data: string;
  width: number;
  height: number;
  bytes: number;
}
export interface ToolResult {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string; status?: number; requestId?: string; current?: unknown };
  /** 独立图片通道：仅工具层转成原生 image blocks，不进入 text JSON/JSONL/工作流/审计。 */
  images?: ToolImage[];
}
export type ToolHandler = (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
export interface ToolDef {
  name: string;
  description: string;
  params: JSONSchema;
  sideEffect: SideEffect;
  handler: ToolHandler;
  host?: 'child' | 'main';
}
export interface Connector { id: string; tools: ToolDef[]; init(cfg: unknown): Promise<void>; }
export class ConnectorError extends Error {
  /** HTTP status / 平台信封里的 code 只用于平台登录降级判定，不改变既有 code 语义。 */
  readonly status: number | undefined;
  readonly remoteCode: number | undefined;
  /** 平台信封的 data.reason（只作枚举，不参与雷达信封）。 */
  readonly remoteReason: string | undefined;
  constructor(
    public code: 'CONNECTOR_UNSUPPORTED' | 'CONNECTOR_IO' | 'CONNECTOR_DENIED' | 'ENCRYPTED',
    message: string,
    detail?: { status?: number; remoteCode?: number; remoteReason?: string },
  ) {
    super(message);
    this.status = detail?.status;
    this.remoteCode = detail?.remoteCode;
    this.remoteReason = detail?.remoteReason;
  }
}
