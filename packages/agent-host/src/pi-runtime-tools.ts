import type { ToolDef, ExternalToolDefinition } from "@sparkii/connectors";
import { jsonSchemaToTypeBox } from "./bridge/typebox.js";
import type { ActionExecutionResult, RuntimeActionRequest } from "./runtime-actions.js";
import { TOOL_ANNOTATIONS, withToolAnnotations, type ToolAnnotations } from "./tool-annotations.js";

export type PiToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  /** Short one-line summary listed under Pi's system prompt <tools> section. */
  promptSnippet?: string;
  parameters: unknown;
  annotations?: ToolAnnotations;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: {
      model?: {
        input?: unknown;
        inputLimits?: { images?: { resize?: Record<string, unknown> } };
      };
    },
  ) => Promise<{ content: PiToolContentBlock[]; details: unknown; isError?: boolean }>;
}

function isToolFailure(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const rec = result as Record<string, unknown>;
  if (rec.ok === false || rec.success === false || rec.error !== undefined) return true;
  return rec.approved === false && typeof rec.status === 'string'
    && ['denied', 'expired', 'failed'].includes(rec.status);
}

function extractToolImages(result: unknown): { sanitized: unknown; images: Array<{ data: string; mimeType: string }> } {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { sanitized: result, images: [] };
  }
  const rec = result as Record<string, unknown>;
  if (!Array.isArray(rec.images)) return { sanitized: result, images: [] };
  const rawImages = rec.images;
  if (rawImages.length === 0) return { sanitized: result, images: [] };
  const images: Array<{ data: string; mimeType: string }> = [];
  // 只要存在 images 数组就一律剥掉 data/base64：即使条目缺 mimeType/无效，text JSON 也不能漏 data。
  const metadata = rawImages.map((item) => {
    if (!item || typeof item !== 'object') return {};
    const img = item as Record<string, unknown>;
    if (typeof img.data === 'string' && typeof img.mimeType === 'string' && img.data.length > 0) {
      images.push({ data: img.data, mimeType: img.mimeType });
    }
    return {
      ...(typeof img.page === 'number' ? { page: img.page } : {}),
      ...(typeof img.total === 'number' ? { total: img.total } : {}),
      ...(typeof img.mimeType === 'string' ? { mimeType: img.mimeType } : {}),
      ...(typeof img.width === 'number' ? { width: img.width } : {}),
      ...(typeof img.height === 'number' ? { height: img.height } : {}),
      ...(typeof img.bytes === 'number' ? { bytes: img.bytes } : {}),
    };
  });
  const { images: _strip, ...rest } = rec;
  return { sanitized: { ...rest, images: metadata }, images };
}

function toolExecutionResult(result: unknown, opts?: { supportsImages?: boolean }): {
  content: PiToolContentBlock[];
  details: unknown;
  isError?: boolean;
} {
  const { sanitized, images } = extractToolImages(result);
  const content: PiToolContentBlock[] = [{ type: 'text', text: JSON.stringify(sanitized) }];
  // 工具层防御门控：即使 main 误返回图片，模型不支持 image 时也不追加 image block。
  if (opts?.supportsImages !== false) {
    for (const image of images) {
      content.push({ type: 'image', data: image.data, mimeType: image.mimeType });
    }
  }
  return {
    content,
    details: {},
    ...(isToolFailure(result) ? { isError: true } : {}),
  };
}

export function actionResultToToolResult(actionResult: ActionExecutionResult, opts?: { supportsImages?: boolean }): { content: PiToolContentBlock[]; details: unknown; isError?: boolean } {
  if (actionResult.status === 'executed') return toolExecutionResult(actionResult.result, opts);
  if (actionResult.status === 'denied' || actionResult.status === 'failed') {
    return toolExecutionResult({ ok: false, error: actionResult.error ?? { code: actionResult.status === 'denied' ? 'ACTION_DENIED' : 'ACTION_FAILED', message: actionResult.decision.reason } }, opts);
  }
  return toolExecutionResult({ ok: false, error: { code: 'ACTION_UNEXPECTED_STATUS', message: `unexpected action status: ${actionResult.status}` } }, opts);
}

export function buildPiRuntimeTools(opts: { tools: Array<ToolDef | ExternalToolDefinition>; requestAction: (request: RuntimeActionRequest) => Promise<ActionExecutionResult> }): PiToolDefinition[] {
  return opts.tools.map((def) => {
    const sdkName = def.name.replace(/[^a-zA-Z0-9_-]+/g, '_');
    const promptSnippet = def.description.replace(/\s+/g, ' ').trim().slice(0, 160);
    const definition = {
      name: sdkName, label: sdkName, description: def.description,
      ...(promptSnippet ? { promptSnippet } : {}),
      parameters: jsonSchemaToTypeBox(def.params),
      async execute(toolCallId: string, params: Record<string, unknown>, _signal?: AbortSignal, _onUpdate?: unknown, ctx?: any) {
        const model = ctx?.model;
        const supportsImages = ctx ? Array.isArray(model?.input) && model.input.includes('image') : undefined;
        const resize = model?.inputLimits?.images?.resize;
        const imageLimits = resize && typeof resize === 'object' ? {
          ...(typeof resize.maxWidth === 'number' ? { maxWidth: resize.maxWidth } : {}),
          ...(typeof resize.maxHeight === 'number' ? { maxHeight: resize.maxHeight } : {}),
          ...(typeof resize.maxBytes === 'number' ? { maxBytes: resize.maxBytes } : {}),
          ...(typeof resize.jpegQuality === 'number' ? { jpegQuality: resize.jpegQuality } : {}),
        } : undefined;
        const executionHints = supportsImages === undefined && !imageLimits ? undefined : {
          ...(supportsImages !== undefined ? { supportsImages } : {}),
          ...(imageLimits && Object.keys(imageLimits).length > 0 ? { imageLimits } : {}),
        };
        const result = await opts.requestAction({
          requestId: toolCallId, toolCallId, toolName: def.name, args: params,
          ...(executionHints ? { executionHints } : {}),
        });
        return actionResultToToolResult(result, { supportsImages });
      },
    };
    return withToolAnnotations(definition, def.sideEffect === 'read' ? TOOL_ANNOTATIONS.readOnly : TOOL_ANNOTATIONS.destructiveOpenWorld);
  });
}

