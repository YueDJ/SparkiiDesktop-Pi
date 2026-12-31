import { app } from 'electron';

/** Documents directory with a dev-only E2E override (never honored in packaged builds). */
export function documentsDir(): string {
  const override = !app.isPackaged ? process.env.SPARKII_E2E_DOCUMENTS_DIR : undefined;
  if (typeof override === 'string' && override.trim()) return override.trim();
  return app.getPath('documents');
}
