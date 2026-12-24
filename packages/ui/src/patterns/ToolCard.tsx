import { useState, type ReactNode } from 'react';
import { toolResultFailed } from './chat-detail-level.js';
import { summarizeToolInput, summarizeToolResult } from './tool-content-summary.js';

function sanitizeToolPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item && typeof item === 'object' && (item as { type?: unknown }).type === 'image'
        && typeof (item as { data?: unknown }).data === 'string') {
        return { type: 'text', text: '[页图已省略]' };
      }
      return sanitizeToolPayload(item);
    });
  }
  if (!value || typeof value !== 'object') return value;
  const rec = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(rec)) {
    if (key === 'images' && Array.isArray(entry)) {
      out[key] = entry.map((item) => {
        if (!item || typeof item !== 'object') return item;
        const { data: _data, ...meta } = item as Record<string, unknown>;
        return sanitizeToolPayload(meta);
      });
      continue;
    }
    if (key === 'content' || key === 'result' || key === 'data' || key === 'details' || key === 'input') {
      out[key] = sanitizeToolPayload(entry);
      continue;
    }
    out[key] = entry;
  }
  return out;
}

const TOOL_GLYPH: Record<string, string> = {
  bash: '›_', write: '✎', edit: '✎', read: '◉', read_file: '◉', patch: '✚',
  apply_patch: '✚', search: '⌕', grep: '⌕', knowledge: '❖', report: '▤',
  export: '⇩', web: '↗', http: '↗', list: '≡', ls: '›_', cat: '›_',
};

export function ToolCard({
  toolName,
  input,
  result,
  isError = false,
  awaitingApproval = false,
  detail,
  summary,
  defaultOpen = false,
}: {
  toolName: string;
  input: unknown;
  result?: unknown;
  isError?: boolean;
  awaitingApproval?: boolean;
  detail?: ReactNode;
  summary?: string;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  // 完成判定看"结果是否到达"而不是真假值：false / 0 / '' / null 都是合法结果。
  // 等待审批优先于一切；错误态再优先于"完成"，别让有结果的失败被画成成功。
  // 除了事件上的 isError，也识别结果负载里的 ok:false / error（历史记录与 Pi 包装结果）。
  const failed = isError || toolResultFailed(result);
  const status = awaitingApproval ? 'approval' : failed ? 'fail' : result !== undefined ? 'ok' : 'running';
  const statusLabel = awaitingApproval ? '等待审批' : failed ? '失败' : result !== undefined ? '完成' : '运行中';
  const glyph = TOOL_GLYPH[toolName] ?? '⚙';
  const resultRec = (result ?? {}) as Record<string, unknown>;
  const runsOnHost = toolName === 'bash' || resultRec.executionBoundary === 'host';
  const contentSummary = summary ?? summarizeToolInput(toolName, input);
  const resultSummary = summarizeToolResult(result);

  return (
    <div className={`ui-tool-card ui-tool-card--${status}`} data-testid="tool-card">
      <div className="ui-tool-card-head">
        <span className="ui-tool-card-icon" aria-hidden="true">{glyph}</span>
        <b className="ui-tool-card-name">{toolName}</b>
        {runsOnHost && (
          <span className="ui-tool-card-host" data-testid="tool-card-host-badge" title="宿主执行，非沙箱">Host</span>
        )}
        {contentSummary && <span className="ui-tool-card-summary" title={contentSummary}>{contentSummary}</span>}
        {resultSummary && (
          <span className="ui-tool-card-result-summary" data-testid="tool-card-result-summary" title={resultSummary}>
            {resultSummary}
          </span>
        )}
        <span className={`ui-tool-card-status ui-status-badge ui-status-badge--${status}`}>{statusLabel}</span>
        <button
          type="button"
          className="ui-btn ui-btn--sm ui-btn--ghost ui-tool-card-toggle"
          data-testid="tool-card-toggle"
          onClick={() => setOpen((v) => !v)}
        >
          {open ? '详情 ▾' : '详情 ▸'}
        </button>
      </div>
      {open && <div className="ui-tool-card-detail">{detail ?? <pre className="ui-payload">{JSON.stringify(sanitizeToolPayload({ input, result }), null, 2)}</pre>}</div>}
    </div>
  );
}
