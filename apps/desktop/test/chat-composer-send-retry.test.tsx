/**
 * 发送失败不能丢正文与附件（审计复核 S8 / P1-2、P2-9）。
 *
 * 契约：`ChatComposer.onSend` 返回 `{ ok: false }`（或 reject）时输入框与附件都留着，
 * 预览 URL 不 revoke；成功才清空并释放 URL；带图不发送直接卸载也要释放。
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import { ChatComposer, type ChatComposerProps, type ComposerSendOutcome } from '@sparkii/ui';

beforeEach(() => {
  let seq = 0;
  (URL as unknown as { createObjectURL: unknown }).createObjectURL = vi.fn(() => `blob:preview-${++seq}`);
  (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
});

function composerProps(over: Partial<ChatComposerProps> = {}): ChatComposerProps {
  return {
    busy: false,
    workspacePath: 'C:/ws',
    onChooseWorkspace: vi.fn(),
    onOpenWorkspace: vi.fn(),
    getLocalPath: (file: File) => `C:/tmp/${file.name}`,
    modelProps: {
      model: null,
      defaultModel: null,
      models: [],
      thinkingLevel: null,
      thinkingLevels: [],
      onModelChange: vi.fn(),
      onThinkingLevelChange: vi.fn(),
    },
    onSend: vi.fn(() => ({ ok: true })),
    onStop: vi.fn(),
    ...over,
  };
}

function typeDraft(text: string) {
  fireEvent.change(screen.getByTestId('composer-input'), { target: { value: text } });
}

async function attachImage(container: HTMLElement): Promise<void> {
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File([new Uint8Array([1, 2, 3])], 'plan.png', { type: 'image/png' });
  await act(async () => {
    fireEvent.change(input, { target: { files: [file] } });
  });
}

function send(): void {
  fireEvent.click(screen.getByTestId('composer-send'));
}

describe('ChatComposer · 发送失败保住正文与附件', () => {
  it('onSend 返回 { ok: false } 时输入与附件仍在，且不释放预览 URL', async () => {
    const props = composerProps({ onSend: vi.fn((): ComposerSendOutcome => ({ ok: false })) });
    const view = render(<ChatComposer {...props} />);
    await attachImage(view.container);
    typeDraft('汕昆高速的概括');

    await act(async () => { send(); });

    expect(props.onSend).toHaveBeenCalledTimes(1);
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('汕昆高速的概括');
    // 附件行还在（含图片预览），没有 revoke。
    expect(screen.getByText('plan.png')).toBeTruthy();
    expect(view.container.querySelector('.ui-composer-file-thumb img')).toBeTruthy();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });

  it('异步 onSend 解析为 { ok: false } 时同样保留（可立即重发）', async () => {
    const onSend = vi.fn(async (): Promise<ComposerSendOutcome> => ({ ok: false }));
    const props = composerProps({ onSend });
    const view = render(<ChatComposer {...props} />);
    await attachImage(view.container);
    typeDraft('这条商机的判断依据是什么');

    await act(async () => { send(); });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('这条商机的判断依据是什么');
    expect(screen.getByText('plan.png')).toBeTruthy();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    // 再点一次就能原地重发同一份内容（附件仍在）。
    await act(async () => { send(); });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1][0]).toBe('这条商机的判断依据是什么');
    expect(onSend.mock.calls[1][1]).toHaveLength(1);
  });

  it('onSend reject 时也不清空输入', async () => {
    const props = composerProps({ onSend: vi.fn(async () => { throw new Error('boom'); }) });
    render(<ChatComposer {...props} />);
    typeDraft('不要丢');

    await act(async () => { send(); });

    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('不要丢');
  });

  it('成功时清空输入与附件，并释放预览 URL', async () => {
    const props = composerProps({ onSend: vi.fn(() => ({ ok: true })) });
    const view = render(<ChatComposer {...props} />);
    await attachImage(view.container);
    typeDraft('发出去了');

    await act(async () => { send(); });

    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('');
    expect(screen.queryByText('plan.png')).toBeNull();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(URL.createObjectURL.mock.calls.length);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview-1');
  });

  it('带图不发送直接卸载时释放未发送的预览 URL（P2-9）', async () => {
    const props = composerProps();
    const view = render(<ChatComposer {...props} />);
    await attachImage(view.container);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);

    view.unmount();

    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview-1');
  });
});
