import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, maskAccountEmail, platformSourceCopy } from '@sparkii/ui';
import type { PlatformStatusView } from '../../electron/preload/api-types.js';

type KnowledgeBinding = { agentId: string; defaultDatasetId: string };
type PlatformAgent = { id: string; knowledge?: { enabled?: boolean; backend?: string } };

export type PlatformSectionApi = {
  platformStatus?(): Promise<PlatformStatusView>;
  platformRefreshKnowledge?(): Promise<{ ok: boolean; error?: string }>;
  platformLogout?(input?: { clearManaged?: boolean }): Promise<{ ok: boolean }>;
  getSettings?(): Promise<unknown>;
  listAgents?(): Promise<PlatformAgent[]>;
  /** 只写 `rag.bindings`（选择），绝不写平台文档或副本。 */
  saveRagSettings?(partial: { bindings?: KnowledgeBinding[] }): Promise<unknown>;
  on?(channel: string, cb: (payload: unknown) => void): () => void;
};

/**
 * 设置 → 知识与数据 顶部的「平台下发」区（形态稿 05）。
 * 数据集与能力都是内存 read model 的派生视图：这里没有、也不许出现已下载 / 同步 / 缓存字样，
 * 因为磁盘上根本没有平台文档副本。
 *
 * 默认库只保存「选哪个数据集」：写到 `settings.rag.bindings`，不写任何文档内容。
 * 平台下发的数据集为空、或已选 id 不在当前列表里时，清掉旧选择而不是继续显示一个不存在的库。
 */
export function PlatformSection({ api, onOpenLogin }: {
  api?: PlatformSectionApi;
  onOpenLogin?(): void;
}) {
  const [status, setStatus] = useState<PlatformStatusView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [bindings, setBindings] = useState<KnowledgeBinding[]>([]);
  const [targets, setTargets] = useState<string[]>([]);
  const [selected, setSelected] = useState('');
  const [choiceBusy, setChoiceBusy] = useState(false);
  const [showEmail, setShowEmail] = useState(false);
  const choiceLoaded = useRef(false);

  const load = useCallback(async () => {
    try {
      setStatus(await api?.platformStatus?.() ?? null);
    } catch {
      setStatus(null);
    }
  }, [api]);

  const loadChoice = useCallback(async () => {
    try {
      const raw = await api?.getSettings?.() as { rag?: { bindings?: unknown } } | undefined;
      const stored = Array.isArray(raw?.rag?.bindings)
        ? raw.rag.bindings.flatMap((entry) => {
          const rec = entry as { agentId?: unknown; defaultDatasetId?: unknown };
          return typeof rec.agentId === 'string' && typeof rec.defaultDatasetId === 'string' && rec.defaultDatasetId
            ? [{ agentId: rec.agentId, defaultDatasetId: rec.defaultDatasetId }]
            : [];
        })
        : [];
      const agents = await api?.listAgents?.() ?? [];
      const knowledgeAgents = agents
        .filter((agent) => (agent.knowledge?.backend ?? 'sparkiirag') === 'sparkiirag' && agent.knowledge?.enabled !== false)
        .map((agent) => agent.id);
      // 没拿到智能体目录时退回已存 bindings，避免把用户的选择当成不存在。
      const nextTargets = knowledgeAgents.length ? knowledgeAgents : [...new Set(stored.map((item) => item.agentId))];
      setBindings(stored);
      setTargets(nextTargets);
      const values = [...new Set(nextTargets
        .map((agentId) => stored.find((item) => item.agentId === agentId)?.defaultDatasetId)
        .filter((value): value is string => Boolean(value)))];
      setSelected(values.length === 1 ? values[0] : '');
    } catch {
      setBindings([]);
      setTargets([]);
      setSelected('');
    } finally {
      choiceLoaded.current = true;
    }
  }, [api]);

  useEffect(() => {
    let cancelled = false;
    void load().then(() => { if (cancelled) setStatus(null); });
    void loadChoice();
    const off = api?.on?.('platform-status', (payload) => {
      if (!cancelled) setStatus(payload as PlatformStatusView);
    });
    return () => { cancelled = true; off?.(); };
  }, [api, load, loadChoice]);

  const choose = useCallback(async (datasetId: string) => {
    if (choiceBusy) return;
    setChoiceBusy(true);
    setError('');
    try {
      const kept = bindings.filter((item) => !targets.includes(item.agentId));
      // 只保存选择：空选择 = 删掉这些智能体的默认库绑定，不留旧值。
      const next = datasetId
        ? [...kept, ...targets.map((agentId) => ({ agentId, defaultDatasetId: datasetId }))]
        : kept;
      const result = await api?.saveRagSettings?.({ bindings: next }) as { ok?: boolean; error?: string } | undefined;
      if (result && result.ok === false) throw new Error(result.error ?? 'save failed');
      setBindings(next);
      setSelected(datasetId);
    } catch {
      setError('默认库保存失败，请重试');
    } finally {
      setChoiceBusy(false);
    }
  }, [api, bindings, choiceBusy, targets]);

  const connected = status?.state === 'live';
  const degraded = status?.state === 'degraded';
  const loggedOut = !status || status.state === 'loggedOut' || status.state === 'expired' || status.state === 'revoked';
  // 托管 ≠ 可登录（B3/P3）：票被清后仍是托管态，文案要写「登录已失效」而不是「未登录」。
  const managed = status?.managed === true;
  // 接入关闭是部署闸门，不是会话失效：不提示重新登录，只灰显云端、保留本地能力。
  const accessDisabled = status?.blocked === 'access' || status?.notice === 'access_disabled';
  const datasetIds = status?.datasets.map((dataset) => dataset.id) ?? [];
  const datasetKey = datasetIds.join("|");
  const selectionValid = Boolean(selected) && datasetIds.includes(selected);

  // 平台下发为空、或已选库不再下发：清掉幽灵绑定，保留合法绑定与非目标 agent 的记录。
  // 但 partial=true 表示知识库列表本身读取失败（平台抖动），此时列表不可信，不能清本地默认。
  useEffect(() => {
    if (!connected || !choiceLoaded.current) return;
    if (status?.knowledgePartial === true) return;
    if (!bindings.length || !targets.length) return;
    const hasStale = bindings.some((item) => targets.includes(item.agentId) && !datasetIds.includes(item.defaultDatasetId));
    if (!hasStale) return;
    const next = bindings.filter((item) => !targets.includes(item.agentId) || datasetIds.includes(item.defaultDatasetId));
    let cancelled = false;
    void (async () => {
      try {
        const result = await api?.saveRagSettings?.({ bindings: next }) as { ok?: boolean; error?: string } | undefined;
        if (result && result.ok === false) throw new Error(result.error ?? 'save failed');
        if (cancelled) return;
        setBindings(next);
        const values = [...new Set(next
          .filter((item) => targets.includes(item.agentId) && datasetIds.includes(item.defaultDatasetId))
          .map((item) => item.defaultDatasetId))];
        setSelected(values.length === 1 ? values[0] : '');
      } catch {
        if (!cancelled) setError('默认库保存失败，请重试');
      }
    })();
    return () => { cancelled = true; };
  }, [api, bindings, connected, datasetKey, status?.knowledgePartial, targets]);

  const retry = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api?.platformRefreshKnowledge?.();
      if (result && !result.ok) {
        // 只有「真的连不上」才值得多一行错误。接入关闭是部署闸门、设备注销是管理员动作、
        // 登录过期是票到期：这三种卡片正文里已经各有一句准确的话，再叠一行
        // 「无法连接平台 / 登录已失效」只会把用户引到错的下一步（真机 2026-12-11 复现）。
        setError(result.error === 'PLATFORM_UNREACHABLE' || result.error === 'CONNECTOR_IO'
          ? '无法连接平台'
          : '');
      }
      await load();
      await loadChoice();
    } catch {
      setError('无法连接平台');
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      // 与账号抽屉同一个语义：用户主动退出 = 连托管标记一起清，下次启动回到未登录，不再给手填。
      const result = await api?.platformLogout?.({ clearManaged: true });
      if (result && result.ok === false) throw new Error('logout failed');
      await load();
      await loadChoice();
    } catch {
      setError('退出登录失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section className="platform-setting-card" data-testid="platform-kb-section">
        <div className="platform-setting-head">
          <h3>平台数据集</h3>
          <span className="platform-setting-pill platform-setting-pill--platform">
            {platformSourceCopy({ managed: status?.managed === true, state: status?.state ?? 'loggedOut' })}
          </span>
        </div>
        {connected ? (
          <>
            <div className="platform-setting-meta">
              {status?.displayName ? <span>{status.displayName}</span> : null}
              {status?.email ? (
                <span>
                  {status.displayName ? '· ' : ''}
                  <span data-testid="platform-account-email" title={status.email}>
                    {showEmail ? status.email : maskAccountEmail(status.email)}
                  </span>
                  <button
                    type="button"
                    className="platform-setting-email-toggle"
                    data-testid="platform-account-email-toggle"
                    aria-label={showEmail ? '隐藏完整邮箱' : '显示完整邮箱'}
                    aria-pressed={showEmail}
                    onClick={() => setShowEmail((value) => !value)}
                  >
                    {showEmail ? '隐藏' : '显示完整'}
                  </button>
                </span>
              ) : !status?.displayName ? <span>已登录</span> : null}
              {status?.expiresAt ? <span>· 登录有效期至 {formatDate(status.expiresAt)}</span> : null}
            </div>
            <div className="platform-setting-meta" data-testid="platform-account-facts">
              <span data-testid="platform-address">平台地址：{status?.baseUrl || '未配置'}</span>
              {status?.deviceName ? <span>· 设备：{status.deviceName}</span> : null}
            </div>
            {status?.datasets.length ? (
              <ul className="platform-setting-datasets" role="radiogroup" aria-label="默认数据集">
                {status.datasets.map((dataset) => (
                  <li key={dataset.id}>
                    <label
                      className={`platform-setting-dataset-row${selectionValid && selected === dataset.id ? ' is-selected' : ''}`}
                      data-testid={`platform-dataset-${dataset.id}`}
                    >
                      <input
                        type="radio"
                        name="platform-default-dataset"
                        checked={selectionValid && selected === dataset.id}
                        disabled={choiceBusy || targets.length === 0}
                        onChange={() => void choose(dataset.id)}
                      />
                      <span className="platform-setting-dataset-name">{dataset.name}</span>
                      <span className="platform-setting-dataset-count">{dataset.docCount} 份文档</span>
                    </label>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="platform-setting-note">平台没有可用的数据集。</p>
            )}
            <p className="platform-setting-note">
              数据集与权限随登录实时取；默认库只保存「选哪个数据集」这一件事，不保存任何文档。
            </p>
            <div className="platform-setting-actions">
              <Button variant="secondary" size="sm" onClick={() => void retry()} disabled={busy}>刷新</Button>
              <Button variant="ghost" size="sm" onClick={() => void logout()} disabled={busy}>退出登录</Button>
            </div>
          </>
        ) : degraded ? (
          accessDisabled ? (
            <>
              <p className="platform-setting-note platform-setting-note--risk" role="status">该部署未开放客户端接入</p>
              <p className="platform-setting-note">云端内容与招标雷达暂不可用；本地 Agent 与本地项目照常。</p>
              <div className="platform-setting-actions">
                <Button variant="secondary" size="sm" onClick={() => void retry()} disabled={busy}>重试</Button>
              </div>
            </>
          ) : (
            <>
              <p className="platform-setting-note platform-setting-note--risk" role="status">无法连接平台</p>
              <div className="platform-setting-actions">
                <Button variant="secondary" size="sm" onClick={() => void retry()} disabled={busy}>重试</Button>
                <Button variant="ghost" size="sm" onClick={onOpenLogin} disabled={!onOpenLogin}>重新登录</Button>
              </div>
            </>
          )
        ) : (
          accessDisabled ? (
            <p className="platform-setting-note platform-setting-note--risk" role="status">
              该部署未开放客户端接入。云端内容与招标雷达暂不可用；本地 Agent 与本地项目照常。
            </p>
          ) : (
            <>
              <p className="platform-setting-note">
                {status?.state === 'revoked' ? '该设备已被注销，请重新登录。'
                  : status?.state === 'expired' || (managed && status?.state === 'loggedOut') ? '登录已失效，请重新登录。'
                    : '未登录。登录后自动下发知识库数据集与招标雷达能力。'}
              </p>
              <div className="platform-setting-actions">
                <Button variant="primary" size="sm" onClick={onOpenLogin} disabled={!onOpenLogin}>登录</Button>
              </div>
            </>
          )
        )}
        {status?.managedSaveFailed && (
          <p className="platform-setting-error" role="alert" data-testid="platform-managed-save-failed">
            登录状态无法保存，重启后可能需要重新登录。
          </p>
        )}
        {error && <p className="platform-setting-error" role="alert">{error}</p>}
      </section>

      <section className="platform-setting-card" data-testid="platform-radar-section">
        <div className="platform-setting-head">
          <h3>招标雷达</h3>
          <span className="platform-setting-pill platform-setting-pill--platform">
            {platformSourceCopy({ managed: status?.managed === true, state: status?.state ?? 'loggedOut' })}
          </span>
        </div>
        <div className="platform-setting-row">
          <div>
            <p className="platform-setting-row-title">雷达服务</p>
            <p className="platform-setting-note">随平台下发 · 同源反代，界面无地址</p>
          </div>
          <span className={`platform-setting-pill ${connected && status?.features.tenderRadar ? 'platform-setting-pill--ok' : ''}`}>
            {accessDisabled ? '未开放接入' : loggedOut ? '未登录' : connected && !status?.features.tenderRadar ? '平台未提供' : connected ? '已连接' : '待重试'}
          </span>
        </div>
        <div className="platform-setting-row">
          <div>
            <p className="platform-setting-row-title">商机与原文</p>
            <p className="platform-setting-note">团队附件按版本缓存在本机</p>
          </div>
          <span className="platform-setting-pill">实时</span>
        </div>
        <p className="platform-setting-note">商机列表与公告原文在打开时从平台实时取用；团队附件为加速预览会按内容版本缓存在本机（按账号隔离，可在失效或退出时清除）；我的批注与手动商机只保存在本机。</p>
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
