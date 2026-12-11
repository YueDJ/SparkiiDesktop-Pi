import { useCallback, useEffect, useState } from 'react';
import { Button } from '@sparkii/ui';
import type { PlatformStatusView } from '../../electron/preload/api-types.js';

export type PlatformSectionApi = {
  platformStatus?(): Promise<PlatformStatusView>;
  platformRefreshKnowledge?(): Promise<{ ok: boolean; error?: string }>;
  platformLogout?(): Promise<{ ok: boolean }>;
  on?(channel: string, cb: (payload: unknown) => void): () => void;
};

/**
 * 设置 → 知识库 顶部的「平台下发」区（形态稿 05）。
 * 数据集与能力都是内存 read model 的派生视图：这里没有、也不许出现已下载 / 同步 / 缓存字样，
 * 因为磁盘上根本没有平台文档副本。
 */
export function PlatformSection({ api, onOpenLogin }: {
  api?: PlatformSectionApi;
  onOpenLogin?(): void;
}) {
  const [status, setStatus] = useState<PlatformStatusView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setStatus(await api?.platformStatus?.() ?? null);
    } catch {
      setStatus(null);
    }
  }, [api]);

  useEffect(() => {
    let cancelled = false;
    void load().then(() => { if (cancelled) setStatus(null); });
    const off = api?.on?.('platform-status', (payload) => {
      if (!cancelled) setStatus(payload as PlatformStatusView);
    });
    return () => { cancelled = true; off?.(); };
  }, [api, load]);

  const retry = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api?.platformRefreshKnowledge?.();
      if (result && !result.ok) {
        setError(result.error === 'PLATFORM_SESSION_EXPIRED' ? '登录已失效，请重新登录'
          : result.error === 'SESSION_REVOKED' ? '该设备已被撤销，请重新登录'
            : '无法连接平台');
      }
      await load();
    } catch {
      setError('无法连接平台');
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    setBusy(true);
    try { await api?.platformLogout?.(); await load(); } finally { setBusy(false); }
  };

  const connected = status?.state === 'live';
  const degraded = status?.state === 'degraded';
  const loggedOut = !status || status.state === 'loggedOut' || status.state === 'expired' || status.state === 'revoked';

  return (
    <>
      <section className="platform-setting-card" data-testid="platform-kb-section">
        <div className="platform-setting-head">
          <h3>平台数据集</h3>
          <span className="platform-setting-pill platform-setting-pill--platform">由平台下发</span>
        </div>
        {connected ? (
          <>
            <div className="platform-setting-meta">
              <span>{status?.displayName || status?.email || '已登录'}</span>
              {status?.email && status.displayName ? <span>· {status.email}</span> : null}
              {status?.expiresAt ? <span>· 登录有效期至 {formatDate(status.expiresAt)}</span> : null}
            </div>
            {status?.datasets.length ? (
              <ul className="platform-setting-datasets">
                {status.datasets.map((dataset) => (
                  <li key={dataset.id}>
                    <span className="platform-setting-dataset-name">{dataset.name}</span>
                    <span className="platform-setting-dataset-count">{dataset.docCount} 份文档</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="platform-setting-note">平台没有可用的数据集。</p>
            )}
            <p className="platform-setting-note">数据集与权限随登录实时取；本机只保存「默认选哪个数据集」这一个选择。</p>
            <div className="platform-setting-actions">
              <Button variant="secondary" size="sm" onClick={() => void retry()} disabled={busy}>刷新</Button>
              <Button variant="ghost" size="sm" onClick={() => void logout()} disabled={busy}>登出</Button>
            </div>
          </>
        ) : degraded ? (
          <>
            <p className="platform-setting-note platform-setting-note--risk" role="status">无法连接平台</p>
            <div className="platform-setting-actions">
              <Button variant="secondary" size="sm" onClick={() => void retry()} disabled={busy}>重试</Button>
              <Button variant="ghost" size="sm" onClick={onOpenLogin} disabled={!onOpenLogin}>重新登录</Button>
            </div>
          </>
        ) : (
          <>
            <p className="platform-setting-note">
              {status?.state === 'revoked' ? '该设备已被撤销，请重新登录。'
                : status?.state === 'expired' ? '登录已失效，请重新登录。'
                  : '未登录。登录后自动下发知识库数据集与招标雷达能力。'}
            </p>
            <div className="platform-setting-actions">
              <Button variant="primary" size="sm" onClick={onOpenLogin} disabled={!onOpenLogin}>登录</Button>
            </div>
          </>
        )}
        {error && <p className="platform-setting-error" role="alert">{error}</p>}
      </section>

      <section className="platform-setting-card" data-testid="platform-radar-section">
        <div className="platform-setting-head">
          <h3>招标雷达</h3>
          <span className="platform-setting-pill platform-setting-pill--platform">由平台下发</span>
        </div>
        <div className="platform-setting-row">
          <div>
            <p className="platform-setting-row-title">雷达服务</p>
            <p className="platform-setting-note">随平台下发 · 同源反代，界面无地址</p>
          </div>
          <span className={`platform-setting-pill ${connected && status?.features.tenderRadar ? 'platform-setting-pill--ok' : ''}`}>
            {loggedOut ? '未登录' : connected && !status?.features.tenderRadar ? '平台未提供' : connected ? '已连接' : '待重试'}
          </span>
        </div>
        <div className="platform-setting-row">
          <div>
            <p className="platform-setting-row-title">商机与原文</p>
            <p className="platform-setting-note">实时取，不下载到本机</p>
          </div>
          <span className="platform-setting-pill">实时</span>
        </div>
        <p className="platform-setting-note">商机列表与公告原文都在打开时实时取用，本机只留「默认选哪个数据集」这一个选择。</p>
      </section>

      <section className="platform-setting-card" data-testid="platform-local-kb-section">
        <div className="platform-setting-head">
          <h3>本机知识库</h3>
          <span className="platform-setting-pill">本机</span>
        </div>
        <p className="platform-setting-note">
          只收你自己放进去的文件，与平台数据集无关；平台数据不下发到本地，也不建本地索引。
        </p>
      </section>
    </>
  );
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
