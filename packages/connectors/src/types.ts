export type SideEffect = 'read' | 'write' | 'high-risk';
export type JSONSchema = Record<string, unknown>;
export interface ToolContext { profileId: string; sessionId: string; actor: string; requestId: string; }
export interface ToolResult { ok: boolean; data?: unknown; error?: { code: string; message: string }; }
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
  constructor(
    public code: 'CONNECTOR_UNSUPPORTED' | 'CONNECTOR_IO' | 'CONNECTOR_DENIED',
    message: string,
    detail?: { status?: number; remoteCode?: number },
  ) {
    super(message);
    this.status = detail?.status;
    this.remoteCode = detail?.remoteCode;
  }
}
