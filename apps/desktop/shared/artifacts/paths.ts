/**
 * P0 监听面 + 忽略表（设计 §4.1）。
 *
 * 监听面 = `output/**`、`project.json`、`input/**`。
 * 忽略表 = 任意段以 `.` 开头的点文件/点目录、`*.tmp`、`output/versions/**`。
 *
 * 为什么必须忽略这三类：
 *  - 工作区每次原子写盘都先落一个 `.xxxxx.tmp` 再 rename（workspace-file-service），
 *    不忽略它，一次写盘会变成两条事件；
 *  - 版本快照目录 `output/versions/**` 在用户每次保存时批量写，它不是正文变化；
 *  - `output/.pipeline/**`（P1 的重启恢复缓存）等点目录同理。
 *
 * 这里**只做路径判断**：不读盘、不看事件类型（Windows 上 `fs.watch` 的类型不可信，
 * 事件只当提示，真值靠 fenced 读 + 哈希）。
 */

const WINDOWS_DRIVE = /^[a-zA-Z]:[\\/]/;

/** 归一为 posix 相对路径；绝对路径 / 穿越 / 空串一律 `null`。 */
export function normalizeArtifactPath(raw: string): string | null {
  const value = String(raw ?? '').trim();
  if (!value || value.includes('\0')) return null;
  if (WINDOWS_DRIVE.test(value) || value.startsWith('/') || value.startsWith('\\')) return null;
  const slashed = value.replace(/\\/g, '/').replace(/^\.\/+/, '');
  const parts: string[] = [];
  for (const part of slashed.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return null;
    parts.push(part);
  }
  return parts.length ? parts.join('/') : null;
}

/** `fs.watch` 给的绝对文件名 → 工作区相对路径；根外 / 越界 → `null`。 */
export function artifactPathOf(absolute: string, workspaceRoot: string): string | null {
  const abs = String(absolute ?? '').replace(/\\/g, '/');
  const root = String(workspaceRoot ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!abs || !root) return null;
  const lowerAbs = abs.toLowerCase();
  const lowerRoot = root.toLowerCase();
  if (!lowerAbs.startsWith(`${lowerRoot}/`)) return null;
  return normalizeArtifactPath(abs.slice(root.length + 1));
}

/** 监听面：`output/**`、工作区根的 `project.json`、`input/**`。 */
export function isWatchedArtifactPath(relative: string): boolean {
  const rel = normalizeArtifactPath(relative);
  if (!rel) return false;
  if (rel === 'project.json') return true;
  return rel.startsWith('output/') || rel.startsWith('input/');
}

/** 忽略表：点文件/点目录、`*.tmp`、`output/versions/**`。 */
export function isIgnoredArtifactPath(relative: string): boolean {
  const rel = normalizeArtifactPath(relative);
  if (!rel) return false;
  const segments = rel.split('/');
  if (segments.some((segment) => segment.startsWith('.'))) return true;
  if (segments[segments.length - 1].toLowerCase().endsWith('.tmp')) return true;
  if (segments[0] === 'output' && segments[1] === 'versions') return true;
  return false;
}

/** 这条相对路径该不该产生产物事件（表面 ∩ 取反忽略表）。 */
export function isArtifactChangePath(relative: string): boolean {
  return isWatchedArtifactPath(relative) && !isIgnoredArtifactPath(relative);
}
