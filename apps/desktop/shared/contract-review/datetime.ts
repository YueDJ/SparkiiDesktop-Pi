/**
 * 合同审核时间显示口径（渲染层与导出共用一份）：
 * - 带时区标记（Z / ±HH:mm）的 ISO 时间：走 Date 按本机时区换算后显示 `YYYY-MM-DD HH:mm`；
 * - 无时区的裸时间字符串：按墙上时间原样截到分钟，不做二次偏移；
 * - 空值 → `—`；非法值返回原值。
 */
const pad = (value: number): string => String(value).padStart(2, '0');

const ZONED_SUFFIX_RE = /(?:[zZ]|[+-]\d{2}:?\d{2})$/;

export function formatLocalDateTime(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatDateTime(value: string | undefined | null): string {
  if (!value) return '—';
  const raw = String(value).trim();
  if (!raw) return '—';
  const zoned = ZONED_SUFFIX_RE.test(raw);
  const date = new Date(raw);
  if (zoned) {
    if (Number.isNaN(date.getTime())) return raw;
    return formatLocalDateTime(date);
  }
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(raw);
  if (match) return `${match[1]} ${match[2]}`;
  if (Number.isNaN(date.getTime())) return raw;
  return formatLocalDateTime(date);
}

/** 按本机时区取 `YYYY-MM-DD`（用于导出意见书「审查日期」，避免 UTC slice 跨日漂移）。 */
export function formatLocalDate(value: string | undefined | null): string {
  if (!value) return '';
  const raw = String(value).trim();
  if (!raw) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw);
    return match ? match[1]! : '';
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
