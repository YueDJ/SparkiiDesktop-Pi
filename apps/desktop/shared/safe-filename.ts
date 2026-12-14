/**
 * 跨智能体附件/项目资料的显示文件名清洗（单一实现）。
 *
 * 只做“安全 + 可辨识”两件事：
 *  - 去掉路径前缀（`../`、`C:\...`）与路径分隔符，绝不保留目录结构；
 *  - 只替换各平台非法/控制字符为 `_`，**保留中文与其它 Unicode 字符**、编号与扩展名。
 *
 * 不做去重；调用方各自保留原有去重/冲突策略（material-import 的 `_2`，context staging 的拒绝重名）。
 */
const ILLEGAL_FILENAME_CHARS = /[\u0000-\u001f\u007f<>:"/\\|?*]/g;
/** Windows 保留设备名（不带扩展名时也无法创建/打开）；加前缀 `_` 而不是丢字符。 */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function truncateKeepingExtension(name: string, maxLength: number): string {
  if (name.length <= maxLength) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
  const stemBudget = Math.max(1, maxLength - ext.length);
  const stem = name.slice(0, stemBudget).replace(/[. ]+$/g, '');
  return `${stem}${ext}`;
}

export function sanitizeFileName(raw: unknown, opts: { maxLength?: number } = {}): string {
  if (typeof raw !== 'string') return '';
  // 同时兼容 Windows 与 POSIX 分隔符，只取最后一段作为文件名。
  const base = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  let name = base
    .replace(ILLEGAL_FILENAME_CHARS, '_')
    .replace(/^[. ]+/, '')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!name || name === '.' || name === '..') return '';
  if (WINDOWS_RESERVED.test(name)) name = `_${name}`;
  const maxLength = opts.maxLength && opts.maxLength > 0 ? Math.floor(opts.maxLength) : 0;
  if (maxLength) name = truncateKeepingExtension(name, maxLength).replace(/[. ]+$/g, '');
  if (!name || name === '.' || name === '..') return '';
  return name;
}
