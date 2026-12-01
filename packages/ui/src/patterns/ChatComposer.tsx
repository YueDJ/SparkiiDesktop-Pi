import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type ReactNode } from 'react';
import { TextArea } from '../primitives/TextArea.js';
import { IconButton } from '../primitives/IconButton.js';
import { ModelEffortControl, type ModelEffortProps } from './ModelEffortControl.js';
import { WorkspaceButton } from './WorkspaceButton.js';
import { PlusIcon, FolderIcon, ClipIcon, ArrowUpIcon, StopIcon } from '../icons/index.js';
import { parseLeadingSkillSlash } from './skill-slash.js';

export interface ComposerAttachment {
  path: string;
  name: string;
  size?: number;
  type?: string;
  previewUrl?: string;
}

export interface ContextUsage {
  tokens?: number | null;
  contextWindow?: number;
  percent?: number | null;
}

export interface ComposerSkill {
  name: string;
  description: string;
}

/**
 * 发送结果：只有 `ok` 为真时才清空草稿与附件。
 * 传 `undefined`（或不返回 Promise 的旧式 fire-and-forget 调用方）按成功处理，
 * 以免旧的调用点因为我方签名变严而丢掉草稿。
 */
export interface ComposerSendOutcome {
  ok: boolean;
}

export type ComposerSendResult = ComposerSendOutcome | boolean | void;

export interface ChatComposerProps {
  busy: boolean;
  stopping?: boolean;
  workspacePath: string | null;
  onChooseWorkspace(): void;
  onOpenWorkspace(): void;
  getLocalPath?(file: File): string;
  modelProps: ModelEffortProps;
  contextUsage?: ContextUsage | null;
  isCompacting?: boolean;
  skills?: ComposerSkill[] | null;
  toolbarExtra?: ReactNode;
  hideWorkspace?: boolean;
  /** Agent has no filesystem tools: hide the upload affordance entirely. */
  hideAttachments?: boolean;
  /** Composer stays visible but cannot send (e.g. mock mode, missing entitlement). */
  disabledReason?: string;
  /**
   * 发送一条消息。返回 `{ ok: false }` / `false`（或 reject）时 composer 保留草稿与附件，
   * 用户可以立即重发；只有成功才清空并释放图片预览 URL。
   */
  onSend(text: string, attachments: ComposerAttachment[]): ComposerSendResult | Promise<ComposerSendResult>;
  onStop(): void;
}

function sendSucceeded(result: ComposerSendResult): boolean {
  if (result === undefined || result === null) return true;
  if (typeof result === 'boolean') return result;
  return result.ok !== false;
}

function trailingSlashToken(draft: string): { start: number; prefix: string } | null {
  const match = /(^|[\s])\/(\S*)$/.exec(draft);
  if (!match) return null;
  return { start: match.index + match[1].length, prefix: match[2] };
}

function workspaceDisplay(path: string | null): string {
  if (!path) return '未选择工作区';
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function dirname(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  parts.pop();
  return parts[parts.length - 1] ?? path;
}

function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i + 1).toLowerCase() : '';
}

function typeLabel(name: string): string {
  const ext = extOf(name);
  return ext ? ext.toUpperCase() : 'FILE';
}

type AttachmentKind = 'image' | 'word' | 'sheet' | 'pdf' | 'code' | 'file';

function attachmentKind(att: ComposerAttachment): AttachmentKind {
  if (att.type?.startsWith('image/')) return 'image';
  const ext = extOf(att.name);
  if (['doc', 'docx'].includes(ext)) return 'word';
  if (['xls', 'xlsx', 'csv'].includes(ext)) return 'sheet';
  if (ext === 'pdf') return 'pdf';
  if (['ts', 'tsx', 'js', 'jsx', 'json', 'py', 'md', 'html', 'css', 'sh', 'bash', 'yaml', 'yml', 'sql', 'go', 'rs', 'java', 'c', 'cpp'].includes(ext)) return 'code';
  return 'file';
}

const KIND_GLYPH: Record<Exclude<AttachmentKind, 'image'>, string> = {
  word: 'W', sheet: 'X', pdf: 'PDF', code: '{ }', file: '',
};

function formatTokens(value: number | null | undefined): string {
  return typeof value === 'number' ? value.toLocaleString('zh-CN') : '—';
}

function formatPercent(value: number | null | undefined): string {
  if (typeof value !== 'number') return '—';
  return `${Math.round(value)}%`;
}

function contextTitle(contextUsage: ContextUsage): string {
  return `上下文 ${formatTokens(contextUsage.tokens)} / ${formatTokens(contextUsage.contextWindow)} tokens · ${formatPercent(contextUsage.percent)}`;
}

/** 圆环几何：viewBox 20×20，半径 6.5，线宽 3 → 外径 16，留 2px 给圆头。 */
const RING_RADIUS = 6.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/** 阈值语义：<70 正常，<90 偏高，其余接近上限。与 DESIGN.md 的语义色对齐。 */
function contextTone(percent: number): 'ok' | 'warn' | 'risk' {
  if (percent >= 90) return 'risk';
  if (percent >= 70) return 'warn';
  return 'ok';
}

/**
 * 上下文占用：一枚小圆环 + 百分比，不再把 “1,234,567 / 2,000,000 · 62%” 塞进药丸。
 * 完整数值进 title 与读屏文本（视觉上不占位），所以窄面板里不会溢出。
 */
export function ContextUsageBar({
  contextUsage = null,
  isCompacting = false,
}: {
  contextUsage?: ContextUsage | null;
  isCompacting?: boolean;
}) {
  if (isCompacting) {
    return (
      <div className="ui-composer-context ui-composer-context--busy" data-testid="context-bar" title="正在压缩上下文…">
        <svg className="ui-composer-context-ring" viewBox="0 0 20 20" aria-hidden="true">
          <circle className="ui-composer-context-track" cx="10" cy="10" r={RING_RADIUS} />
        </svg>
        <span className="ui-composer-context-label">压缩中</span>
        <span className="ui-visually-hidden">正在压缩上下文</span>
      </div>
    );
  }

  if (!contextUsage) {
    return (
      <div className="ui-composer-context ui-composer-context--empty" data-testid="context-bar" title="上下文暂不可用">
        <svg className="ui-composer-context-ring" viewBox="0 0 20 20" aria-hidden="true">
          <circle className="ui-composer-context-track" cx="10" cy="10" r={RING_RADIUS} />
        </svg>
        <span className="ui-composer-context-label">—</span>
        <span className="ui-visually-hidden">上下文 —</span>
      </div>
    );
  }

  const percent = Math.max(0, Math.min(100, contextUsage.percent ?? 0));
  return (
    <div
      className={`ui-composer-context ui-composer-context--${contextTone(percent)}`}
      data-testid="context-bar"
      title={contextTitle(contextUsage)}
    >
      <svg className="ui-composer-context-ring" viewBox="0 0 20 20" aria-hidden="true">
        <circle className="ui-composer-context-track" cx="10" cy="10" r={RING_RADIUS} />
        <circle
          className="ui-composer-context-arc"
          cx="10"
          cy="10"
          r={RING_RADIUS}
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={RING_CIRCUMFERENCE * (1 - percent / 100)}
        />
      </svg>
      <span className="ui-composer-context-label">{formatPercent(contextUsage.percent)}</span>
      <span className="ui-visually-hidden">
        上下文 {formatTokens(contextUsage.tokens)} / {formatTokens(contextUsage.contextWindow)} tokens
      </span>
    </div>
  );
}

export function ChatComposer({ busy, stopping = false, workspacePath, onChooseWorkspace, onOpenWorkspace, getLocalPath, modelProps, contextUsage = null, isCompacting = false, skills, toolbarExtra, hideWorkspace = false, hideAttachments = false, disabledReason, onSend, onStop }: ChatComposerProps) {
  const [draft, setDraft] = useState('');
  const [files, setFiles] = useState<ComposerAttachment[]>([]);
  const [highlight, setHighlight] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const filesRef = useRef<ComposerAttachment[]>([]);
  filesRef.current = files;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const name = workspaceDisplay(workspacePath);
  const slash = skills != null ? trailingSlashToken(draft.slice(0, cursor)) : null;
  const menuOpen = skills != null && slash !== null && !menuDismissed;
  const query = slash?.prefix.toLowerCase() ?? '';
  const filtered = (skills ?? []).filter((skill) => (
    skill.name.toLowerCase().includes(query) || skill.description.toLowerCase().includes(query)
  ));
  const parsed = parseLeadingSkillSlash(draft);
  const leadingChip = skills != null && parsed !== null && skills.some((skill) => skill.name === parsed.name)
    ? parsed
    : null;

  const syncHeight = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  };
  useLayoutEffect(() => { syncHeight(); }, [draft]);
  useEffect(() => { setHighlight(0); }, [query, skills]);
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target)) return;
      if (textareaRef.current?.contains(target)) return;
      setMenuDismissed(true);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [menuOpen]);

  const syncCursor = (el: HTMLTextAreaElement) => {
    setCursor(el.selectionStart ?? el.value.length);
  };

  const insertSkill = (skillName: string) => {
    if (!slash) return;
    const before = draft.slice(0, slash.start);
    const after = draft.slice(slash.start + 1 + slash.prefix.length);
    const inserted = `${before}/${skillName} `;
    setDraft(inserted + after);
    setMenuDismissed(true);
    const pos = inserted.length;
    setCursor(pos);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };

  // P2-9：卸载时把所有还没发出去的预览 URL 释放掉（带图切会话不再累积 Object URL）。
  useEffect(() => () => {
    filesRef.current.forEach((f) => { if (f.previewUrl) URL.revokeObjectURL(f.previewUrl); });
    filesRef.current = [];
  }, []);

  const send = () => {
    const text = draft.trim();
    if (!text || disabledReason || sendingRef.current) return;
    const outgoing = files;
    sendingRef.current = true;
    setSending(true);
    // 失败时什么都不清：文字与附件都留着，预览 URL 也不 revoke，用户能直接重发。
    const settle = (result: ComposerSendResult) => {
      sendingRef.current = false;
      setSending(false);
      if (!sendSucceeded(result)) return;
      setDraft((current) => (current.trim() === text ? '' : current));
      setFiles((xs) => { xs.forEach((f) => { if (f.previewUrl) URL.revokeObjectURL(f.previewUrl); }); return []; });
    };
    let returned: ComposerSendResult | Promise<ComposerSendResult>;
    try {
      returned = onSend(text, outgoing);
    } catch {
      settle({ ok: false });
      return;
    }
    if (returned && typeof (returned as Promise<ComposerSendResult>).then === 'function') {
      void (returned as Promise<ComposerSendResult>).then(settle, () => settle({ ok: false }));
      return;
    }
    settle(returned as ComposerSendResult);
  };

  const pickFiles = () => inputRef.current?.click();

  const onFiles = (e: ChangeEvent<HTMLInputElement>) => {
    const list = e.target.files;
    if (!list) return;
    const added: ComposerAttachment[] = Array.from(list).map((f) => ({
      name: f.name,
      size: f.size,
      type: f.type,
      path: getLocalPath ? getLocalPath(f) : (f as unknown as { path?: string }).path ?? '',
      previewUrl: f.type.startsWith('image/') ? URL.createObjectURL(f) : undefined,
    }));
    setFiles((xs) => [...xs, ...added]);
    e.target.value = '';
  };

  const removeFile = (path: string) => {
    setFiles((xs) => xs.filter((f) => {
      if (f.path === path && f.previewUrl) URL.revokeObjectURL(f.previewUrl);
      return f.path !== path;
    }));
  };

  const sourceLabel = files.length ? dirname(files[0].path) : '';
  const hasDraft = Boolean(draft.trim());
  const canStop = busy && !hasDraft;
  const canSend = hasDraft && !disabledReason && !sending;
  const actionDisabled = stopping || (!canStop && !canSend);

  return (
    <div className="ui-composer">
      <input ref={inputRef} type="file" multiple hidden aria-hidden="true" tabIndex={-1} onChange={onFiles} />

      <div className="ui-composer-card">
        {files.length > 0 && (
          <div className="ui-composer-attachments">
            <div className="ui-composer-attachment-row">
              {files.map((f) => {
                const kind = attachmentKind(f);
                if (kind === 'image') {
                  return (
                    <span key={f.path} className="ui-composer-file ui-composer-file--image" title={f.path}>
                      <span className="ui-composer-file-thumb">{f.previewUrl && <img src={f.previewUrl} alt={f.name} />}</span>
                      <span className="ui-composer-file-info">
                        <span className="ui-composer-file-name">{f.name}</span>
                        <span className="ui-composer-file-type">{typeLabel(f.name)}</span>
                      </span>
                      <button type="button" className="ui-composer-file-remove" aria-label={`移除 ${f.name}`} onClick={() => removeFile(f.path)}>×</button>
                    </span>
                  );
                }
                return (
                  <span key={f.path} className="ui-composer-file" title={f.path}>
                    <span className={`ui-composer-file-icon ui-composer-file-icon--${kind}`}>
                      {kind === 'file' ? <ClipIcon /> : KIND_GLYPH[kind]}
                    </span>
                    <span className="ui-composer-file-info">
                      <span className="ui-composer-file-name">{f.name}</span>
                      <span className="ui-composer-file-type">{typeLabel(f.name)}</span>
                    </span>
                    <button type="button" className="ui-composer-file-remove" aria-label={`移除 ${f.name}`} onClick={() => removeFile(f.path)}>×</button>
                  </span>
                );
              })}
            </div>
            {sourceLabel && <div className="ui-composer-attachment-source"><FolderIcon />{sourceLabel}</div>}
          </div>
        )}

        {leadingChip && (
          <div className="ui-composer-skill-chip-row">
            <span className="ui-skill-chip" data-testid="composer-skill-chip">
              技能 · {leadingChip.name}
              <button
                type="button"
                className="ui-skill-chip-remove"
                data-testid="composer-skill-chip-remove"
                aria-label={`移除 ${leadingChip.name}`}
                onClick={() => setDraft(leadingChip.rest)}
              >
                ×
              </button>
            </span>
          </div>
        )}

        {menuOpen && (
          <div
            ref={menuRef}
            className="ui-composer-skill-menu"
            data-testid="composer-skill-menu"
            role="listbox"
            aria-label="技能"
          >
            {(skills ?? []).length === 0 ? (
              <div className="ui-composer-skill-empty" role="status">
                还没有安装技能
                <span className="ui-composer-skill-empty-hint">可到设置 → 技能安装</span>
              </div>
            ) : filtered.length === 0 ? (
              <div className="ui-composer-skill-empty" role="status">没有匹配的技能</div>
            ) : filtered.map((skill, index) => (
              <button
                key={skill.name}
                type="button"
                role="option"
                aria-selected={index === highlight}
                className={`ui-composer-skill-item${index === highlight ? ' is-active' : ''}`}
                data-testid="composer-skill-menu-item"
                onMouseEnter={() => setHighlight(index)}
                onClick={() => insertSkill(skill.name)}
              >
                <span className="ui-composer-skill-item-name">{skill.name}</span>
                {skill.description ? <span className="ui-composer-skill-item-desc">{skill.description}</span> : null}
              </button>
            ))}
          </div>
        )}

        <TextArea
          ref={textareaRef}
          className="ui-composer-input"
          data-testid="composer-input"
          rows={1}
          placeholder="随心输入"
          value={draft}
          onChange={(e) => {
            setMenuDismissed(false);
            setDraft(e.target.value);
            syncCursor(e.currentTarget);
          }}
          onSelect={(e) => syncCursor(e.currentTarget)}
          onKeyUp={(e) => syncCursor(e.currentTarget)}
          onClick={(e) => syncCursor(e.currentTarget)}
          onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
            if (menuOpen) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setHighlight((index) => Math.min(filtered.length - 1, index + 1));
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHighlight((index) => Math.max(0, index - 1));
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                setMenuDismissed(true);
                return;
              }
              if ((e.key === 'Enter' || e.key === 'Tab') && !e.nativeEvent.isComposing) {
                e.preventDefault();
                const selected = filtered[highlight];
                if (selected) insertSkill(selected.name);
                return;
              }
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />

        <div className="ui-composer-toolbar">
          <div className="ui-composer-toolbar-left">
            <ContextUsageBar contextUsage={contextUsage} isCompacting={isCompacting} />
            {hideAttachments ? null : (
              <IconButton
                label="上传文件"
                size="sm"
                className="ui-composer-plus"
                title="上传本地文件"
                onClick={pickFiles}
              >
                <PlusIcon />
              </IconButton>
            )}
            {!hideWorkspace && (
              <WorkspaceButton
                path={workspacePath}
                testId="composer-workspace"
                placement="top"
                onOpen={onOpenWorkspace}
                onChoose={onChooseWorkspace}
              >
                <FolderIcon />
                <span className="ui-composer-ws-name" data-testid="workspace-path">{name}</span>
              </WorkspaceButton>
            )}
            {toolbarExtra}
          </div>
          <div className="ui-composer-toolbar-right">
            <ModelEffortControl {...modelProps} />
            <button
              type="button"
              className="ui-composer-send"
              data-testid="composer-send"
              aria-label={canStop ? (stopping ? '停止中' : '停止') : '发送'}
              disabled={actionDisabled}
              onClick={canStop ? onStop : send}
            >
              {canStop ? <StopIcon /> : <ArrowUpIcon />}
            </button>
          </div>
        </div>
        {disabledReason ? <div className="ui-composer-disabled" role="status">{disabledReason}</div> : null}
      </div>
    </div>
  );
}
