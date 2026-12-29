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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { loadIndex, restoreFile, type VersionMeta } from './version-store.js';
import { ConfirmModal, StatusSlot } from '../../../shared/feedback/index.js';
import { runWithLoading, withDetail } from '../../../shared/run-with-loading.js';

/** 索引读失败时的文案：说发生了什么 + 下一步做什么（`docs/design/evidence-rules.md`）。 */
const INDEX_READ_FAILED = '版本列表读取失败，请重新打开这个项目；若持续失败，检查平台连接';
/** 恢复失败：先安抚「正文没动」，再告诉他同一个按钮就是重试入口。 */
const RESTORE_FAILED = '恢复该版本失败，当前章节内容未改动；可以再点一次「恢复这一版」重试';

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
  const [indexLoading, setIndexLoading] = useState(true);
  const [indexError, setIndexError] = useState('');
  const [indexReload, setIndexReload] = useState(0);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState('');
  // 面板是否还挂着：恢复走完前用户可能已经把它关了，那时一个状态都不许写。
  const aliveRef = useRef(true);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const restoringRef = useRef(false);
  restoringRef.current = restoring;
  const confirmingRef = useRef(false);
  confirmingRef.current = confirming;

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  // 打开聚焦关闭按钮；Esc 关闭（恢复中/确认中不越权）；Tab 焦点圈在面板（或确认框）内；
  // 卸载时把焦点还给触发按钮（顶栏「版本 vX」）。
  useEffect(() => {
    previousFocusRef.current = (document.activeElement as HTMLElement | null) ?? null;
    closeBtnRef.current?.focus();
    const focusables = (root: Element | null) => {
      if (!root) return [] as HTMLElement[];
      return Array.from(root.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ));
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // 确认框打开时由 ConfirmModal 自己处理 Esc（只关确认框）。
        if (confirmingRef.current) return;
        if (restoringRef.current) return;
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const root = confirmingRef.current
        ? document.querySelector('[data-testid="version-restore-confirm"]')
        : dialogRef.current;
      const nodes = focusables(root);
      if (nodes.length === 0) return;
      const first = nodes[0]!;
      const last = nodes[nodes.length - 1]!;
      const active = document.activeElement;
      if (!root?.contains(active)) {
        // 焦点已经掉出面板（例如确认框卸载时焦点被还给禁用按钮）：Tab 必须拉回面板内。
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const back = previousFocusRef.current;
      previousFocusRef.current = null;
      if (back && back.isConnected && typeof back.focus === 'function') {
        try { back.focus(); } catch { /* noop */ }
      }
    };
  }, []);

  /**
   * 版本索引：失败时**必须**结束「正在读取版本…」，并且给一个真的会再读一遍的入口。
   * 失败不写成空列表——「还没读到」和「确认没有历史版本」是两个结论。
   */
  useEffect(() => {
    let cancelled = false;
    setIndexLoading(true);
    setIndexError('');
    void runWithLoading(() => loadIndex(sessionId), {
      // 面板已关：迟到的结果/失败一个字节都不写。
      isCancelled: () => cancelled,
      onValue: (index) => {
        const newestFirst = [...index].sort((a, b) => b.version - a.version);
        setVersions(newestFirst);
        setSelected(newestFirst[0]?.version ?? null);
      },
      onError: (detail) => {
        setVersions(null);
        setSelected(null);
        setIndexError(withDetail(INDEX_READ_FAILED, detail));
      },
      onSettled: () => setIndexLoading(false),
    });
    return () => { cancelled = true; };
  }, [sessionId, indexReload]);

  const current = useMemo(
    () => versions?.find((v) => v.version === selected) ?? null,
    [versions, selected],
  );
  /** chapters that existed at this version (differential snapshots list all of them) */
  const files = useMemo(() => (current ? Object.keys(current.files) : []), [current]);

  useEffect(() => {
    setChapterFile((prev) => (prev && files.includes(prev) ? prev : files[0] ?? null));
  }, [files]);

  // 进入恢复中时把焦点留在面板本体（确认框卸载后其焦点归还可能落到禁用按钮/body）。
  useEffect(() => {
    if (restoring) dialogRef.current?.focus();
  }, [restoring]);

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

  const restore = useCallback((target: VersionMeta) => {
    setRestoring(true);
    setError('');
    void runWithLoading(() => onRestore(target), {
      isCancelled: () => !aliveRef.current,
      // 回调返回 false 也是失败（写盘被拒），只不一定是异常。
      onValue: (done) => {
        if (!done) {
          setError(RESTORE_FAILED);
          return;
        }
        // 恢复会新增快照（恢复前存档 + 恢复后的状态）：重新读一遍索引，
        // 列表/当前标记才会立刻出现新版本，不用关掉面板重开。
        setIndexReload((value) => value + 1);
      },
      onError: (detail) => setError(withDetail(RESTORE_FAILED, detail)),
      onSettled: () => setRestoring(false),
    });
  }, [onRestore]);

  const requestRestore = useCallback(() => {
    if (!current || restoring) return;
    // 确认放在守卫之外（恢复不是「发消息」，不该被「先确认项目信息」拦住），
    // 但绝不静默换稿：用户得先看到要回到哪一版。走应用内 ConfirmModal，不用原生 confirm。
    setError('');
    setConfirming(true);
  }, [current, restoring]);

  return (
    <>
    <div
      className="bw-version-backdrop"
      role="presentation"
      data-testid="version-backdrop"
      onClick={() => { if (!restoringRef.current && !confirmingRef.current) onClose(); }}
    >
      <div
        className="bw-version-panel"
        role="dialog"
        aria-modal="true"
        aria-label="版本历史"
        aria-busy={restoring || undefined}
        ref={dialogRef}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="bw-version-head">
          <b>版本历史</b>
          <span className="bw-hint">每次保存都会留一版；恢复不会覆盖历史</span>
          {restoring && <span className="bw-hint" role="status" data-testid="version-restoring">正在恢复…</span>}
          <button
            ref={closeBtnRef}
            type="button"
            className="bw-btn bw-btn-small"
            disabled={restoring}
            onClick={() => { if (!restoringRef.current) onClose(); }}
          >关闭</button>
        </div>
        <div className="bw-version-body">
          <ul className="bw-version-list">
            {indexLoading && <li className="bw-hint">正在读取版本…</li>}
            {!indexLoading && indexError && (
              <li className="bw-version-fail" role="alert" data-testid="version-index-error">
                <span className="bw-status bw-status-error">{indexError}</span>
                <button
                  type="button"
                  className="bw-btn bw-btn-small"
                  data-testid="version-index-retry"
                  onClick={() => setIndexReload((value) => value + 1)}
                >重试</button>
              </li>
            )}
            {!indexLoading && !indexError && versions?.length === 0 && <li className="bw-hint">还没有历史版本：保存一次章节就会生成第一版。</li>}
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
                onClick={requestRestore}
              >
                {restoring ? '正在恢复…' : `恢复这一版（v${current?.version ?? ''}）`}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
    {confirming && current ? (
      <ConfirmModal
        title="恢复历史版本"
        confirmLabel="确认恢复"
        cancelLabel="取消"
        testId="version-restore-confirm"
        onClose={() => setConfirming(false)}
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          const target = current;
          setConfirming(false);
          restore(target);
        }}
      >
        <p>把当前稿恢复到 v{current.version}？</p>
        <p>当前内容会先存成一条新版本（历史不会被覆盖），恢复后的正文再存一条新版本。</p>
      </ConfirmModal>
    ) : null}
    </>
  );
}
