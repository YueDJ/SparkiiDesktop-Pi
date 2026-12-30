import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('../agents/contract-review/surface/LegacySurface.js', () => {
  throw new Error('simulated legacy chunk load failure');
});

import { ContractSurface } from '../agents/contract-review/surface/components/LazyLegacy.js';

describe('LegacySurface lazy loading failure boundary', () => {
  it('shows an error card instead of a white screen when the lazy chunk rejects', async () => {
    render(
      <ContractSurface
        state={{ documents: [] }}
        workflow={{ status: 'idle' }}
        onAction={vi.fn()}
        onRequestExport={vi.fn()}
      />,
    );
    const error = await screen.findByTestId('legacy-surface-error');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('旧版审核视图加载失败');
    expect(error.textContent).toContain('用最新清单重新审核');
  });
});
