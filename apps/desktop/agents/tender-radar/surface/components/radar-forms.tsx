import { useEffect, useState } from 'react';
import type { NewsItem } from '@sparkii/connectors';
import { Icon } from './icons.js';
import { parseAnnouncementLocally, type PrivateOpportunity } from '../model.js';

export interface ManualInput { title: string; buyer: string; region: string; category: string; budget: string; deadline: string; description: string; sourceUrl: string; announcement: string; contact: string; phone: string; files: File[]; recognize: boolean; visibility: 'private' | 'team' }
export const EMPTY_MANUAL: ManualInput = { title: '', buyer: '', region: '', category: '其他', budget: '', deadline: '', description: '', sourceUrl: '', announcement: '', contact: '', phone: '', files: [], recognize: false, visibility: 'private' };
export function ManualDrawer({ open, onClose, onSave, onRecognize, privateModelAllowed, busy }: { open: boolean; onClose(): void; onSave(input: ManualInput): Promise<void>; onRecognize(announcement: string): Promise<Partial<PrivateOpportunity>>; privateModelAllowed: boolean; busy: boolean }) {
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
    if (!privateModelAllowed) { setError('请先在对话面板开启“我的商机”'); return; }
    if (!form.announcement.trim()) { setError('请先粘贴公告'); return; }
    setRecognizing(true);
    try {
      const parsed = await onRecognize(form.announcement);
      patch({ title: parsed.title ?? form.title, buyer: parsed.buyer ?? form.buyer, region: parsed.region ?? form.region, category: parsed.category ?? form.category, budget: parsed.budget !== undefined ? String(parsed.budget) : form.budget, deadline: parsed.deadline ?? form.deadline, description: parsed.description ?? form.description, sourceUrl: parsed.sourceUrl ?? form.sourceUrl, recognize: true });
      setError('');
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setRecognizing(false); }
  };
  const submit = async () => {
    if (!form.title.trim()) { setError('请填写商机名称'); return; }
    try { await onSave({ ...form, title: form.title.trim() }); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  if (!open) return null;
  return <Layer title="手动添加商机" onClose={onClose} wide><div className="manual-local-note"><Icon name="lock" size={12} />{form.visibility === 'team' ? '共享业务内容到团队 · 联系人/电话仅留本机' : '仅保存到本机 · 联系人/电话加密保存，不进入模型或团队'}</div>
    <div className="field full"><label>可见范围</label><select aria-label="可见范围" value={form.visibility} onChange={(event) => patch({ visibility: event.target.value as 'private' | 'team' })}><option value="private">我的</option><option value="team">团队</option></select></div>
    <div className="field full"><label>粘贴公告</label><textarea aria-label="粘贴公告" value={form.announcement} onChange={(event) => patch({ announcement: event.target.value })} placeholder="粘贴公告内容，默认仅在本地解析…" rows={4} /><div className="inline-actions"><button className="btn small" onClick={parse} disabled={!form.announcement.trim()}>本地解析</button><button className="btn small soft" onClick={() => void recognize()} disabled={busy || recognizing || !privateModelAllowed}>模型识别</button></div></div>
    <div className="form-grid"><div className="field full"><label>商机名称 <span className="req">*</span></label><input aria-label="商机名称" value={form.title} onChange={(event) => patch({ title: event.target.value })} placeholder="例如：某集团净水设备年度采购" /></div><div className="field"><label>采购人 / 公司</label><input value={form.buyer} onChange={(event) => patch({ buyer: event.target.value })} /></div><div className="field"><label>地区</label><input value={form.region} onChange={(event) => patch({ region: event.target.value })} placeholder="省 · 市" /></div><div className="field"><label htmlFor="manual-contact">联系人 <Icon name="lock" size={9} /></label><input id="manual-contact" aria-label="联系人" autoComplete="off" value={form.contact} onChange={(event) => patch({ contact: event.target.value })} /></div><div className="field"><label htmlFor="manual-phone">电话 <Icon name="lock" size={9} /></label><input id="manual-phone" aria-label="电话" autoComplete="off" value={form.phone} onChange={(event) => patch({ phone: event.target.value })} /></div><div className="field"><label>预算（元）</label><input type="number" min="0" value={form.budget} onChange={(event) => patch({ budget: event.target.value })} /></div><div className="field"><label>截止日期</label><input type="date" value={form.deadline} onChange={(event) => patch({ deadline: event.target.value })} /></div><div className="field"><label>品类</label><select value={form.category} onChange={(event) => patch({ category: event.target.value })}>{['商用净水', '直饮水', '办公饮水', '维保服务', '开水器', '其他'].map((value) => <option key={value}>{value}</option>)}</select></div><div className="field"><label>来源链接</label><input type="url" value={form.sourceUrl} onChange={(event) => patch({ sourceUrl: event.target.value })} /></div><div className="field full"><label>需求描述</label><textarea value={form.description} onChange={(event) => patch({ description: event.target.value })} rows={3} /></div><div className="field full"><label htmlFor="manual-attachments">本地附件</label><input id="manual-attachments" aria-label="本地附件" type="file" multiple onChange={(event) => patch({ files: Array.from(event.target.files ?? []) })} /></div></div>
    {error ? <div className="error-text" role="alert">{error}</div> : null}<div className="layer-actions"><button className="btn" onClick={onClose}>取消</button><button className="btn primary" disabled={busy || recognizing} onClick={() => void submit()}>{form.visibility === 'team' ? '保存并共享' : '保存并本地评分'}</button></div>
  </Layer>;
}
export function ConfirmModal({ title, children, confirmLabel = '确认', busy, onConfirm, onClose }: { title: string; children: React.ReactNode; confirmLabel?: string; busy: boolean; onConfirm(): void; onClose(): void }) {
  return <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section className="modal" role="dialog" aria-modal="true" aria-label={title}><div className="modal-head"><h3>{title}</h3><button className="icon-btn" aria-label="关闭" onClick={onClose}><Icon name="close" /></button></div><div className="modal-body">{children}</div><div className="modal-foot"><button className="btn" onClick={onClose}>取消</button><button className="btn primary" disabled={busy} onClick={onConfirm}>{confirmLabel}</button></div></section></div>;
}
export function Layer({ title, onClose, children, wide = false, badge }: { title: string; onClose(): void; children: React.ReactNode; wide?: boolean; badge?: string }) {
  useEffect(() => { const handler = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); }; window.addEventListener('keydown', handler); return () => window.removeEventListener('keydown', handler); }, [onClose]);
  return <div className="layer-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><aside className={`drawer ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}><header className="drawer-head"><h2>{title}</h2>{badge ? <span className="badge outline">{badge}</span> : null}<button className="icon-btn" aria-label="关闭" onClick={onClose}><Icon name="close" /></button></header><div className="drawer-body">{children}</div></aside></div>;
}
export function Ticker({ news, onOpen }: { news: NewsItem[]; onOpen(item: NewsItem): void }) {
  return <div className="ticker"><span className="ticker-label">产业动态</span><div className="ticker-items">{news.slice(0, 4).map((item) => <button key={item.id} onClick={() => onOpen(item)}><span className="ticker-cat">{item.category}</span>{item.title}</button>)}</div></div>;
}
