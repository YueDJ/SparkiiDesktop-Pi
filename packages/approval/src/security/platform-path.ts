import { dirname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path';

/**
 * 平台中立的路径原语。
 *
 * 产品只跑 Windows（Electron 主进程 + NSIS 安装事务），但**围栏的判定对象是
 * win32 形态的绝对路径**（`C:\…`、`D:/…`、`\\srv\share`）。而 `node:path` 的
 * `isAbsolute` / `resolve` / `dirname` / `join` / `relative` 全都是**按宿主平台**
 * 选实现的：
 *
 *   POSIX 上 `isAbsolute('C:/ws/src/a.ts') === false`
 *   ⇒ `resolve('C:/ws', 'C:/ws/src/a.ts')` = `/home/runner/work/…/C:/ws/C:/ws/src/a.ts`
 *   ⇒ 工作区内的写被判成 `scope: 'external'`
 *   ⇒ 策略层给出 `workspace.write-outside`（deny），而真实现场应该是 `workspace.crud`。
 *
 * 这条偏差在 Windows 上永远走不到（两种语义等价），但 CI 跑在 Linux 上，
 * 于是六个测试文件同时红——它们报的不是六个 bug，是同一条根因。
 *
 * 这里的口径是**按形态**判定，而不是按宿主平台：
 *   - 看起来像 win32 绝对路径（盘符 / UNC / `\\?\`）⇒ 用 `win32` 语义；
 *   - 其余 ⇒ 用宿主平台语义（真实临时目录、POSIX 路径的用例照旧，行为一字不变）。
 *
 * 注意：本模块只做**字符串层面**的解析，不碰文件系统，也不做 realpath——
 * 需要真实对象身份的地方仍然交给 `WorkspacePathProbe`。
 */

const WIN32_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;
const WIN32_UNC = /^\\\\[^\\]/;
/** `\\?\C:\…` / `\\?\UNC\srv\share`：扩展长度前缀，同样是 win32 绝对路径。 */
const WIN32_EXTENDED = /^\\\\[?.]\\/;

/** 形态判定：这条路径是否应当按 win32 语义解析。 */
export function isWin32Path(value: string): boolean {
  const text = String(value ?? '');
  return (
    WIN32_DRIVE_ABSOLUTE.test(text)
    || WIN32_UNC.test(text)
    || WIN32_EXTENDED.test(text)
  );
}

/** 路径是否绝对（win32 形态 OR 宿主平台形态）。 */
export function isAbsolutePath(value: string): boolean {
  const text = String(value ?? '');
  if (isWin32Path(text)) return win32.isAbsolute(text.replace(/\//g, '\\'));
  return isAbsolute(text);
}

/**
 * 解析路径（`path.resolve` 的形态感知版本）。
 *
 * 只要有任意一段是 win32 绝对路径，就整体按 win32 解析——这正是
 * `resolve(base, target)` 的语义：绝对路径会重置 base。
 */
export function resolvePath(base: string, ...parts: Array<string | undefined>): string {
  const all = [base, ...parts].filter((part): part is string => typeof part === 'string' && part !== '');
  if (all.some(isWin32Path)) return win32.resolve(all[0]!, ...all.slice(1));
  return resolve(all[0]!, ...all.slice(1));
}

/** 单段解析：只解析一段（不拼 base），形态感知。 */
export function resolveSinglePath(value: string): string {
  return isWin32Path(value) ? win32.resolve(value) : resolve(value);
}

/** `path.join` 的形态感知版本。 */
export function joinPath(base: string, ...parts: Array<string | undefined>): string {
  const all = [base, ...parts].filter((part): part is string => typeof part === 'string' && part !== '');
  if (all.some(isWin32Path)) return win32.join(all[0]!, ...all.slice(1));
  return join(all[0]!, ...all.slice(1));
}

/** `path.dirname` 的形态感知版本。 */
export function dirnamePath(value: string): string {
  const text = String(value ?? '');
  return isWin32Path(text) ? win32.dirname(text.replace(/\//g, '\\')) : dirname(text);
}

/** 分隔符：`sep` 的形态感知版本。 */
export function sepOf(value: string): string {
  return isWin32Path(value) ? '\\' : posix.sep;
}

/** win32 大小写不敏感；POSIX 形态保持大小写敏感（真实的 Linux 临时目录就是敏感的）。 */
function comparisonKey(value: string): string {
  if (isWin32Path(value)) return win32.normalize(value.replace(/\//g, '\\')).replace(/\\+$/, '').toLowerCase();
  const normalized = resolve(value);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

/** 归一化比较键（围栏内部用；不要拿去显示）。 */
export function pathComparisonKey(value: string): string {
  return comparisonKey(value);
}

/** 比较键的通用形态：正斜杠 + 无尾分隔符（用于 payload/identity 这类稳定文本）。 */
export function pathKeyOf(value: string): string {
  const key = comparisonKey(value).replace(/\\/g, '/');
  return key.length > 1 ? key.replace(/\/+$/, '') : key;
}

function segmentsOf(value: string): string[] {
  return comparisonKey(value).replace(/\\/g, '/').split('/').filter((segment) => segment.length > 0);
}

/**
 * `target` 是否等于 `root` 或落在 `root` 之下（按**路径段**边界判断）。
 *
 * 不用字符串 `startsWith`：`C:/ws` 不能把 `C:/ws2/a.txt` 判成"在工作区里"。
 */
export function isSameOrDescendantPath(root: string, target: string): boolean {
  if (!root || !target) return false;
  const rootSegments = segmentsOf(root);
  const targetSegments = segmentsOf(target);
  // 盘符/UNC 根这类 `C:` 段的比较：两边都必须按同一形态解析才有意义。
  if (rootSegments.length === 0 || targetSegments.length < rootSegments.length) return false;
  return rootSegments.every((segment, index) => segment === targetSegments[index]);
}

/** `relative(root, target)` 的形态感知版本（win32 下大小写不敏感）。 */
export function relativePath(root: string, target: string): string {
  if (isWin32Path(root) || isWin32Path(target)) {
    return win32.relative(root.replace(/\//g, '\\'), target.replace(/\//g, '\\'));
  }
  return relative(root, target);
}
