/**
 * Stable path bases for the main-process bundle (P1-1 / V2-B6).
 *
 * esbuild `splitting: true` moves dynamic imports into `dist-electron/main/chunks/*`.
 * Any module that derives repo/resource paths from `import.meta.url` would then
 * resolve one directory deeper. This module is the single entry-chunk anchor:
 * callers use `mainDir` / `repoRoot` / `resourcesRoot` instead of recomputing
 * their own `import.meta.url` base. It intentionally stays in the entry chunk.
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface PathBases {
  mainDir: string;
  repoRoot: string;
  resourcesRoot?: string;
}

export function computePathBases(
  moduleUrl: string = import.meta.url,
  env: NodeJS.ProcessEnv = process.env,
  processResourcesPath?: string,
): PathBases {
  const mainDir = dirname(fileURLToPath(moduleUrl));
  // Source: apps/desktop/electron/main -> apps/desktop
  // Built:  apps/desktop/dist-electron/main -> apps/desktop
  const repoRoot = resolve(mainDir, '../..');
  const explicitResources = env.SPARKII_RESOURCES_PATH;
  const fromProcess = processResourcesPath
    ?? (process as { resourcesPath?: string }).resourcesPath;
  const resourcesRoot = typeof explicitResources === 'string' && explicitResources.length > 0
    ? explicitResources
    : (typeof fromProcess === 'string' && fromProcess.length > 0 ? fromProcess : undefined);
  return {
    mainDir,
    repoRoot,
    ...(resourcesRoot ? { resourcesRoot } : {}),
  };
}

const bases = computePathBases();

export const mainDir = bases.mainDir;
export const repoRoot = bases.repoRoot;
export const resourcesRoot = bases.resourcesRoot;

export function stabilizedMainEntryPath(...segments: string[]): string {
  return join(mainDir, ...segments);
}
