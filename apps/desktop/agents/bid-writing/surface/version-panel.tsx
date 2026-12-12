/**
 * 版本回看面板 — 历史版本列表 + 预览 + 「恢复这一版」。
 *
 * 数据早就在（`version-store.ts` 的 `output/versions/index.json` + 差异快照），
 * 缺的是让用户看见并回得去：审计 §4 差距 8「版本无回看/回滚」的界面部分。
 *
 * 这个组件只负责看与选，写盘交给调用方（surface 的 `restoreVersion`）：
 * 恢复一律走「先给当前稿留一条新版本 → 再写回目标版本 → 恢复后的状态再收一条
 * 新版本」，历史只增不改。确认框在组件内，避免误点一下就把正文换掉。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { loadIndex, restoreFile, type VersionMeta } from './version-store.js';
import { StatusSlot } from './feedback.js';

export interface VersionPanelChapter {
  id: string;
  title: string;
  file?: string;
}

export interface VersionPanelProps {
  sessionId: string;
  chapters: VersionPanelChapter[];
  /** 当前版本号，用来在列表里标出「你现在在这一版」 */
  currentVersion: number;
  /** 真正执行恢复；返回 false 表示写盘失败（历史不会被改） */
  onRestore: (version: VersionMeta) => Promise<boolean>;
  onClose: () => void;
}

/** 「2.0 KB」— 版本列表里的大小，未知时由调用处显示「大小未记录」。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 「12-02 11:05」— 具体年月交给 `<time datetime>`，屏幕上只要够区分版本。 */
export function formatVersionTime(createdAt: number): string {
  const d = new Date(createdAt);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function VersionPanel({
  sessionId, chapters, currentVersion, onRestore, onClose,
}: VersionPanelProps) {
  const [versions, setVersions] = useState<VersionMeta[] | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [chapterFile, setChapterFile] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const index = await loadIndex(sessionId);
      if (cancelled) return;
      const newestFirst = [...index].sort((a, b) => b.version - a.version);
      setVersions(newestFirst);
      setSelected(newestFirst[0]?.version ?? null);
    })();
    return () => { cancelled = true; };
  }, [sessionId]);

  const current = useMemo(
    () => versions?.find((v) => v.version === selected) ?? null,
    [versions, selected],
  );
  /** chapters that existed at this version (differential snapshots list all of them) */
  const files = useMemo(() => (current ? Object.keys(current.files) : []), [current]);

  useEffect(() => {
    setChapterFile((prev) => (prev && files.includes(prev) ? prev : files[0] ?? null));
  }, [files]);

  useEffect(() => {
    if (!current || !chapterFile) {
      setText('');
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    void (async () => {
      try {
        const restored = await restoreFile(sessionId, current.version, chapterFile);
        if (cancelled) return;
        setText(restored ?? '');
      } catch (reason) {
        // 面板卸载后（或测试拆掉 IPC）才失败的读取不该变成 unhandled rejection。
        if (cancelled) return;
        setText('');
        setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        if (!cancelled) setPreviewLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [sessionId, current, chapterFile]);

  const chapterOf = useCallback((file: string): VersionPanelChapter => (
    chapters.find((c) => c.file === file) ?? { id: file, title: file }
  ), [chapters]);

  const restore = useCallback(async () => {
    if (!current) return;
    // 确认放在守卫之外（恢复不是「发消息」，不该被「先确认项目信息」拦住），
    // 但绝不静默换稿：用户得先看到要回到哪一版。
    const ok = window.confirm(
      `把当前稿恢复到 v${current.version}？\n\n当前内容会先存成一条新版本（历史不会被覆盖），恢复后的正文再存一条新版本。`,
    );
    if (!ok) return;
    setRestoring(true);
    setError('');
    const done = await onRestore(current);
    setRestoring(false);
    if (!done) setError('恢复失败：没有写入权限、文件被占用或工作区不可用，请重试');
  }, [current, onRestore]);

  return (
    <div className="bw-version-backdrop" role="presentation" onClick={onClose}>
      <div
        className="bw-version-panel"
        role="dialog"
        aria-modal="true"
        aria-label="版本历史"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="bw-version-head">
          <b>版本历史</b>
          <span className="bw-hint">每次保存都会留一版；恢复不会覆盖历史</span>
          <button type="button" className="bw-btn bw-btn-small" onClick={onClose}>关闭</button>
        </div>
        <div className="bw-version-body">
          <ul className="bw-version-list">
            {versions === null && <li className="bw-hint">正在读取版本…</li>}
            {versions?.length === 0 && <li className="bw-hint">还没有历史版本：保存一次章节就会生成第一版。</li>}
            {versions?.map((v) => {
              const count = Object.keys(v.files).length;
              return (
                <li key={v.version}>
                  <button
                    type="button"
                    className={`bw-version-row${v.version === selected ? ' is-active' : ''}`}
                    data-testid={`version-row-${v.version}`}
                    data-version={v.version}
                    data-current={v.version === currentVersion ? 'true' : undefined}
                    aria-pressed={v.version === selected}
                    onClick={() => setSelected(v.version)}
                  >
                    <span className="bw-version-num">v{v.version}</span>
                    <span className="bw-version-meta">
                      <time dateTime={new Date(v.createdAt).toISOString()}>{formatVersionTime(v.createdAt)}</time>
                      <span> · {count} 章</span>
                      <span> · {typeof v.bytes === 'number' ? formatBytes(v.bytes) : '大小未记录'}</span>
                    </span>
                    {v.version === currentVersion && <span className="bw-version-tag">当前</span>}
                    {v.note && <span className="bw-version-note">{v.note}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="bw-version-side">
            {current && files.length > 0 && (
              <div className="bw-version-chapters" role="tablist" aria-label="这一版的章节">
                {files.map((file) => {
                  const chapter = chapterOf(file);
                  return (
                    <button
                      key={file}
                      type="button"
                      role="tab"
                      aria-selected={file === chapterFile}
                      data-testid={`version-preview-chapter-${chapter.id}`}
                      className={`bw-version-chapter${file === chapterFile ? ' is-active' : ''}`}
                      title={file}
                      onClick={() => setChapterFile(file)}
                    >{chapter.title}</button>
                  );
                })}
              </div>
            )}
            <div className="bw-version-preview" data-testid="version-preview">
              {!current ? (
                <div className="bw-hint">选择左侧的一个版本查看正文。</div>
              ) : previewLoading ? (
                <div className="bw-hint">正在读取…</div>
              ) : text ? (
                <pre className="bw-version-text">{text}</pre>
              ) : (
                <div className="bw-hint">这一版里没有这一章的内容。</div>
              )}
            </div>
            {/* 渠道 2：固定槽位（面板是定高列，错误不能把下面的按钮顶下去）。 */}
            <StatusSlot text={error} tone="error" testId="version-panel-error" />
            <div className="bw-version-actions">
              <span className="bw-hint">恢复后当前稿另存为新版本，随时可以再回到它。</span>
              <button
                type="button"
                className="bw-btn bw-btn-primary"
                data-testid="version-restore"
                disabled={!current || restoring}
                onClick={() => void restore()}
              >
                {restoring ? '正在恢复…' : `恢复这一版（v${current?.version ?? ''}）`}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
