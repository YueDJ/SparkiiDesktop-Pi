import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { StrictMode, useState } from 'react';
import { ConfirmModal } from '../shared/feedback/index.js';

afterEach(cleanup);

function Harness({ dangerous = false }: { dangerous?: boolean }) {
  const [open, setOpen] = useState(false);
  const onConfirm = vi.fn();
  const onClose = vi.fn(() => setOpen(false));
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>打开确认</button>
      {open && (
        <ConfirmModal
          title="删除记录"
          confirmLabel="删除"
          danger={dangerous}
          onConfirm={onConfirm}
          onClose={onClose}
        >
          <p>删除后不可恢复。</p>
        </ConfirmModal>
      )}
    </>
  );
}

describe('shared ConfirmModal keyboard and focus', () => {
  it('traps Tab, closes on Esc, returns focus to the trigger, and cancels without confirming', async () => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: '打开确认' });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog', { name: '删除记录' });
    const cancel = screen.getByTestId('confirm-modal-cancel');
    const confirm = screen.getByTestId('confirm-modal-confirm');
    const close = screen.getByTestId('confirm-modal-close');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(cancel);

    confirm.focus();
    fireEvent.keyDown(confirm, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    close.focus();
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(confirm);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('keeps initial focus inside the dialog and restores focus under StrictMode', async () => {
    render(<StrictMode><Harness /></StrictMode>);
    const trigger = screen.getByRole('button', { name: '打开确认' });
    trigger.focus();
    fireEvent.click(trigger);
    const cancel = screen.getByTestId('confirm-modal-cancel');
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('marks destructive confirm buttons with danger semantics', () => {
    render(
      <ConfirmModal title="覆盖记录" confirmLabel="覆盖" danger onConfirm={vi.fn()} onClose={vi.fn()}>
        <p>覆盖后不可恢复。</p>
      </ConfirmModal>,
    );
    expect(screen.getByTestId('confirm-modal-confirm').className).toContain('bw-btn-danger');
  });
});
