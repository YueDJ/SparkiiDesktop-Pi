/**
 * CJS dynamic-import interop for esbuild `splitting: true` bundles.
 *
 * In the 0.2.5 main bundle, dynamic imports of `mammoth` / `xlsx` are split
 * into chunks that only expose `export default require_xxx()` (the CJS
 * `module.exports`). Named properties such as `mammoth.images` / `XLSX.read`
 * are then `undefined` on the ESM namespace. This helper unwraps the default
 * export when present and otherwise keeps the namespace (source/Vitest and
 * future esbuild versions with named exports).
 *
 * Only use this for external dynamic imports that are known CJS packages.
 */
export function unwrapCjsDefaultExport<T extends object>(mod: T | { default: T }): T {
  const maybe = mod as { default?: T };
  return maybe && typeof maybe === 'object' && maybe.default != null ? maybe.default : (mod as T);
}
