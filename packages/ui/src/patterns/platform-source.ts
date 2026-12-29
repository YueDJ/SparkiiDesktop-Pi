/**
 * 平台来源文案的唯一实现（设计 v8 §3.2 / 步 5b）。
 *
 * 本批次只上两态：**已登录由平台提供** / **未登录**。第三态「单机试点」需要
 * 平台先提供字段（计划 P4，`features.singleMachinePilot` 在契约与平台代码 0 命中），
 * 拿到答复后再加，不在客户端自造。
 *
 * 抽屉与设置页都调这一个函数，避免同一件事三种说法。
 */
export interface PlatformSourceState {
  managed: boolean;
  state: string;
}

export function platformSourceCopy(platform: PlatformSourceState): string {
  if (!platform.managed) return '未登录';
  return platform.state === 'live' ? '由平台提供' : '由平台托管 · 待重新登录';
}

/**
 * 账号标识的隐私最小化展示：保留邮箱本地部分前 1–2 个字符，其余以 `***` 代替，
 * 域名保持不变（例如 `sadmin@cyml.com` → `sa***@cyml.com`）。
 * 需要复制完整账号时由调用方通过 title 或「显示完整」开关提供，不默认明文铺在页面上。
 */
export function maskAccountEmail(email?: string | null): string {
  const raw = (email ?? '').trim();
  if (!raw) return '';
  const at = raw.lastIndexOf('@');
  if (at <= 0) {
    const keep = raw.length <= 1 ? 1 : 2;
    return `${raw.slice(0, keep)}***`;
  }
  const local = raw.slice(0, at);
  const domain = raw.slice(at + 1);
  const keep = local.length <= 1 ? 1 : 2;
  return `${local.slice(0, keep)}***@${domain}`;
}
