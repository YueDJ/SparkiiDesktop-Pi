import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { isComposing } from '@sparkii/ui';
import { Icon } from './icons.js';
import { DecisionCard } from '../../../../shared/feedback/index.js';
import { parseAnnouncementLocally, type PrivateOpportunity } from '../model.js';
import { formatFileSize } from './document-preview.js';

export interface ManualInput { title: string; buyer: string; region: string; category: string; budget: string; deadline: string; description: string; sourceUrl: string; announcement: string; contact: string; phone: string; files: File[]; recognize: boolean; visibility: 'private' | 'team' }
export const EMPTY_MANUAL: ManualInput = { title: '', buyer: '', region: '', category: '其他', budget: '', deadline: '', description: '', sourceUrl: '', announcement: '', contact: '', phone: '', files: [], recognize: false, visibility: 'private' };
const MAX_ATTACHMENT_BYTES = 6 * 1024 * 1024;

/** Focus trap + Escape close for both dialects (modal, drawer). */
export function useDialog(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDivElement | null>(null);
  // Keep the latest callback without re-running the effect: re-renders while the dialog
  // is open (busy toggles) must not steal focus back to the first control.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // layout effect：对话框 DOM 一提交就同步挂上 focus/keydown，避免异步打开时
  // 「DOM 已出现但 passive effect 尚未 flush」的窗口里 Esc 落空。
  useLayoutEffect(() => {
    if (!open) return;
    const node = ref.current;
    if (!node) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusable = (): HTMLElement[] => Array.from(node.querySelectorAll<HTMLElement>('button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'))
      .filter((element) => {
        if (element.hasAttribute('hidden') || element.closest('[hidden]') || element.getAttribute('aria-hidden') === 'true') return false;
        const style = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
          ? window.getComputedStyle(element)
          : null;
        return style?.display !== 'none' && style?.visibility !== 'hidden';
      });
    (node.querySelector<HTMLElement>('[data-autofocus]') ?? focusable()[0])?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      // Esc 结束拼音候选时不许关掉对话框：那会连同草稿一起丢掉（现网数据丢失）。
      if (event.key === 'Escape') { event.stopPropagation(); if (isComposing(event)) return; closeRef.current(); return; }
      if (event.key !== 'Tab') return;
      const list = focusable();
      if (!list.length) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    node.addEventListener('keydown', onKeyDown);
    return () => {
      node.removeEventListener('keydown', onKeyDown);
      previous?.focus?.();
    };
  }, [open]);
  return ref;
}
export function ManualDrawer({ open, onClose, onSave, onRecognize, privateModelAllowed, onPrivacyChange, busy }: { open: boolean; onClose(): void; onSave(input: ManualInput): Promise<void>; onRecognize(announcement: string): Promise<Partial<PrivateOpportunity>>; privateModelAllowed: boolean; onPrivacyChange?(value: boolean): void; busy: boolean }) {
  const [form, setForm] = useState<ManualInput>(EMPTY_MANUAL);
  const [error, setError] = useState('');
  const [recognizing, setRecognizing] = useState(false);
  useEffect(() => { if (open) { setForm(EMPTY_MANUAL); setError(''); setRecognizing(false); } }, [open]);
  const patch = (value: Partial<ManualInput>) => setForm((current) => ({ ...current, ...value }));
  const parse = () => {
    const parsed = parseAnnouncementLocally(form.announcement);
    patch({ title: parsed.title ?? form.title, buyer: parsed.buyer ?? form.buyer, region: parsed.region ?? form.region, category: parsed.category ?? form.category, budget: parsed.budget !== undefined ? String(parsed.budget) : form.budget, deadline: parsed.deadline ?? form.deadline, description: parsed.description ?? form.description, sourceUrl: parsed.sourceUrl ?? form.sourceUrl });
  };
  const recognize = async () => {
    if (!privateModelAllowed) { setError('请先开启“我的商机”（下方开关，或在对话面板顶部）'); return; }
    if (!form.announcement.trim()) { setError('请先粘贴公告'); return; }
    setRecognizing(true);
    try {
      const parsed = await onRecognize(form.announcement);
      patch({ title: parsed.title ?? form.title, buyer: parsed.buyer ?? form.buyer, region: parsed.region ?? form.region, category: parsed.category ?? form.category, budget: parsed.budget !== undefined ? String(parsed.budget) : form.budget, deadline: parsed.deadline ?? form.deadline, description: parsed.description ?? form.description, sourceUrl: parsed.sourceUrl ?? form.sourceUrl, recognize: true });
      setError('');
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setRecognizing(false); }
  };
  const pickFiles = (files: File[]) => {
    const tooLarge = files.find((file) => file.size > MAX_ATTACHMENT_BYTES);
    if (tooLarge) { setError(`${tooLarge.name} 超过 6 MB，无法作为本地附件`); return; }
    setError('');
    patch({ files });
  };
  const submit = async () => {
    if (!form.title.trim()) { setError('请填写商机名称'); return; }
    if (form.deadline && !/^20\d{2}-\d{2}-\d{2}$/.test(form.deadline)) { setError('截止日期格式应为 YYYY-MM-DD'); return; }
    if (form.sourceUrl && !/^https?:\/\//i.test(form.sourceUrl)) { setError('来源链接必须以 http:// 或 https:// 开头'); return; }
    if (form.budget && (!Number.isFinite(Number(form.budget)) || Number(form.budget) < 0)) { setError('预算必须是非负数字'); return; }
    try { await onSave({ ...form, title: form.title.trim() }); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const ref = useDialog(open, onClose);
  if (!open) return null;
  return <div className="layer-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><aside ref={ref} className="drawer wide" role="dialog" aria-modal="true" aria-label="手动添加商机"><header className="drawer-head"><h2>手动添加商机</h2><button className="icon-btn" aria-label="关闭" onClick={onClose}><Icon name="close" /></button></header><div className="drawer-body"><div className="manual-local-note"><Icon name="lock" size={12} />{form.visibility === 'team' ? '共享业务内容到团队 · 联系人/电话仅留本机' : '仅保存到本机 · 联系人/电话加密保存，不进入模型或团队'}</div>
    <div className="field full"><label>可见范围</label><select aria-label="可见范围" value={form.visibility} onChange={(event) => patch({ visibility: event.target.value as 'private' | 'team' })}><option value="private">我的</option><option value="team">团队</option></select></div>
    <div className="field full"><label>粘贴公告</label><textarea aria-label="粘贴公告" value={form.announcement} onChange={(event) => patch({ announcement: event.target.value })} placeholder="粘贴公告内容，默认仅在本地解析…" rows={4} /><div className="inline-actions"><button className="btn small" onClick={parse} disabled={!form.announcement.trim()}>本地解析</button><button className="btn small soft" onClick={() => void recognize()} disabled={busy || recognizing || !privateModelAllowed} title={privateModelAllowed ? '用模型识别（会发送公告正文）' : '需先开启“我的商机”'}>模型识别</button>{onPrivacyChange ? <label className="check-label model-access"><input type="checkbox" checked={privateModelAllowed} disabled={busy} onChange={(event) => onPrivacyChange(event.target.checked)} />允许“我的商机”进入模型</label> : null}</div></div>
    <div className="form-grid"><div className="field full"><label>商机名称 <span className="req">*</span></label><input aria-label="商机名称" value={form.title} onChange={(event) => patch({ title: event.target.value })} placeholder="例如：某集团净水设备年度采购" /></div><div className="field"><label>采购人 / 公司</label><input value={form.buyer} onChange={(event) => patch({ buyer: event.target.value })} /></div><div className="field"><label>地区</label><input value={form.region} onChange={(event) => patch({ region: event.target.value })} placeholder="省 · 市" /></div><div className="field"><label htmlFor="manual-contact">联系人 <Icon name="lock" size={9} /></label><input id="manual-contact" aria-label="联系人" autoComplete="off" value={form.contact} onChange={(event) => patch({ contact: event.target.value })} /></div><div className="field"><label htmlFor="manual-phone">电话 <Icon name="lock" size={9} /></label><input id="manual-phone" aria-label="电话" autoComplete="off" value={form.phone} onChange={(event) => patch({ phone: event.target.value })} /></div><div className="field"><label>预算（元）</label><input type="number" min="0" value={form.budget} onChange={(event) => patch({ budget: event.target.value })} /></div><div className="field"><label>截止日期</label><input type="date" value={form.deadline} onChange={(event) => patch({ deadline: event.target.value })} /></div><div className="field"><label>品类</label><select value={form.category} onChange={(event) => patch({ category: event.target.value })}>{['商用净水', '直饮水', '办公饮水', '维保服务', '开水器', '其他'].map((value) => <option key={value}>{value}</option>)}</select></div><div className="field"><label>来源链接</label><input type="url" value={form.sourceUrl} onChange={(event) => patch({ sourceUrl: event.target.value })} /></div><div className="field full"><label>需求描述</label><textarea value={form.description} onChange={(event) => patch({ description: event.target.value })} rows={3} /></div><div className="field full"><label htmlFor="manual-attachments">本地附件（每个 ≤ 6 MB）</label><input id="manual-attachments" aria-label="本地附件" type="file" multiple onChange={(event) => pickFiles(Array.from(event.target.files ?? []))} />{form.files.length ? <div className="attach-hint">{form.files.map((file) => `${file.name} · ${formatFileSize(file.size)}`).join('　')}</div> : null}</div></div>
    {error ? <DecisionCard title="保存失败" detail={error} tone="error" testId="manual-error" actions={<button type="button" className="btn small ghost" data-testid="manual-error-close" onClick={() => setError('')}>关闭</button>} /> : null}<div className="layer-actions"><button className="btn" onClick={onClose}>取消</button><button className="btn primary" disabled={busy || recognizing} onClick={() => void submit()}>{form.visibility === 'team' ? '保存并共享' : '保存并本地评分'}</button></div></div></aside></div>;
}
export function ConfirmModal({ title, children, confirmLabel = '确认', busy, onConfirm, onClose }: { title: string; children: ReactNode; confirmLabel?: string; busy: boolean; onConfirm(): void; onClose(): void }) {
  const ref = useDialog(true, onClose);
  return <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section ref={ref} className="modal" role="dialog" aria-modal="true" aria-label={title}><div className="modal-head"><h3>{title}</h3><button className="icon-btn" aria-label="关闭" onClick={onClose}><Icon name="close" /></button></div><div className="modal-body">{children}</div><div className="modal-foot"><button className="btn" data-autofocus onClick={onClose}>取消</button><button className="btn primary" disabled={busy} onClick={onConfirm}>{confirmLabel}</button></div></section></div>;
}
export function Layer({ title, onClose, children, wide = false, badge }: { title: string; onClose(): void; children: ReactNode; wide?: boolean; badge?: string }) {
  const ref = useDialog(true, onClose);
  return <div className="layer-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><aside ref={ref} className={`drawer ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}><header className="drawer-head"><h2>{title}</h2>{badge ? <span className="badge outline">{badge}</span> : null}<button className="icon-btn" aria-label="关闭" onClick={onClose}><Icon name="close" /></button></header><div className="drawer-body">{children}</div></aside></div>;
}
