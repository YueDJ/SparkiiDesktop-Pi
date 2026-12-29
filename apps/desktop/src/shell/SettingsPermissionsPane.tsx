import { useCallback, useEffect, useState } from 'react';
import { Button, EmptyState, SettingsSection } from '@sparkii/ui';
import type { SettingsApi } from './SettingsView.js';
import type { SessionApprovalView, TrustedDirView } from '../../electron/preload/api-types.js';
import { useOptionalApprovalInbox } from '../trust/ApprovalInbox.js';
import { present } from '../trust/present.js';

export function SettingsPermissionsPane({ api }: { api?: SettingsApi }) {
  const inbox = useOptionalApprovalInbox();
  const pendingRoutine = inbox
    ? [...inbox.proposals.values()].filter((proposal) => proposal.status === 'pending' && !present(proposal).individualOnly)
    : [];
  const [entries, setEntries] = useState<TrustedDirView[]>([]);
  const [grants, setGrants] = useState<SessionApprovalView[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const [dirsResult, grantsResult] = await Promise.allSettled([
        api?.listTrustedDirs ? api.listTrustedDirs() : Promise.resolve([]),
        typeof api?.listSessionApprovals === 'function' ? api.listSessionApprovals() : Promise.resolve([]),
      ]);
      const dirs = dirsResult.status === 'fulfilled' ? dirsResult.value : [];
      const sessionGrants = grantsResult.status === 'fulfilled' ? grantsResult.value : [];
      setEntries(Array.isArray(dirs) ? dirs : []);
      setGrants(Array.isArray(sessionGrants) ? sessionGrants : []);
      if (dirsResult.status === 'rejected') setError(dirsResult.reason instanceof Error ? dirsResult.reason.message : String(dirsResult.reason));
      else if (grantsResult.status === 'rejected') setError(grantsResult.reason instanceof Error ? grantsResult.reason.message : String(grantsResult.reason));
      else setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    const offApi = api?.on?.('approval', () => { void refresh(); });
    const offInbox = inbox?.onDecided(() => { void refresh(); });
    return () => { offApi?.(); offInbox?.(); };
  }, [api, inbox, refresh]);

  const add = async () => {
    if (!api?.chooseWorkspace || !api.addTrustedDir) {
      setError('当前环境不支持添加信任目录');
      return;
    }
    try {
      const chosen = await api.chooseWorkspace();
      if (!chosen.path) return;
      const result = await api.addTrustedDir(chosen.path);
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setError('');
      setEntries((prev) => [...prev, result.entry]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const remove = async (path: string) => {
    if (!api?.removeTrustedDir) return;
    const result = await api.removeTrustedDir(path);
    if (!result.ok) {
      setError('撤销失败');
      return;
    }
    setEntries((prev) => prev.filter((entry) => entry.path !== path));
    setError('');
  };

  const revokeGrant = async (grant: SessionApprovalView) => {
    if (typeof api?.revokeSessionApproval === 'function') {
      const result = await api.revokeSessionApproval({
        sessionId: grant.sessionId,
        kind: grant.kind,
        ...(grant.toolName !== undefined ? { toolName: grant.toolName } : {}),
        ...(grant.resourceKey !== undefined ? { resourceKey: grant.resourceKey } : {}),
      });
      if (!result?.ok) { setError('撤销会话级授权失败'); return; }
    } else if (typeof api?.revokeAllSessionApprovals === 'function') {
      const result = await api.revokeAllSessionApprovals(grant.sessionId);
      if (!result?.ok) { setError('撤销会话级授权失败'); return; }
    } else {
      setError('当前环境不支持撤销会话级授权');
      return;
    }
    setGrants((prev) => prev.filter((item) => !(item.sessionId === grant.sessionId
      && item.kind === grant.kind
      && item.toolName === grant.toolName
      && item.resourceKey === grant.resourceKey)));
    setError('');
  };

  const grantLabel = (grant: SessionApprovalView) => grant.kind === 'shell'
    ? '本会话允许普通 Shell'
    : `本会话允许此工具${grant.toolName ? ` · ${grant.toolName}` : ''}`;

  return (
    <>
      <SettingsSection title="权限与审批" description="已信任的目录在此目录内读写不再逐次确认；高危目录永远不能加入信任目录。">
        <div className="settings-permissions-actions">
          <Button onClick={() => { void add(); }}>添加信任目录</Button>
        </div>
        {error && <p role="alert" className="ui-error">{error}</p>}
        {loading ? null : entries.length === 0 ? (
          <EmptyState title="还没有信任目录" description="外部目录审批时可选「信任此目录」，或在此手动添加。撤销后同一写入会立即重新询问。" />
        ) : (
          <ul className="settings-permissions-list">
            {entries.map((entry) => (
              <li key={entry.path} className="settings-permissions-row" data-testid="trusted-dir-row">
                <span className="settings-permissions-path">{entry.path}</span>
                <Button size="sm" onClick={() => { void remove(entry.path); }}>撤销</Button>
              </li>
            ))}
          </ul>
        )}
      </SettingsSection>

      {pendingRoutine.length > 0 && (
        <SettingsSection title="当前待审批（普通）" description="以下普通审批会进入顶部审批中心/抽屉；每条都标明规则原因与如何以后不再弹。">
          <ul className="settings-permissions-list">
            {pendingRoutine.map((proposal) => {
              const vm = present(proposal);
              return (
                <li key={proposal.id} className="settings-permissions-row" data-testid="settings-pending-approval-row">
                  <span className="settings-permissions-path">
                    <b>{vm.title}</b>
                    {vm.ruleId && <code className="ui-approval-rule"> · {vm.ruleId}</code>}
                    {vm.reason && <span className="ui-muted"> · {vm.reason}</span>}
                    {vm.noiseHint && <span className="ui-muted"> · {vm.noiseHint}</span>}
                  </span>
                </li>
              );
            })}
          </ul>
        </SettingsSection>
      )}

      <SettingsSection title="会话级授权" description="来自审批卡片的「本会话允许普通 Shell / 本会话允许此工具」仅保存在主进程内存，重启应用、删除会话或在此撤销后失效；同会话后续轮次继续有效。">
        {loading ? null : grants.length === 0 ? (
          <EmptyState title="当前没有会话级授权" description="审批普通 Shell 或工具时可选「本会话允许…」减少重复弹窗；在此可立即撤销，撤销后下一次会重新询问。" />
        ) : (
          <ul className="settings-permissions-list">
            {grants.map((grant) => (
              <li
                key={`${grant.sessionId}:${grant.kind}:${grant.toolName ?? ''}:${grant.resourceKey ?? ''}`}
                className="settings-permissions-row"
                data-testid="session-approval-row"
              >
                <span className="settings-permissions-path">
                  {grantLabel(grant)}
                  <span className="ui-muted"> · 会话 {grant.sessionTitle || grant.sessionId.slice(0, 8)}</span>
                </span>
                <Button size="sm" onClick={() => { void revokeGrant(grant); }}>撤销</Button>
              </li>
            ))}
          </ul>
        )}
        <p className="ui-muted settings-permissions-note" data-testid="approval-hard-boundary-note">
          高危操作与 requireApproval 命中项永远逐次确认，不可关闭、不可会话记忆、不可批量绕过。
        </p>
      </SettingsSection>
    </>
  );
}
