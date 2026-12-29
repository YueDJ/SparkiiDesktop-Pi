import { useRef, useState } from 'react';
import type { ContractConfigViewState } from '../../../../shared/contract-review/types-config.js';
import { businessLineLabel, ourRoleLabel } from '../../../../shared/contract-review/domain.js';
import {
  configSourceLabel,
  formatBusinessLines,
  formatDateTime,
  hasCachedEnterprise,
  knowledgeNotice,
  lawLibraryFacts,
  safeHumanMessage,
  syncChipText,
  templateDisplayFromSummary,
  type ConfigNotice,
} from '../state/contract-view-state.js';
import type { ContractReviewWindowApi } from '../state/types.js';

export interface ReadonlySettingsProps {
  api: ContractReviewWindowApi;
  configState: ContractConfigViewState;
  notice: ConfigNotice | null;
  noticeBusy: boolean;
  refreshBusy: boolean;
  updateBusy: boolean;
  isAdmin: boolean;
  onBack: () => void;
  onRetryConfig: () => void;
  onRefresh: () => void;
  onUpdateNow: () => void;
  onCloseNotice: () => void;
}

function scaleLabel(scale: string | undefined): string {
  if (scale === 'lenient') return '宽松';
  if (scale === 'strict') return '严格';
  if (scale === 'balanced') return '平衡（约 60% 偏我方）';
  return '—';
}

export function ReadonlySettings(props: ReadonlySettingsProps) {
  const {
    api, configState, notice, noticeBusy, refreshBusy, updateBusy, isAdmin,
    onBack, onRetryConfig, onRefresh, onUpdateNow, onCloseNotice,
  } = props;
  const [openBusy, setOpenBusy] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const openRef = useRef(false);
  const cached = hasCachedEnterprise(configState);
  const summary = configState.configSummary;
  const sourceLabel = configSourceLabel(configState);
  const knowledge = configState.knowledge;
  const knowledgeText = knowledgeNotice(configState);
  const lawFacts = lawLibraryFacts(configState.lawLibrary);
  const template = summary?.template ?? null;
  const templateDisplay = templateDisplayFromSummary(
    template as any,
    {
      preflightReason: (configState as any).templateCheck?.reason
        ?? ((configState as any).template?.comparisonEnabled === false ? 'comparison_disabled' : undefined)
        ?? (template?.comparisonEnabled === false ? 'comparison_disabled' : undefined),
    },
  );
  const knowledgeDatasets = Array.isArray(knowledge?.datasets) ? knowledge.datasets : [];
  const knowledgeDocCount = knowledgeDatasets.reduce((sum, d) => sum + (typeof d.docCount === 'number' ? d.docCount : 0), 0);
  const lawMismatch = configState.lawLibrary?.versionAligned === false;
  const lawUnavailable = lawFacts.unavailable;
  const missing = knowledge?.missingDatasetCount ?? 0;
  const datasetIds = knowledge?.datasetIds ?? [];
  const emptyBinding = cached && datasetIds.length === 0 && missing === 0;
  const allMissing = cached && datasetIds.length === 0 && missing > 0;

  const openPlatformSettings = async () => {
    if (openRef.current) return;
    openRef.current = true;
    setOpenBusy(true);
    setOpenError(null);
    try {
      if (typeof api.openPlatformContractSettings !== 'function') {
        setOpenError('当前版本暂不支持打开平台设置');
        return;
      }
      const res = await api.openPlatformContractSettings();
      if (!res || res.ok !== true) {
        setOpenError(safeHumanMessage(res?.error, '无法打开平台设置，请稍后在平台管理台手动打开'));
      }
    } catch {
      setOpenError('无法打开平台设置，请稍后在平台管理台手动打开');
    } finally {
      openRef.current = false;
      setOpenBusy(false);
    }
  };

  return (
    <div className="cr-page" data-testid="contract-settings" data-view="settings">
      <header className="cr-page-head">
        <div className="cr-page-head-main">
          <h1>
            <button type="button" className="cr-back-btn" aria-label="返回工作台" onClick={onBack}>←</button>
            审核设置 <span className="cr-chip">只读</span>
          </h1>
          <p>这里只读展示平台下发的企业配置；修改请由管理员在 SparkiiRAG 平台管理台完成。</p>
        </div>
        <div className="cr-head-right">
          <span className={`cr-sync-chip ${!cached || configState.phase === 'stale' || configState.lastError ? 'cr-sync-chip--warn' : ''}`} data-testid="settings-sync-chip">
            <span className="cr-dot" />
            {syncChipText(configState)}
          </span>
          <button type="button" className="cr-btn cr-btn--sm" data-testid="settings-refresh" disabled={refreshBusy} onClick={onRefresh}>
            {refreshBusy ? '刷新中…' : '刷新'}
          </button>
          {configState.newVersion ? (
            <button
              type="button"
              className="cr-btn cr-btn--sm cr-btn--accent"
              data-testid="settings-update-now"
              disabled={updateBusy}
              onClick={onUpdateNow}
            >
              新版本 v{configState.newVersion.configVersion} · 立即更新
            </button>
          ) : null}
        </div>
      </header>

      {notice ? (
        <div
          className={`cr-banner ${notice.tone === 'error' ? 'cr-banner--err' : 'cr-banner--warn'}`}
          role={notice.tone === 'error' ? 'alert' : 'status'}
          data-testid={notice.testId}
        >
          <div className="cr-banner-body">
            <b>{notice.title}</b>
            <span>{notice.detail}</span>
          </div>
          <div className="cr-banner-actions">
            {notice.showRetry ? (
              <button type="button" className="cr-btn cr-btn--sm" disabled={noticeBusy} onClick={onRetryConfig}>重试</button>
            ) : null}
            <button type="button" className="cr-icon-btn" aria-label="关闭错误提示" data-testid="close-config-notice" onClick={onCloseNotice}>×</button>
          </div>
        </div>
      ) : null}

      <div className="cr-setgrid">
        <div className="cr-stack">
          <section className="cr-card cr-set-card" data-testid="settings-config-card">
            <header className="cr-card-head">
              <h3>{cached ? `企业配置 v${configState.active?.configVersion}` : sourceLabel}</h3>
              <span className={`cr-chip ${cached && !configState.lastError ? 'cr-chip--ok' : 'cr-chip--warn'}`}>
                {cached
                  ? configState.phase === 'stale' || configState.lastError
                    ? `使用缓存 v${configState.active?.configVersion}（同步失败）`
                    : '已发布 · 本机已同步'
                  : '通用内置清单 · 只读'}
              </span>
            </header>
            {!cached ? (
              <div className="cr-set-sec" data-testid="settings-builtin-note">
                <div className="cr-hint-box">
                  当前使用<b>通用内置清单</b>：未登录、离线或平台未发布配置时，企业清单、模板、公司主体与知识库不可用；审核结果会明确标注「通用内置清单」，不冒充企业配置。
                </div>
              </div>
            ) : (
              <>
                <div className="cr-set-sec">
                  <div className="cr-set-meta">
                    <div className="cr-kv"><span>发布人</span><b>{configState.active?.publishedBy?.displayName || '未记录'}</b></div>
                    <div className="cr-kv"><span>发布时间</span><b>{formatDateTime(configState.active?.publishedAt)}</b></div>
                    <div className="cr-kv"><span>来源</span><b>SparkiiRAG 平台 · 合同审核设置</b></div>
                    <div className="cr-kv"><span>本机同步</span><b>{formatDateTime(configState.active?.fetchedAt)}{configState.active?.etagMatched ? ' · ETag 匹配' : ' · ETag 未匹配'}</b></div>
                    {configState.lastCheckedAt ? (
                      <div className="cr-kv"><span>上次检查</span><b>{formatDateTime(configState.lastCheckedAt)}</b></div>
                    ) : null}
                  </div>
                  <div className="cr-hint-box cr-set-hint">
                    配置由平台统一维护，桌面端只读。管理员发布新版本后，新审核自动使用新版本；桌面显示「立即更新」可提前拉取，不弹模态；进行中的审核固定原版本。
                  </div>
                </div>
                <div className="cr-set-sec" data-testid="settings-company">
                  <div className="cr-sec-title"><span>公司主体与默认口径</span></div>
                  {summary?.company?.legalName ? (
                    <div className="cr-kv"><span>营业执照全称</span><b>{summary.company.legalName}</b></div>
                  ) : null}
                  <div className="cr-kv"><span>默认我方角色</span><b>{ourRoleLabel(summary?.role?.defaultOurRole ?? 'party_b')}</b></div>
                  <div className="cr-kv"><span>谈判尺度</span><b>{scaleLabel(summary?.role?.negotiationScale)}</b></div>
                  <div className="cr-kv"><span>业务线</span><b>{(summary?.businessLines ?? []).length ? summary.businessLines.map((line) => businessLineLabel(line)).join(' / ') : formatBusinessLines([])}</b></div>
                </div>
              </>
            )}
          </section>

          <section className="cr-card cr-set-card" data-testid="settings-knowledge">
            <header className="cr-card-head">
              <h3>绑定知识库</h3>
              <span className="cr-meta">
                {!cached ? '通用内置清单不含企业知识库' : knowledgeDatasets.length ? `${knowledgeDatasets.length} 个 · ${knowledgeDocCount} 文档` : '未绑定'}
              </span>
            </header>
            <div className="cr-set-sec">
              {!cached ? (
                <div className="cr-hint">未登录 / 未配置 / 离线时使用通用内置清单，不引用企业知识库。</div>
              ) : (
                <>
                  {knowledgeDatasets.length > 0 ? (
                    <div className="cr-kblist">
                      {knowledgeDatasets.map((ds) => (
                        <div className="cr-kbrow" key={ds.id}>
                          <span className="cr-kb-glyph" aria-hidden="true">▤</span>
                          <span className="cr-kb-name">{ds.name}</span>
                          <span className="cr-kb-count">{ds.docCount} 文档</span>
                          <span className="cr-kb-status cr-kb-status--ok">可用</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {missing > 0 ? (
                    <div className="cr-kbrow cr-kbrow--warn" data-testid="knowledge-missing-notice">
                      <span className="cr-kb-glyph" aria-hidden="true">🔒</span>
                      <span className="cr-kb-name">{allMissing ? '绑定库均无权访问' : `部分知识库你无权访问（${missing} 个）`}</span>
                      <span className="cr-kb-count">审核时不会引用这些库；如需访问请联系管理员。</span>
                    </div>
                  ) : null}
                  {emptyBinding ? (
                    <div className="cr-hint" data-testid="knowledge-empty-notice">企业未绑定知识库</div>
                  ) : null}
                  {knowledgeText && !emptyBinding && missing === 0 ? (
                    <div className="cr-hint cr-warn-text">{knowledgeText}</div>
                  ) : null}
                  {datasetIds.length > 0 && knowledgeDatasets.length === 0 && missing === 0 ? (
                    <div className="cr-hint">知识库名称暂不可用（已绑定 {datasetIds.length} 个库）</div>
                  ) : null}
                </>
              )}
            </div>
          </section>

          <section className="cr-card cr-set-card" data-testid="settings-rules-template">
            <header className="cr-card-head">
              <h3>审查清单与模板</h3>
            </header>
            <div className="cr-set-sec">
              <div className="cr-kv"><span>审查清单</span><b>{summary?.checklistLabel || '通用内置清单'}</b></div>
              <div className="cr-template-settings" data-testid="settings-template" data-template-access={templateDisplay.access}>
                <div className="cr-template-settings-head">
                  <span className="cr-kv-label">合同模板</span>
                  <span className={`cr-chip ${templateDisplay.access === 'ok' && !templateDisplay.comparisonDisabled
                    ? 'cr-chip--ok'
                    : templateDisplay.access === 'forbidden' || templateDisplay.access === 'missing'
                      ? 'cr-chip--warn'
                      : ''}`}>
                    {templateDisplay.access === 'ok' && !templateDisplay.comparisonDisabled
                      ? '可用'
                      : templateDisplay.comparisonDisabled
                        ? '模板检查未启用'
                        : templateDisplay.access === 'none'
                          ? '未配置'
                          : '模板不可用'}
                  </span>
                </div>
                {templateDisplay.access === 'ok' && templateDisplay.showNameVersion ? (
                  <div className="cr-template-settings-line" data-testid="settings-template-name">
                    {templateDisplay.name ?? '企业模板'}{templateDisplay.version ? ` · ${templateDisplay.version}` : ''}
                  </div>
                ) : null}
                <div className="cr-template-settings-line" data-testid="settings-template-status">
                  {templateDisplay.statusText}
                </div>
                {templateDisplay.access === 'ok' ? (
                  <div className="cr-hint">锁定条款 {templateDisplay.lockedCount} 条 · 可填字段 {templateDisplay.fillableCount} 项</div>
                ) : templateDisplay.access === 'forbidden' || templateDisplay.access === 'missing' ? (
                  <div className="cr-hint" data-testid="settings-template-counts">
                    锁定条款 {templateDisplay.lockedCount} 条 · 可填字段 {templateDisplay.fillableCount} 项（仅计数）
                  </div>
                ) : null}
              </div>
            </div>
          </section>

          <section className="cr-card cr-set-card" data-testid="settings-law">
            <header className="cr-card-head">
              <h3>法规库</h3>
              <span className={`cr-chip ${lawUnavailable || lawMismatch ? 'cr-chip--warn' : 'cr-chip--ok'}`}>
                {lawUnavailable ? '无法条可用' : lawMismatch ? '版本不一致' : '快照有效'}
              </span>
            </header>
            <div className="cr-set-sec">
              <div className="cr-kv"><span>快照版本</span><b>{lawUnavailable ? '无有效快照' : `v${lawFacts.version}`}</b></div>
              <div className="cr-kv"><span>平台指针版本</span><b>{configState.lawLibrary?.configuredVersion ? `v${configState.lawLibrary.configuredVersion}` : '—'}</b></div>
              <div className="cr-kv"><span>快照来源</span><b>{lawFacts.sourceLabel}</b></div>
              <div className="cr-kv"><span>校验和摘要</span><b data-testid="law-checksum">{lawFacts.checksumShort}</b></div>
              {lawUnavailable ? (
                <div className="cr-inline-note cr-warn-text" data-testid="law-unavailable">
                  无法条可用：法规库快照不可用，审核将显示「未在法规库找到对应依据」。
                </div>
              ) : null}
              {lawMismatch ? (
                <div className="cr-inline-note cr-warn-text" data-testid="law-mismatch">
                  快照版本 ≠ 平台版本（仍使用本地有效快照，引用按快照版本标注，不冒充配置版本）
                </div>
              ) : null}
              {lawFacts.updateAvailable ? (
                <div className="cr-inline-note cr-warn-text" data-testid="law-update-hint">
                  法规库有新版本快照可更新（不阻断审核，不自动改写进行中审核）
                </div>
              ) : null}
            </div>
          </section>
        </div>

        <div className="cr-stack">
          {isAdmin ? (
            <section className="cr-card cr-admin-card" data-testid="admin-settings-card">
              <header className="cr-card-head">
                <h3>管理员操作</h3>
                <span className="cr-adm-only">仅管理员可见</span>
              </header>
              <div className="cr-card-pad cr-stack">
                <button
                  type="button"
                  className="cr-btn cr-btn--primary cr-btn--full"
                  data-testid="open-platform-settings"
                  disabled={openBusy}
                  onClick={() => { void openPlatformSettings(); }}
                >
                  {openBusy ? '正在打开…' : '在浏览器打开平台设置'}
                </button>
                <div className="cr-hint">
                  打开 SparkiiRAG 平台 → 设置 → 平台 → 合同审核设置；可编辑清单、模板、公司资料与知识库绑定并发布新版本。
                </div>
                {openError ? (
                  <div className="cr-error-box" role="alert" data-testid="platform-settings-error">
                    <div className="cr-error-body"><b>{openError}</b></div>
                    <button type="button" className="cr-icon-btn" aria-label="关闭错误提示" onClick={() => setOpenError(null)}>×</button>
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}

          <section className="cr-card" data-testid="settings-cache-card">
            <header className="cr-card-head"><h3>本机配置缓存</h3></header>
            <div className="cr-card-pad cr-kv-list">
              <div className="cr-kv"><span>缓存版本</span><b>{cached ? `企业配置 v${configState.active?.configVersion}` : '通用内置清单'}</b></div>
              <div className="cr-kv"><span>可用更新</span><b>{configState.newVersion ? `v${configState.newVersion.configVersion}` : '无'}</b></div>
              <div className="cr-kv"><span>ETag</span><b>{cached ? (configState.active?.etagMatched ? `已匹配（v${configState.active?.configVersion} 缓存）` : '未匹配') : '—'}</b></div>
              <div className="cr-kv"><span>缓存时间</span><b>{formatDateTime(configState.active?.fetchedAt ?? configState.lastCheckedAt)}</b></div>
            </div>
            <div className="cr-card-pad">
              <button type="button" className="cr-btn cr-btn--sm cr-btn--full" disabled={refreshBusy} onClick={onRefresh}>
                {refreshBusy ? '检查中…' : '检查更新'}
              </button>
            </div>
          </section>

          {!cached ? (
            <section className="cr-card" data-testid="settings-offline-note">
              <header className="cr-card-head"><h3>未登录 / 离线时</h3></header>
              <div className="cr-card-pad">
                <div className="cr-hint-box">
                  未登录、离线且本机没有可用配置缓存时，自动回退<b>通用内置清单</b>；企业清单、模板与知识库不可用，审核结果会明确标注。
                </div>
              </div>
            </section>
          ) : null}
        </div>
      </div>
      <footer className="cr-statusbar" data-testid="contract-status-bar">
        <span>合同审核 · 审核设置（只读）</span>
        <span className="cr-statusbar-right">
          {cached ? sourceLabel : '通用内置清单'}
          {configState.newVersion ? ` · 有新版本 v${configState.newVersion.configVersion}` : ''}
          {lawUnavailable ? ' · 法规库无法条可用' : ` · 法规库 v${lawFacts.version}`}
        </span>
      </footer>
    </div>
  );
}
