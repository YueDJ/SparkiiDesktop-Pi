import { useEffect, useRef, useState } from 'react';
import type { DocumentPreviewHandle, PreviewFocusInput, PreviewFocusResult } from '../DocumentPreview.js';
import { DocumentPreview, kindLabel, type PreviewKind } from '../DocumentPreview.js';
import type { AgentSurfaceActions } from '../../../../src/surface/contract.js';
import type { ContractReviewWindowApi } from '../state/types.js';

export interface DocumentPaneProps {
  api: ContractReviewWindowApi;
  actions: AgentSurfaceActions;
  sessionId: string | null;
  documentPath: string;
  fileName: string;
  focusTarget: PreviewFocusInput | null;
  focusResult?: PreviewFocusResult | null;
  onFocusResult: (result: PreviewFocusResult) => void;
}

type LoadState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'ready'; kind: PreviewKind; bytes: ArrayBuffer; structure?: any; fileName: string }
  | { phase: 'error'; message: string };

function kindFromName(name: string): PreviewKind | null {
  const lower = name.toLowerCase();
  if (lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.docx') || lower.endsWith('.doc')) return 'docx';
  if (lower.endsWith('.txt') || lower.endsWith('.md') || lower.endsWith('.csv')) return 'txt';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.png')) return 'image';
  if (lower.endsWith('.xlsx')) return 'xlsx';
  return null;
}

function previewErrorText(error: string): string {
  if (error === 'missing') return '无法找到原文件';
  if (error === 'unsupported') return '暂不支持预览该文件类型';
  if (error === 'too_large') return '文件过大，无法预览';
  if (error === 'cloud_not_local') return '文件尚未下载到本地，请在 OneDrive 中设为「始终保留在此设备上」或下载完成后重试';
  if (error === 'permission_denied') return '没有权限读取该文件，请检查文件访问权限后重试';
  if (error === 'busy') return '文件暂时被占用，请关闭正在使用该文件的程序后重试';
  if (error === 'io_error') return '读取合同文件失败，请确认文件可访问后重试';
  if (error === 'not_file') return '请选择具体的合同文件，不能选择文件夹';
  return '无法预览该文件';
}

export function DocumentPane(props: DocumentPaneProps) {
  const { api, actions, sessionId, documentPath, fileName, focusTarget, focusResult, onFocusResult } = props;
  const [load, setLoad] = useState<LoadState>({ phase: 'idle' });
  const ref = useRef<DocumentPreviewHandle | null>(null);
  const [parseError, setParseError] = useState(false);
  const [previewReady, setPreviewReady] = useState(false);
  const onFocusResultRef = useRef(onFocusResult);
  onFocusResultRef.current = onFocusResult;

  useEffect(() => {
    let cancelled = false;
    if (!documentPath) {
      setLoad({ phase: 'error', message: '未记录合同原文路径，可参考右侧原文引用' });
      return;
    }
    setLoad({ phase: 'loading' });
    setPreviewReady(false);
    setParseError(false);
    const bytesPromise = actions.readDocumentBytes(documentPath);
    const structurePromise = typeof api.parseDocumentPreview === 'function'
      ? api.parseDocumentPreview(documentPath, sessionId, true).catch(() => null)
      : Promise.resolve(null);
    void Promise.all([bytesPromise, structurePromise]).then(([bytesRes, parsed]: any[]) => {
      if (cancelled) return;
      if (!bytesRes || ('error' in bytesRes)) {
        setLoad({ phase: 'error', message: previewErrorText(bytesRes?.error ?? 'denied') });
        return;
      }
      const kind = (bytesRes.kind as PreviewKind | undefined) ?? kindFromName(bytesRes.fileName ?? fileName) ?? 'txt';
      const structure = parsed && parsed.ok === true && parsed.structure ? parsed.structure : undefined;
      if (parsed && parsed.ok === false) setParseError(true);
      setLoad({
        phase: 'ready',
        kind,
        bytes: bytesRes.bytes,
        structure,
        fileName: bytesRes.fileName ?? fileName,
      });
    }).catch(() => {
      if (cancelled) return;
      setLoad({ phase: 'error', message: '无法加载原文' });
    });
    return () => { cancelled = true; };
  }, [documentPath, sessionId, fileName]);

  useEffect(() => {
    if (load.phase !== 'ready' || !previewReady) return;
    if (!focusTarget) {
      ref.current?.clearFocus();
      return;
    }
    // 直接调用 DocumentPreview 的 focusAnchor API（位于 ready 之后），结果经 onFocusResult 回传。
    const result = ref.current?.focusAnchor(focusTarget);
    if (result && typeof (result as any).status === 'string') {
      onFocusResultRef.current(result);
    }
  }, [focusTarget, previewReady, load.phase]);

  const statusText = props.focusTarget ? null : '点击左侧发现定位原文';

  return (
    <section className="cr-pane cr-docpane" data-testid="contract-document-pane" aria-label="合同原文">
      <div className="cr-doc-tools">
        <span className="cr-doc-title">合同原文</span>
        <span className="cr-sep" />
        <span className="cr-hint">
          {load.phase === 'ready' ? `${kindLabel(load.kind)} 预览 · 点击发现定位` : statusText}
        </span>
      </div>
      <div className="cr-docscroll">
        {focusResult ? (
          <div className="cr-loc-chip" data-testid="focus-status" data-status={focusResult.status}>
            <span className={`cr-loc-dot ${focusResult.status === 'located' ? 'cr-loc-dot--ok' : focusResult.status === 'ambiguous' || focusResult.status === 'not_found' ? 'cr-loc-dot--warn' : ''}`} />
            {focusResult.status === 'located'
              ? '已定位原文'
              : focusResult.status === 'ambiguous'
                ? '需人工确认：原文存在多处匹配，未唯一高亮'
                : focusResult.status === 'not_found'
                  ? '需人工确认：未在原文定位到对应片段'
                  : '未定位：当前文件不支持高亮定位'}
          </div>
        ) : null}
        {load.phase === 'loading' ? (
          <div className="cr-doc-note" role="status">正在加载原文…</div>
        ) : load.phase === 'error' ? (
          <div className="cr-doc-note" data-testid="document-load-error">{load.message}</div>
        ) : load.phase === 'ready' ? (
          <div className="cr-docpaper">
            {parseError ? (
              <div className="cr-hint cr-doc-parse-note">未能解析文档结构，定位可能不可用。</div>
            ) : null}
            <DocumentPreview
              ref={ref}
              kind={load.kind}
              bytes={load.bytes}
              structure={load.structure}
              onReady={() => setPreviewReady(true)}
              onFocusResult={(res) => onFocusResultRef.current(res)}
            />
          </div>
        ) : null}
      </div>
    </section>
  );
}
