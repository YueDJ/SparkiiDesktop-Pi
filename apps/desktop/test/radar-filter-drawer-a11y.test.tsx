import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { RadarList } from '../agents/tender-radar/surface/components/radar-list.js';
import { DEFAULT_FILTERS } from '../agents/tender-radar/surface/model.js';

afterEach(cleanup);

function renderList() {
  render(
    <RadarList
      items={[]}
      filters={DEFAULT_FILTERS}
      setFilters={vi.fn()}
      loading={false}
      error={null}
      offline={false}
      onRefresh={vi.fn()}
      onOpen={vi.fn()}
      onManual={vi.fn()}
    />,
  );
}

describe('C-02 radar filter drawer keyboard and focus', () => {
  it('focuses the first control on open, traps Tab, closes on Esc, and returns focus to the filter button', () => {
    renderList();
    const trigger = screen.getByRole('button', { name: /^筛选/ });
    trigger.focus();
    fireEvent.click(trigger);

    const drawer = screen.getByTestId('radar-filter-drawer');
    expect(drawer.getAttribute('aria-modal')).toBe('true');
    const firstField = screen.getByLabelText('采购人');
    expect(document.activeElement).toBe(firstField);

    const closeButton = screen.getByRole('button', { name: '关闭筛选' });
    const doneButton = screen.getByRole('button', { name: '完成' });
    doneButton.focus();
    fireEvent.keyDown(doneButton, { key: 'Tab' });
    expect(document.activeElement).toBe(closeButton);
    fireEvent.keyDown(closeButton, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(doneButton);

    fireEvent.keyDown(doneButton, { key: 'Escape' });
    expect(screen.queryByTestId('radar-filter-drawer')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes from the backdrop and still returns focus to the filter button', () => {
    renderList();
    const trigger = screen.getByRole('button', { name: /^筛选/ });
    trigger.focus();
    fireEvent.click(trigger);
    const backdrop = document.querySelector('.filter-drawer-backdrop') as HTMLElement;
    expect(backdrop).toBeTruthy();
    fireEvent.click(backdrop);
    expect(screen.queryByTestId('radar-filter-drawer')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
