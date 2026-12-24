/**
 * 构建期闸门：renderer bundle 绝不能再打进 Node-only 原生模块（better-sqlite3）。
 *
 * 背景：2026-12 的审批 UI 重构从 `@sparkii/approval` 根入口值导入常量，Vite 把
 * `audit.ts -> better-sqlite3` 一起打进 dist/assets/index-*.js；Electron file://
 * 加载时在模块初始化抛 `TypeError: i is not a function`，整页白屏（#root 为空）。
 * 这个脚本在 `pnpm build:renderer` 末尾扫描产物，命中即失败，避免再发白屏包。
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const assetsDir = join(here, '..', 'dist', 'assets');
const FORBIDDEN = ['better_sqlite3.node', 'better-sqlite3', 'better_sqlite3'];
const offenders = [];
if (!existsSync(assetsDir)) {
  console.error(`[check-renderer-bundle] missing renderer assets dir: ${assetsDir}`);
  process.exit(1);
}
for (const name of readdirSync(assetsDir)) {
  if (!name.endsWith('.js')) continue;
  const full = join(assetsDir, name);
  if (!statSync(full).isFile()) continue;
  const text = readFileSync(full, 'utf8');
  for (const marker of FORBIDDEN) {
    if (text.includes(marker)) {
      offenders.push({ file: name, marker });
      break;
    }
  }
}
if (offenders.length > 0) {
  console.error('[check-renderer-bundle] renderer bundle contains Node-only sqlite markers (Electron white-screen risk):');
  for (const o of offenders) console.error(`  - ${o.file}: ${o.marker}`);
  process.exit(1);
}
console.log('[check-renderer-bundle] OK: no better-sqlite3 markers in renderer assets');
