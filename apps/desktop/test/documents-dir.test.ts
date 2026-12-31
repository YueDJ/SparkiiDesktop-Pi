import { describe, expect, it, vi, afterEach } from 'vitest';

const state = vi.hoisted(() => ({ packaged: false, documents: 'C:/real/Documents' }));
vi.mock('electron', () => ({
  app: {
    get isPackaged() { return state.packaged; },
    getPath: () => state.documents,
  },
}));

import { documentsDir } from '../electron/main/documents-dir.js';

afterEach(() => {
  state.packaged = false;
  state.documents = 'C:/real/Documents';
  delete process.env.SPARKII_E2E_DOCUMENTS_DIR;
});

describe('documentsDir E2E isolation', () => {
  it('uses dev-only SPARKII_E2E_DOCUMENTS_DIR when unpackaged and ignores it when packaged', () => {
    process.env.SPARKII_E2E_DOCUMENTS_DIR = 'C:/temp/e2e-documents';
    expect(documentsDir()).toBe('C:/temp/e2e-documents');
    state.packaged = true;
    expect(documentsDir()).toBe('C:/real/Documents');
  });
  it('falls back to app.getPath(documents) when override is absent or blank', () => {
    expect(documentsDir()).toBe('C:/real/Documents');
    process.env.SPARKII_E2E_DOCUMENTS_DIR = '   ';
    expect(documentsDir()).toBe('C:/real/Documents');
  });
});
