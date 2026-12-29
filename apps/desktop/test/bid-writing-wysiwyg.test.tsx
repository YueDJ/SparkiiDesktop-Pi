import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, waitFor, cleanup, act, fireEvent } from '@testing-library/react';
import WysiwygEditor from '../agents/bid-writing/surface/wysiwyg.js';

// Minimal 1x1 PNG bytes, base64.
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
  vi.restoreAllMocks();
});

describe('WYSIWYG editor (B1 / architect review round 2)', () => {
  beforeEach(() => {
    // jsdom does not implement object URLs / atob fully in all setups.
    if (!URL.createObjectURL) (URL as any).createObjectURL = vi.fn(() => 'blob:mock');
    if (!URL.revokeObjectURL) (URL as any).revokeObjectURL = vi.fn();
  });

  it('renders images as visible blocks (no raw ![]() source) and loads bytes via fenced workspaceReadBytes', async () => {
    const workspaceReadBytes = vi.fn().mockResolvedValue({ ok: true, op: 'readBytes', path: '', bytesBase64: PNG_B64 });
    (window as any).sparkii = { workspaceReadBytes };
    const onEditFigure = vi.fn();
    render(
      <WysiwygEditor
        value={'# 方案\n\n![总体架构](figures/arch.png)\n\n正文段落'}
        sessionId="sess-1"
        onChange={() => {}}
        onEditFigure={onEditFigure}
        placeholder="正文"
      />,
    );
    // WYSIWYG mode: raw markdown source is NOT shown as text.
    expect(screen.queryByText(/!\[总体架构\]/)).toBeNull();
    // Image is a visible block; clicking it asks to edit the source.
    const fig = await screen.findByText('编辑图源');
    await act(async () => { fig.click(); });
    expect(onEditFigure).toHaveBeenCalledWith('figures/arch.png');
    // Bytes loaded through the fenced workspace IPC with the correct workspace
    // path mapping (figures/ -> output/figures/, NOT output/manuscript/).
    await waitFor(() => {
      expect(workspaceReadBytes).toHaveBeenCalledWith({ sessionId: 'sess-1', path: 'output/figures/arch.png' });
    });
  });

  it('renders `pending:` material refs as a placeholder block without asking for bytes', async () => {
    // 占位 PNG 只有导出时才写进 output/figures/：写作阶段去读它必然是断图，
    // 所以断言的是「一次 workspaceReadBytes 都不发」。
    const workspaceReadBytes = vi.fn().mockResolvedValue({ ok: false, code: 'NOT_FOUND', reason: 'missing' });
    (window as any).sparkii = { workspaceReadBytes };
    render(
      <WysiwygEditor
        value={'# 资质\n\n![营业执照（副本）](pending:营业执照（副本）)\n\n![资质证书](figures/cert.png)'}
        sessionId="sess-1"
        onChange={() => {}}
        onEditFigure={() => {}}
        placeholder="正文"
      />,
    );
    // 占位块在，断图不在：正文里没有指向 pending: 的 <img src="pending:…">。
    const pending = document.querySelector('[data-pending-figure]') as HTMLElement;
    expect(pending).toBeTruthy();
    expect(pending.textContent).toContain('营业执照（副本）');
    expect(pending.textContent).toContain('素材待插入');
    expect(pending.textContent).toContain('导出后可在 Word 里双击替换');
    expect(document.querySelector('img[src^="pending:"]')).toBeNull();
    // 真图照旧读字节，占位图一次都不读。
    await waitFor(() => {
      expect(workspaceReadBytes).toHaveBeenCalledWith({ sessionId: 'sess-1', path: 'output/figures/cert.png' });
    });
    const pendingReads = workspaceReadBytes.mock.calls.filter(([arg]: [any]) => String(arg?.path ?? '').includes('pending'));
    expect(pendingReads).toHaveLength(0);
  });

  it('falls back to 未命名素材 when a `pending:` ref has an empty alt', async () => {
    const workspaceReadBytes = vi.fn().mockResolvedValue({ ok: true, bytesBase64: '' });
    (window as any).sparkii = { workspaceReadBytes };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <WysiwygEditor value={'![ ](pending:营业执照（副本）)'} sessionId="sess-1" onChange={() => {}} onEditFigure={() => {}} placeholder="正文" />,
    );
    const pending = document.querySelector('[data-pending-figure]') as HTMLElement;
    expect(pending).toBeTruthy();
    expect(pending.getAttribute('data-pending-figure')).toBe('未命名素材');
    // 引用里写了名称就放进 tooltip：正文不让名字消失，也不替用户编一个。
    expect(pending.getAttribute('title')).toContain('营业执照（副本）');
    expect(pending.textContent).toContain('未命名素材');
    expect(workspaceReadBytes).not.toHaveBeenCalled();
    // 空 alt 是正常输入：控制台不许出错误。
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('clicking the rendered body opens whole-chapter source preserving markdown byte-for-byte', async () => {
    (window as any).sparkii = {};
    const md = '# 标题\n\n正文带 **加粗** 与 ![图](figures/a.png)';
    render(
      <WysiwygEditor value={md} sessionId="s1" onChange={() => {}} onEditFigure={() => {}} placeholder="正文" />,
    );
    expect(screen.queryByText('查看源码')).toBeNull();
    await act(async () => { (document.querySelector('.bw-wysiwyg-body') as HTMLElement).click(); });
    const ta = screen.getByPlaceholderText('正文') as HTMLTextAreaElement;
    expect(ta.value).toBe(md);
  });

  it('saves via the checkmark and returns to the rendered view', async () => {
    (window as any).sparkii = {};
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <WysiwygEditor value="# 标题" sessionId="s1" onChange={() => {}} onSave={onSave} onEditFigure={() => {}} placeholder="正文" />,
    );
    await act(async () => { (document.querySelector('.bw-wysiwyg-body') as HTMLElement).click(); });
    await act(async () => { (screen.getByLabelText('保存并返回渲染态') as HTMLButtonElement).click(); });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.bw-wysiwyg-body')).toBeTruthy();
    expect(screen.queryByPlaceholderText('正文')).toBeNull();
  });

  it('renders a keyboard-focusable 编辑正文 button that enters edit on Enter and Space', async () => {
    (window as any).sparkii = {};
    const md = '# 标题\n\n正文内容';
    const first = render(
      <WysiwygEditor value={md} sessionId="s1" onChange={() => {}} onEditFigure={() => {}} placeholder="正文" />,
    );
    const button = screen.getByRole('button', { name: '编辑正文' });
    expect(button.getAttribute('tabindex')).not.toBe('-1');
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.keyDown(button, { key: 'Enter' });
    const ta = screen.getByPlaceholderText('正文') as HTMLTextAreaElement;
    expect(ta.value).toBe(md);
    first.unmount();

    render(
      <WysiwygEditor value={md} sessionId="s1" onChange={() => {}} onEditFigure={() => {}} placeholder="正文" />,
    );
    const spaceButton = screen.getByRole('button', { name: '编辑正文' });
    fireEvent.keyDown(spaceButton, { key: ' ' });
    expect((screen.getByPlaceholderText('正文') as HTMLTextAreaElement).value).toBe(md);
  });
});
