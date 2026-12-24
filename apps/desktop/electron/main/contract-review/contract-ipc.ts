/**
 * 合同审核 P0 · IPC 骨架（W1 建配置通道，W4/W5 后续 Append 审核/决策/导出 handler）。
 *
 * 冻结通道名来自 CONTRACT_IPC_CHANNELS（W0 §2.4）：
 * - sparkii:contractConfigState / contractConfigRefresh / contractConfigUpdateNow
 * - 事件 sparkii:event:contract-config
 * - sparkii:openPlatformContractSettings（仅管理员角色 + server.base_url 同源 http/https）
 * 不注册 contractResume / 旧简称别名 / 任何 admin 写通道代理（N2）。
 */
import { ipcMain, shell } from 'electron';
import {
  CONTRACT_IPC_CHANNELS,
  type ContractConfigViewState,
} from '../../../shared/contract-review/types-config.js';
import type { ContractConfigService, ContractPlatformSession } from './config-service.js';
import type { ContractExportService } from './export-service.js';
import { registerContractExportIpc } from './export-ipc.js';

export interface ContractIpcPlatform extends ContractPlatformSession {
  contractRoles?(): string[];
  contractServerBaseUrl?(): string | null;
}

export interface ContractIpcWindow {
  webContents: { send(channel: string, payload: unknown): void };
}

export interface ContractIpcContext {
  configService: ContractConfigService;
  platform: ContractIpcPlatform;
  getWindow?: () => ContractIpcWindow | null;
  openExternal?: (url: string) => Promise<void> | void;
  /** 测试/上层需要可观测事件时注入；缺省走 getWindow().webContents.send。 */
  onConfigEvent?: (state: ContractConfigViewState) => void;
  /** W5：合同导出服务（Main 注入；缺省不注册导出通道，保持配置 IPC 测试兼容）。 */
  exportService?: ContractExportService;
}

export function isPlatformAdminRoles(roles: readonly string[]): boolean {
  return roles.some((role) => role === 'admin' || role === 'super_admin');
}

/**
 * 仅允许 http/https 同源地址，拼固定管理台路径；不拼接深链、不接受任意输入 URL。
 * server.base_url 带路径时也只取同源 origin。
 */
export function resolvePlatformContractSettingsUrl(rawBaseUrl: string | null | undefined): string | null {
  if (typeof rawBaseUrl !== 'string' || !rawBaseUrl.trim()) return null;
  try {
    const base = new URL(rawBaseUrl.trim());
    if (base.protocol !== 'http:' && base.protocol !== 'https:') return null;
    if (base.username || base.password) return null;
    return new URL('/user-setting/contract-review-settings', base.origin).toString();
  } catch {
    return null;
  }
}

/** 配置通道注册（W1 拥；W4/W5/W6 不改这里，往 registerContractReviewIpc Append 各自 register*）。 */
export function registerContractConfigIpc(ctx: ContractIpcContext): void {
  ipcMain.handle(CONTRACT_IPC_CHANNELS.configState, () => ctx.configService.getState());

  ipcMain.handle(CONTRACT_IPC_CHANNELS.configRefresh, (_event, input: unknown) => {
    const forceAcl = input !== null
      && typeof input === 'object'
      && !Array.isArray(input)
      && (input as { forceAcl?: unknown }).forceAcl === true;
    return ctx.configService.refresh({ forceAcl });
  });

  ipcMain.handle(CONTRACT_IPC_CHANNELS.configUpdateNow, () => ctx.configService.configUpdateNow());

  ipcMain.handle(CONTRACT_IPC_CHANNELS.openPlatformSettings, async () => {
    const roles = ctx.platform.contractRoles?.() ?? [];
    if (!isPlatformAdminRoles(roles)) {
      return { ok: false, error: '仅管理员可打开平台设置' };
    }
    const url = resolvePlatformContractSettingsUrl(ctx.platform.contractServerBaseUrl?.() ?? null);
    if (!url) {
      return { ok: false, error: '平台地址无效或不受支持' };
    }
    try {
      const open = ctx.openExternal ?? ((target: string) => shell.openExternal(target));
      await open(url);
      return { ok: true };
    } catch {
      return { ok: false, error: '无法打开浏览器' };
    }
  });

  ctx.configService.onChange((state) => {
    const payload = sanitizeConfigEvent(state);
    if (ctx.onConfigEvent) {
      ctx.onConfigEvent(payload);
      return;
    }
    try {
      ctx.getWindow?.()?.webContents.send(CONTRACT_IPC_CHANNELS.configEvent, payload);
    } catch {
      // 窗口已关闭/未就绪时忽略广播失败；状态仍由 configState 读取。
    }
  });
}

/** 事件只推 view state（脱敏）；深拷贝避免接收方拿到内部引用。 */
function sanitizeConfigEvent(state: ContractConfigViewState): ContractConfigViewState {
  return JSON.parse(JSON.stringify(state)) as ContractConfigViewState;
}

/**
 * 合同审核 IPC 总入口。W1 只注册配置通道 + 打开平台设置；
 * W4/W5 在此 Append `registerContractPreflightIpc` / `registerContractReviewIpc` 等，
 * 不改 W1 配置通道与通道名，不注册 sparkii:contractResume / admin 代理。
 */
export function registerContractReviewIpc(ctx: ContractIpcContext): void {
  registerContractConfigIpc(ctx);
  registerContractExportIpc(ctx);
}
