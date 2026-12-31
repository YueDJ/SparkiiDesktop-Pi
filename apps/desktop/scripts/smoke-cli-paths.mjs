// Shared CLI path resolution for item 381 smoke scripts.
// Relative CLI arguments are resolved against process.cwd() (so commands work
// from the repo root as documented), while omitted --app-out defaults to
// apps/desktop/out/win-unpacked resolved from the script location.
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function resolveCliPath(value, base = process.cwd()) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const trimmed = value.trim();
  return isAbsolute(trimmed) ? trimmed : resolve(base, trimmed);
}

export function resolveAppOutDir(appOut, base = process.cwd()) {
  const explicit = resolveCliPath(appOut, base);
  return explicit ?? join(desktopRoot, 'out', 'win-unpacked');
}
