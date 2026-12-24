import { useCallback, useEffect, useState } from 'react';
import { Button, EmptyState, SettingsSection } from '@sparkii/ui';
import type { SettingsApi } from './SettingsView.js';
import type { TrustedDirView } from '../../electron/preload/api-types.js';

export function SettingsPermissionsPane({ api }: { api?: SettingsApi }) {
  const [entries, setEntries] = useState<TrustedDirView[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    if (!api?.listTrustedDirs) { setEntries([]); setLoading(false); return; }
    try {
      setEntries(await api.listTrustedDirs());
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { void refresh(); }, [refresh]);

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

  return (
    <SettingsSection title="权限与审批" description="已信任的目录在此目录内读写不再逐次确认；高危目录永远不能加入信任目录。">
      <div className="settings-permissions-actions">
        <Button onClick={() => { void add(); }}>添加信任目录</Button>
      </div>
      {error && <p role="alert" className="ui-error">{error}</p>}
      {loading ? null : entries.length === 0 ? (
        <EmptyState title="还没有信任目录" description="外部目录审批时可选「信任此目录」，或在此手动添加。" />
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
  );
}
