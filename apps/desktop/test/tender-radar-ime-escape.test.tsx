/**
 * 输入法组字时按 Esc 不能当成"关闭"。
 *
 * 现网数据丢失：在「手动添加商机」里打中文，用 Esc 取消拼音候选，对话框被关掉、整份草稿丢掉；
 * "我的补充"批注编辑和业务 toast 是同一类误关。合成事件覆盖三条通路：标准 isComposing、
 * 只有 keyCode 229 的旧输入法/合成事件、以及完全普通的 Esc（必须照旧关闭）。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmModal, Layer, ManualDrawer } from '../agents/tender-radar/surface/components/radar-forms.js';
import { RadarToast } from '../agents/tender-radar/surface/components/radar-toast.js';
import { RadarList } from '../agents/tender-radar/surface/components/radar-list.js';
import { RadarDetail, type DetailActions } from '../agents/tender-radar/surface/components/radar-detail.js';
import { DEFAULT_FILTERS, type Opportunity } from '../agents/tender-radar/surface/model.js';

afterEach(() => { cleanup(); vi.useRealTimers(); });

type KeyInit = { key: string; isComposing?: boolean; keyCode?: number };

/**
 * jsdom 不保证把 `isComposing` 一路带进事件对象，普通 `new KeyboardEvent(..., { isComposing })`
 * 可能静默丢掉它 —— 那测试就会"因为错误的原因"通过。这里构造后核对，必要时补 defineProperty。
 */
function keyEvent({ key, isComposing: composing, keyCode }: KeyInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...(composing === undefined ? {} : { isComposing: composing }),
    ...(keyCode === undefined ? {} : { keyCode }),
  } as KeyboardEventInit);
  if (composing !== undefined && event.isComposing !== composing) Object.defineProperty(event, 'isComposing', { value: composing });
  if (keyCode !== undefined && event.keyCode !== keyCode) Object.defineProperty(event, 'keyCode', { value: keyCode });
  return event;
}

function manualDrawer() {
  const onClose = vi.fn();
  render(<ManualDrawer
    open
    onClose={onClose}
    onSave={vi.fn(async () => undefined)}
    onRecognize={vi.fn(async () => ({}))}
    privateModelAllowed={false}
    busy={false}
  />);
  return onClose;
}

describe('the synthetic keydown really carries the composition signals', () => {
  it('sets isComposing and keyCode 229 on the event we dispatch', () => {
    expect(keyEvent({ key: 'Escape', isComposing: true }).isComposing).toBe(true);
    expect(keyEvent({ key: 'Escape', isComposing: false }).isComposing).toBe(false);
    expect(keyEvent({ key: 'Escape', keyCode: 229 }).keyCode).toBe(229);
  });
});

describe('手动添加商机 keeps its draft when Escape ends a composition', () => {
  it('does not close on an Escape that is still composing (isComposing)', () => {
    const onClose = manualDrawer();
    const title = screen.getByLabelText('商机名称') as HTMLInputElement;
    fireEvent.change(title, { target: { value: '某园区净水设备年度采购' } });

    fireEvent(title, keyEvent({ key: 'Escape', isComposing: true }));

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '手动添加商机' })).toBeTruthy();
    expect((screen.getByLabelText('商机名称') as HTMLInputElement).value).toBe('某园区净水设备年度采购');
  });

  it('does not close when the input method only reports keyCode 229', () => {
    const onClose = manualDrawer();
    const title = screen.getByLabelText('商机名称') as HTMLInputElement;
    fireEvent.change(title, { target: { value: '某园区' } });

    fireEvent(title, keyEvent({ key: 'Escape', keyCode: 229 }));

    expect(onClose).not.toHaveBeenCalled();
    expect((screen.getByLabelText('商机名称') as HTMLInputElement).value).toBe('某园区');
  });

  it('still closes on a plain Escape', () => {
    const onClose = manualDrawer();
    fireEvent(screen.getByLabelText('商机名称'), keyEvent({ key: 'Escape', isComposing: false }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('我的补充 dialogs keep their draft when Escape ends a composition', () => {
  it('leaves the 删除批注 confirmation open while composing', () => {
    const onClose = vi.fn();
    render(<ConfirmModal title="删除批注" confirmLabel="删除" busy={false} onConfirm={vi.fn()} onClose={onClose}><p>批注只保存在本机</p></ConfirmModal>);
    fireEvent(screen.getByText('批注只保存在本机'), keyEvent({ key: 'Escape', isComposing: true }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '删除批注' })).toBeTruthy();

    fireEvent(screen.getByText('批注只保存在本机'), keyEvent({ key: 'Escape', isComposing: false }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps the 我的补充 annotation editor draft on a composing Escape', () => {
    const note = { id: 'N-1', text: '等甲方确认预算', anchor: '预算', createdAt: '2026-12-01T00:00:00Z', basedOn: 1 };
    render(<RadarDetail
      item={noteTender}
      items={[noteTender]}
      notes={[note as unknown as Parameters<typeof RadarDetail>[0]['notes'][number]]}
      analysis={null}
      progress={null}
      busy={false}
      error={null}
      onError={vi.fn()}
      onSelect={vi.fn()}
      actions={detailActions()}
      localContactAvailable={false}
    />);
    fireEvent.click(screen.getByRole('tab', { name: '我的补充' }));
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const editor = screen.getByRole('textbox', { name: '我的补充' }) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '等甲方确认预算，再决定投不投' } });

    fireEvent(editor, keyEvent({ key: 'Escape', isComposing: true }));

    expect(screen.queryByRole('textbox', { name: '我的补充' })).toBeTruthy();
    expect((screen.getByRole('textbox', { name: '我的补充' }) as HTMLTextAreaElement).value).toBe('等甲方确认预算，再决定投不投');
  });

  it('keeps a Layer open while composing', () => {
    const onClose = vi.fn();
    render(<Layer title="演示需求.pdf" onClose={onClose}><textarea aria-label="预览备注" defaultValue="看图说话" /></Layer>);
    fireEvent(screen.getByLabelText('预览备注'), keyEvent({ key: 'Escape', isComposing: true }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent(screen.getByLabelText('预览备注'), keyEvent({ key: 'Escape', isComposing: false }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('radar toast is not dismissed by a composition Escape', () => {
  it('keeps the toast while an IME composition is active', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(<RadarToast message="已保存到本机" onClose={onClose} />);
    fireEvent(window, keyEvent({ key: 'Escape', isComposing: true }));
    fireEvent(window, keyEvent({ key: 'Escape', keyCode: 229 }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent(window, keyEvent({ key: 'Escape', isComposing: false }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('radar list rows do not open on a composition Enter/Space', () => {
  it('ignores Enter and Space while composing but keeps the plain keys', () => {
    const onOpen = vi.fn();
    render(<RadarList
      items={[noteTender]}
      filters={DEFAULT_FILTERS}
      setFilters={vi.fn()}
      loading={false}
      error={null}
      offline={false}
      onRefresh={vi.fn()}
      onOpen={onOpen}
      onManual={vi.fn()}
    />);
    const row = screen.getByText(noteTender.title).closest('tr') as HTMLTableRowElement;

    fireEvent(row, keyEvent({ key: 'Enter', isComposing: true }));
    fireEvent(row, keyEvent({ key: ' ', isComposing: true }));
    fireEvent(row, keyEvent({ key: 'Enter', keyCode: 229 }));
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent(row, keyEvent({ key: 'Enter', isComposing: false }));
    expect(onOpen).toHaveBeenCalledOnce();
    fireEvent(row, keyEvent({ key: ' ', isComposing: false }));
    expect(onOpen).toHaveBeenCalledTimes(2);
  });
});

const noteTender = {
  id: 'T-1', title: '某园区直饮水设备采购', kind: 'manual', buyer: '某园区管委会', region: '深圳', category: '直饮水',
  publishedAt: '2026-11-20T00:00:00Z', updatedAt: '2026-11-20T00:00:00Z', version: 1, sources: [], summary: '', hasDetail: false, privacy: 'team',
} as unknown as Opportunity;

function detailActions(): DetailActions {
  const noop = vi.fn();
  return {
    generate: noop, cancel: noop, export: noop, share: noop, claim: noop, status: noop, feedback: noop, createBid: noop,
    saveNote: vi.fn(async () => undefined), deleteNote: vi.fn(async () => undefined),
    loadOriginal: vi.fn(async () => ({ tenderId: 'T-1', pages: [] })), loadTimeline: vi.fn(async () => []), loadCases: vi.fn(async () => []),
    readAttachment: vi.fn(async () => ({ name: '', bytes: new Uint8Array() })), openAttachment: vi.fn(async () => undefined),
    saveAttachment: vi.fn(async () => undefined), loadContact: vi.fn(async () => ({})), deleteContact: vi.fn(async () => undefined),
    openBidAvailable: true,
  } as DetailActions;
}
