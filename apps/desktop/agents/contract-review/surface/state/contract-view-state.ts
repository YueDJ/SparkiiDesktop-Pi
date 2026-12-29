/**
 * W6 合同审核 UI 纯状态派生（便于单测；不依赖 React/Electron）。
 * B9 口径：low / anchor 降级只进「需确认」，绝不自动进「需法务确认」。
 */
import type {
  BusinessLine,
  ContractElements,
  ContractProgress,
  LegalBasisRef,
  NegotiationTier,
  OurRole,
  ReviewDecision,
  ReviewItem,
  ReviewResultPackage,
  Severity,
  TemplateCheckSummary,
} from '../../../../shared/contract-review/domain.js';
import {
  businessLineLabel,
  ourRoleLabel,
  REVIEW_CATEGORY_LABELS,
  reviewCategoryLabel,
  severityLabel,
  negotiationTierLabel,
} from '../../../../shared/contract-review/domain.js';
import type {
  ConfigSummaryTemplate,
  ContractConfigViewState,
} from '../../../../shared/contract-review/types-config.js';
import { suggestExportFileName, validateExportFileName } from '../../../../shared/contract-review/export/filename.js';
import { summarizeDecisions } from '../../../../shared/contract-review/decisions.js';
import { isAnchorDegraded } from '../../../../shared/contract-review/export/model.js';
import type { ReviewListItem } from './types.js';
import { formatDateTime } from '../../../../shared/contract-review/datetime.js';
export { formatDateTime };

export { validateExportFileName };

export type FindingFilter = 'all' | 'mustFix' | 'negotiate' | 'lowConfirm' | 'needsLegal';

export interface DecisionView {
  decision: ReviewDecision;
  stored: boolean;
}

export function defaultDecisionFor(item: ReviewItem): ReviewDecision {
  return {
    reviewPointId: item.reviewPointId,
    status: 'pending',
    chosenTier: item.negotiationTier,
    finalText: item.proposedText,
    edited: false,
    needsLegal: item.legalConfirmDefault === true,
    updatedAt: '',
  };
}

export function decisionFor(
  item: ReviewItem,
  decisions: Record<string, ReviewDecision> | undefined,
): DecisionView {
  const stored = decisions?.[item.reviewPointId];
  if (stored) return { decision: stored, stored: true };
  return { decision: defaultDecisionFor(item), stored: false };
}

export interface FindingCounts {
  total: number;
  mustFix: number;
  negotiate: number;
  lowConfirm: number;
  needsLegal: number;
  accepted: number;
  ignored: number;
  handled: number;
  pending: number;
  /** 原文锚点降级项（anchor 未验证/模糊/多处匹配，排除已忽略）；不等于导出时实际未定位/附录数，UI 必须标注为“原文锚点降级”。 */
  unlocated: number;
}

export function deriveFindingCounts(
  items: readonly ReviewItem[],
  decisions: Record<string, ReviewDecision> | undefined,
): FindingCounts {
  // N3：与 decisions.ts summarizeDecisions / IPC getReview·listReviews / 导出唯一同口径。
  // 四计数（mustFix/negotiate/lowConfirm/needsLegal）按全部 items 随 decisions 重算；
  // “已处理/待处理”另设 accepted/ignored/handled/pending，不用剩余数改四计数。
  const summary = summarizeDecisions(items, decisions);
  const unlocated = items.filter((item) => {
    const { decision } = decisionFor(item, decisions);
    return decision.status !== 'ignored' && isAnchorDegraded(item);
  }).length;
  return {
    total: summary.total,
    mustFix: summary.mustFix,
    negotiate: summary.negotiate,
    lowConfirm: summary.lowConfirm,
    needsLegal: summary.needsLegal,
    accepted: summary.accepted,
    ignored: summary.ignored,
    handled: summary.accepted + summary.ignored,
    pending: summary.pending,
    unlocated,
  };
}

export function filterFindings(
  items: readonly ReviewItem[],
  decisions: Record<string, ReviewDecision> | undefined,
  filter: FindingFilter,
): ReviewItem[] {
  if (filter === 'all') return [...items];
  return items.filter((item) => {
    const { decision } = decisionFor(item, decisions);
    if (filter === 'needsLegal') return decision.needsLegal === true;
    const handled = decision.status === 'accepted' || decision.status === 'ignored';
    if (handled) return false;
    if (filter === 'mustFix') return item.severity === 'high';
    if (filter === 'negotiate') return item.severity === 'medium';
    return item.severity === 'low';
  });
}

export interface FindingGroup {
  category: string;
  label: string;
  items: ReviewItem[];
}

const CATEGORY_ORDER = Object.keys(REVIEW_CATEGORY_LABELS);

export function groupFindings(items: readonly ReviewItem[]): FindingGroup[] {
  const map = new Map<string, ReviewItem[]>();
  for (const item of items) {
    const key = String(item.category ?? 'general');
    const bucket = map.get(key);
    if (bucket) bucket.push(item);
    else map.set(key, [item]);
  }
  return [...map.entries()]
    .sort((a, b) => {
      const ia = CATEGORY_ORDER.indexOf(a[0]);
      const ib = CATEGORY_ORDER.indexOf(b[0]);
      return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    })
    .map(([category, groupItems]) => ({
      category,
      label: category in REVIEW_CATEGORY_LABELS ? reviewCategoryLabel(category as any) : category,
      items: groupItems,
    }));
}

export function concludeSummary(counts: FindingCounts): string {
  const parts = [`必改 ${counts.mustFix}`, `建议争取 ${counts.negotiate}`];
  if (counts.lowConfirm > 0) parts.push(`需确认 ${counts.lowConfirm}`);
  parts.push(`需法务确认 ${counts.needsLegal}`);
  if (counts.handled > 0) {
    return `发现 ${counts.total} 处：${parts.join('、')}；已处理 ${counts.handled} 处（待处理 ${counts.pending} 处）`;
  }
  return `发现 ${counts.total} 处：${parts.join('、')}`;
}

export function usableConcedeFallback(item: ReviewItem): { text: string; usable: boolean } {
  const concede = (item.fallbackTexts ?? []).find((entry) => entry.tier === 'concede');
  const text = concede?.text?.trim() ?? '';
  return {
    text,
    usable: text.length > 0 && text !== (item.proposedText ?? '').trim(),
  };
}

export function formatLegalBasis(ref: LegalBasisRef): string {
  const article = ref.articleNo.startsWith('第') ? ref.articleNo : `第${ref.articleNo}条`;
  return `《${ref.lawName}》${article}（v${ref.version}）`;
}

export function legalBasisRefsFor(item: ReviewItem): LegalBasisRef[] {
  const refs: LegalBasisRef[] = [];
  const seen = new Set<string>();
  for (const ref of item.legalBasisRefs ?? []) {
    const key = `${ref.entryId}:${ref.articleNo}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ref);
  }
  for (const evidence of item.evidence ?? []) {
    if (evidence.kind !== 'law') continue;
    const ref = evidence.ref;
    const key = `${ref.entryId}:${ref.articleNo}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ref);
  }
  return refs;
}

export function noLegalBasisText(): string {
  return '未在法规库找到对应依据';
}

export interface TemplateDisplay {
  access: 'ok' | 'forbidden' | 'missing' | 'none';
  statusText: string;
  name?: string;
  version?: string;
  lockedCount: number;
  fillableCount: number;
  comparisonDisabled: boolean;
  showNameVersion: boolean;
  canClaimChecked: boolean;
}

export function templateDisplayFromSummary(
  template: ConfigSummaryTemplate | null | undefined,
  opts: { preflightReason?: string } = {},
): TemplateDisplay {
  if (!template) {
    return {
      access: 'none',
      statusText: opts.preflightReason === 'comparison_disabled' ? '模板检查未启用' : '未配置模板',
      lockedCount: 0,
      fillableCount: 0,
      comparisonDisabled: opts.preflightReason === 'comparison_disabled',
      showNameVersion: false,
      canClaimChecked: false,
    };
  }
  const access = template.templateAccess === 'ok' || template.templateAccess === 'forbidden' || template.templateAccess === 'missing'
    ? template.templateAccess
    : 'none';
  const comparisonDisabled = template.comparisonEnabled === false
    || opts.preflightReason === 'comparison_disabled';
  const lockedCount = typeof template.lockedCount === 'number' ? template.lockedCount : 0;
  const fillableCount = typeof template.fillableCount === 'number' ? template.fillableCount : 0;
  if (access === 'ok') {
    return {
      access,
      statusText: comparisonDisabled ? '模板检查未启用' : '模板可用',
      ...(template.documentName ? { name: template.documentName } : {}),
      ...(template.version ? { version: template.version } : {}),
      lockedCount,
      fillableCount,
      comparisonDisabled,
      showNameVersion: true,
      canClaimChecked: !comparisonDisabled,
    };
  }
  // forbidden / missing：只显示不可用 + counts；绝不显示名称/版本（即便输入误带也忽略）
  const statusText = access === 'missing' ? '模板不可用（模板缺失）' : '模板不可用（无权访问）';
  return {
    access,
    statusText,
    lockedCount,
    fillableCount,
    comparisonDisabled,
    showNameVersion: false,
    canClaimChecked: false,
  };
}

export interface ResultTemplateDisplay extends TemplateDisplay {
  verdictText?: string;
  coverageText?: string;
  lockedDetail: string;
  fillableDetail: string;
  unresolvedText?: string;
}

export function templateDisplayFromCheck(check: TemplateCheckSummary | null | undefined): ResultTemplateDisplay {
  if (!check) {
    const base = templateDisplayFromSummary(null);
    return { ...base, lockedDetail: '', fillableDetail: '' };
  }
  const unavailable = check.status === 'unavailable' || check.templateAccess === 'forbidden' || check.templateAccess === 'missing';
  if (unavailable) {
    const access = check.templateAccess === 'ok' ? 'none' : (check.templateAccess === 'none' ? 'missing' : check.templateAccess);
    const statusText = check.reason === 'template_missing' || access === 'missing'
      ? '模板不可用（模板缺失），已退回基础清单审查（未执行模板检查）'
      : '模板不可用（无权访问），已退回基础清单审查（未执行模板检查）';
    const lockedCount = typeof check.lockedClauseCount === 'number' ? check.lockedClauseCount : 0;
    const fillableCount = typeof check.fillableFieldCount === 'number' ? check.fillableFieldCount : 0;
    return {
      access: access === 'missing' ? 'missing' : 'forbidden',
      statusText,
      lockedCount,
      fillableCount,
      comparisonDisabled: check.comparisonEnabled === false,
      showNameVersion: false,
      canClaimChecked: false,
      lockedDetail: `锁定条款 ${lockedCount} 条`,
      fillableDetail: `可填字段 ${fillableCount} 项`,
    };
  }
  // no_template 的 summary 也带 comparisonEnabled=false；必须先判 skipped 原因，否则误显示成
  // 「模板检查未启用」并 showNameVersion=true（未配置模板时设置页/结果页文案不一致）。
  const skippedNotDisabled = check.status === 'skipped'
    && typeof check.reason === 'string'
    && check.reason !== 'comparison_disabled';
  if (!skippedNotDisabled && (check.reason === 'comparison_disabled' || check.comparisonEnabled === false)) {
    return {
      access: 'ok',
      statusText: '模板检查未启用',
      ...(check.template?.documentName ? { name: check.template.documentName } : {}),
      ...(check.template?.version ? { version: check.template.version } : {}),
      lockedCount: check.lockedClauseCount ?? check.locked?.total ?? 0,
      fillableCount: check.fillableFieldCount ?? check.fillable?.total ?? 0,
      comparisonDisabled: true,
      showNameVersion: true,
      canClaimChecked: false,
      lockedDetail: '',
      fillableDetail: '',
    };
  }
  if (check.status === 'skipped') {
    const reasonText = check.reason === 'template_invalid'
      ? '模板配置异常（模板检查已跳过）'
      : check.reason === 'clauses_invalid'
        ? '模板条款异常（模板检查已跳过）'
        : check.reason === 'rule_missing'
          ? '模板检查规则缺失（已跳过）'
          : check.reason === 'no_template' || check.templateAccess === 'none'
            ? '未配置模板（模板检查已跳过）'
            : '模板检查已跳过';
    return {
      access: check.templateAccess === 'ok' ? 'ok' : 'none',
      statusText: reasonText,
      lockedCount: check.lockedClauseCount ?? 0,
      fillableCount: check.fillableFieldCount ?? 0,
      comparisonDisabled: false,
      showNameVersion: false,
      canClaimChecked: false,
      lockedDetail: '',
      fillableDetail: '',
    };
  }
  // evaluated
  const verdictText = check.usesCurrentTemplate?.verdict === 'yes'
    ? '使用当前模板：是'
    : check.usesCurrentTemplate?.verdict === 'no'
      ? `使用当前模板：否（${verdictReasonText(check.usesCurrentTemplate.reason)}）`
      : `使用当前模板：未判定（${verdictReasonText(check.usesCurrentTemplate?.reason)}）`;
  const coverage = check.usesCurrentTemplate?.coverage;
  const coverageText = typeof coverage === 'number'
    ? `条款覆盖率 ${Math.round(coverage * 100)}%（阈值 ${Math.round((check.usesCurrentTemplate.threshold ?? 0.6) * 100)}%）`
    : undefined;
  const locked = check.locked ?? { total: 0, passed: 0, changed: 0, missing: 0 };
  const fillable = check.fillable ?? { total: 0, filled: 0, missing: 0 };
  const unresolved = fillable.unresolved ?? 0;
  return {
    access: 'ok',
    statusText: '模板检查已执行',
    ...(check.template?.documentName ? { name: check.template.documentName } : {}),
    ...(check.template?.version ? { version: check.template.version } : {}),
    lockedCount: check.lockedClauseCount ?? locked.total,
    fillableCount: check.fillableFieldCount ?? fillable.total,
    comparisonDisabled: false,
    showNameVersion: true,
    canClaimChecked: true,
    verdictText,
    coverageText,
    lockedDetail: `锁定条款 ${locked.total} 条：通过 ${locked.passed} / 改动 ${locked.changed} / 缺失 ${locked.missing}`,
    fillableDetail: `可填字段 ${fillable.total} 项：已填 ${fillable.filled} / 缺 ${fillable.missing}`,
    ...(unresolved > 0 ? { unresolvedText: `可填字段待人工确认 ${unresolved} 项` } : {}),
  };
}

function verdictReasonText(reason: string | undefined): string {
  switch (reason) {
    case 'declared_mismatch': return '合同声明的模板与当前模板不一致';
    case 'coverage_low': return '条款覆盖率低于阈值';
    case 'declared_match': return '合同声明与当前模板一致';
    case 'no_declaration': return '合同未声明模板';
    case 'n/a': return '不适用';
    default: return '原因未判定';
  }
}

export function configSourceLabel(state: ContractConfigViewState): string {
  const version = state.active?.configVersion;
  if (state.configSummary?.source === 'enterprise' && typeof version === 'number') return `企业配置 v${version}`;
  if (state.source === 'cache' && typeof version === 'number') return `企业配置 v${version}`;
  if (state.source === 'enterprise' && typeof version === 'number') return `企业配置 v${version}`;
  return '通用内置清单';
}

export function hasCachedEnterprise(state: ContractConfigViewState): boolean {
  return typeof state.active?.configVersion === 'number'
    && (state.source === 'cache' || state.source === 'enterprise' || state.phase === 'stale');
}

export function syncChipText(state: ContractConfigViewState): string {
  if (state.phase === 'syncing' && !hasCachedEnterprise(state)) return '正在同步配置…';
  if (hasCachedEnterprise(state) && (state.phase === 'stale' || state.lastError)) {
    return `配置同步失败 · 使用缓存 v${state.active?.configVersion}`;
  }
  if (hasCachedEnterprise(state)) {
    return `企业配置 v${state.active?.configVersion} · 已同步`;
  }
  switch (state.phase) {
    case 'auth-required': return '通用内置清单 · 未登录';
    case 'unconfigured': return '通用内置清单 · 无企业配置';
    case 'platform-unsupported': return '通用内置清单 · 平台暂不支持';
    case 'access-disabled': return '通用内置清单 · 权限未就绪';
    case 'syncing': return '通用内置清单 · 同步中';
    default: return '通用内置清单';
  }
}

export function isLocalScope(state: ContractConfigViewState): boolean {
  return state.configSummary?.source === 'builtin'
    || state.source === 'builtin'
    || state.phase === 'auth-required'
    || state.phase === 'unconfigured'
    || state.phase === 'platform-unsupported'
    || state.phase === 'access-disabled';
}

export interface ConfigNotice {
  tone: 'error' | 'warn';
  title: string;
  detail: string;
  showRetry: boolean;
  testId: string;
}

export function deriveConfigNotice(state: ContractConfigViewState): ConfigNotice | null {
  const cached = hasCachedEnterprise(state);
  const version = state.active?.configVersion;
  // N5：终态回退分支先于通用 stale/lastError 判定，避免被 lastError 抢走不可达；
  // acl_not_ready（phase=ready + source=builtin + lastError.message=权限未就绪）单独文案。
  if (state.phase === 'platform-unsupported') {
    return {
      tone: 'warn',
      title: '平台暂不支持企业配置 · 当前使用通用内置清单',
      detail: '当前平台版本未提供企业合同审核配置；企业清单、模板与知识库不可用，你仍然可以直接审核。',
      showRetry: false,
      testId: 'contract-config-fallback',
    };
  }
  if (state.phase === 'access-disabled') {
    // N5 回归：config-service 在 client_access_disabled 时保留 active/source=cache；
    // 有缓存就显示继续使用缓存 vN，只有真正 builtin 才写通用内置清单。
    if (cached) {
      return {
        tone: 'warn',
        title: `企业配置暂不可用（权限未就绪）· 继续使用缓存 v${version}`,
        detail: `当前账号暂时无法读取企业配置；登录状态与本机记录不受影响，继续使用本机缓存的企业配置 v${version}${state.active?.publishedAt ? `（${formatDateTime(state.active.publishedAt)} 发布）` : ''}，你仍然可以直接审核。`,
        showRetry: false,
        testId: 'contract-config-fallback',
      };
    }
    return {
      tone: 'warn',
      title: '企业配置暂不可用（权限未就绪）· 当前使用通用内置清单',
      detail: '当前账号暂时无法读取企业配置；企业清单、模板与知识库不可用，你仍然可以直接审核。',
      showRetry: false,
      testId: 'contract-config-fallback',
    };
  }
  if (state.lastError && /权限未就绪/.test(state.lastError.message)) {
    return {
      tone: 'warn',
      title: '权限未就绪，已使用通用内置清单',
      detail: '当前账号暂时无法读取企业配置（权限未就绪）；企业清单、模板与知识库不可用，你仍然可以直接审核。',
      showRetry: false,
      testId: 'contract-config-fallback',
    };
  }
  if (state.phase === 'stale' || state.lastError) {
    const kind = state.lastError?.kind ?? 'server';
    let title = '配置同步失败：平台暂时不可用';
    if (kind === 'bootstrap-partial') title = '配置同步异常：平台返回配置不完整';
    else if (kind === 'invalid') title = '配置同步失败：平台配置格式异常';
    else if (kind === 'regression') title = '配置同步失败：平台版本回退已忽略';
    else if (kind === 'forbidden') title = '企业配置不可用：当前账号无权限';
    else if (kind === 'network') title = '配置同步失败：网络连接异常';
    else if (kind === 'platform-unsupported') title = '平台暂不支持企业配置';
    else if (kind === 'auth') title = '登录已失效，请重新登录';
    const detail = cached
      ? `${kind === 'bootstrap-partial' ? '登录状态正常，本机审核记录不受影响。当前继续使用本机缓存的企业配置' : '登录状态正常，本机审核记录不受影响。当前继续使用上次同步的企业配置'} v${version}${state.active?.publishedAt ? `（${formatDateTime(state.active.publishedAt)} 发布）` : ''}；平台恢复后可重试，审核会固定使用 v${version}。`
      : '登录状态正常，本机审核记录不受影响。当前使用通用内置清单，可继续审核；平台恢复后可重试。';
    return { tone: 'error', title, detail, showRetry: true, testId: 'contract-config-error' };
  }
  if (state.phase === 'auth-required') {
    return {
      tone: 'warn',
      title: '未登录 · 当前使用通用内置清单',
      detail: '登录后会自动同步企业配置、公司模板与知识库；现在仍可直接审核，结果会标注「通用内置清单」。',
      showRetry: false,
      testId: 'contract-config-guest',
    };
  }
  if (state.phase === 'unconfigured' && !cached) {
    return {
      tone: 'warn',
      title: '企业尚未发布配置 · 当前使用通用内置清单',
      detail: '平台未配置或当前离线时，桌面端回退到通用内置清单；企业清单、模板与知识库暂不可用。你仍然可以直接审核。',
      showRetry: true,
      testId: 'contract-config-fallback',
    };
  }
  return null;
}

export function configMetaSubtitle(state: ContractConfigViewState): string {
  const summary = state.configSummary;
  if (summary.source === 'builtin' || !hasCachedEnterprise(state)) {
    return '通用内置清单 · 不含企业模板与知识库';
  }
  const pieces = [summary.checklistLabel || '企业审查清单'];
  if (summary.template && summary.template.templateAccess === 'ok') {
    const name = [summary.template.documentName, summary.template.version].filter(Boolean).join(' ');
    if (name) pieces.push(name);
    else pieces.push('模板已配置');
  } else if (summary.template && summary.template.templateAccess !== 'ok') {
    pieces.push('模板不可用');
  }
  if (state.knowledge?.datasets?.length) pieces.push(`知识库 ${state.knowledge.datasets.length} 个可用`);
  return pieces.join(' · ');
}

export function knowledgeNotice(state: ContractConfigViewState): string | null {
  if (state.configSummary?.source === 'builtin' || !hasCachedEnterprise(state)) return null;
  const knowledge = state.knowledge;
  if (!knowledge) return null;
  const missing = knowledge.missingDatasetCount ?? 0;
  if (missing > 0 && (knowledge.datasets?.length ?? 0) === 0) return '绑定库均无权访问';
  if (missing > 0) return `部分知识库你无权访问（${missing} 个）`;
  if ((knowledge.datasetIds?.length ?? 0) === 0) return '企业未绑定知识库';
  if ((knowledge.datasets?.length ?? 0) === 0 && (knowledge.datasetIds?.length ?? 0) > 0) return '知识库信息暂不可用';
  return null;
}

/** 有意空配置（未绑定知识库/知识库未启用）是中性说明，不应当成告警；无权限/检索失败才是告警。 */
export function isNeutralKnowledgeNotice(notice: string | null | undefined): boolean {
  return notice === '企业未绑定知识库'
    || notice === '未绑定知识库'
    || notice === '企业知识库未启用（本次仅使用本地清单与法规库）';
}

export function resultKnowledgeNotice(result: ReviewResultPackage): string | null {
  const ks = result.knowledgeStatus;
  if (!ks) return null;
  // gate 降级（enabled=false / SPARKII_CONTRACT_KNOWLEDGE_DISABLED=1）→ local-only：
  // 与 W4 返回一致（configured=true 但 degradedReason=not_configured），不谎称「未绑定」。
  if (ks.degradedReason === 'not_configured') {
    return ks.configured ? '企业知识库未启用（本次仅使用本地清单与法规库）' : '未绑定知识库';
  }
  if (ks.degradedReason === 'no_binding' || (ks.configured && (ks.datasetIds?.length ?? 0) === 0 && (ks.missingDatasetCount ?? 0) === 0)) {
    return '企业未绑定知识库';
  }
  if (ks.degradedReason === 'no_accessible_dataset' || ((ks.datasetIds?.length ?? 0) === 0 && (ks.missingDatasetCount ?? 0) > 0)) {
    return '绑定库均无权访问';
  }
  if ((ks.missingDatasetCount ?? 0) > 0) return `部分知识库你无权访问（${ks.missingDatasetCount} 个）`;
  if (!ks.configured) return '未绑定知识库';
  if (!ks.available) {
    const reason = ks.degradedReason === 'offline'
      ? '离线'
      : ks.degradedReason === 'auth_required'
        ? '需要登录'
        : ks.degradedReason === 'retrieval_failed'
          ? '检索失败'
          : '暂不可用';
    return `知识库不可用（${reason}）`;
  }
  return null;
}

export function lawLibraryFacts(config: ContractConfigViewState['lawLibrary']): {
  version: string;
  sourceLabel: string;
  mismatch: boolean;
  updateAvailable: boolean;
  unavailable: boolean;
  checksumShort: string;
} {
  const version = config?.snapshotVersion ?? config?.configuredVersion ?? '—';
  const sourceLabels: Record<string, string> = {
    platform: '平台快照',
    cache: '本机缓存',
    bundled: '内置快照',
    none: '无有效快照',
  };
  const configured = config?.configuredVersion ?? null;
  const snapshot = config?.snapshotVersion ?? null;
  const updateAvailable = Boolean(configured && snapshot && compareVersion(configured, snapshot) > 0);
  const unavailable = config?.snapshotValid === false || config?.snapshotSource === 'none' || !snapshot;
  const checksum = config?.snapshotChecksum ?? config?.configuredChecksum ?? '';
  return {
    version,
    sourceLabel: sourceLabels[config?.snapshotSource ?? 'none'] ?? '无有效快照',
    mismatch: config?.versionAligned === false,
    updateAvailable,
    unavailable,
    checksumShort: checksum ? `${checksum.slice(0, 12)}…` : '—',
  };
}

function compareVersion(a: string, b: string): number {
  const parse = (v: string) => v.split(/[.-]/).map((p) => Number(p)).map((n) => (Number.isFinite(n) ? n : 0));
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

export function formatElements(result: ReviewResultPackage | null | undefined): Array<{ label: string; value: string }> {
  const elements: ContractElements | undefined = result?.elements;
  if (!elements) {
    return [
      { label: '对方', value: '—' },
      { label: '合同金额', value: '—' },
      { label: '工期', value: '—' },
      { label: '付款', value: '—' },
      { label: '验收', value: '—' },
      { label: '我方角色', value: result?.input?.myRoleLabel ?? ourRoleLabel(result?.input?.myRole ?? 'party_b') },
    ];
  }
  const partyNames = (elements.parties ?? []).map((p) => p.name?.trim()).filter(Boolean) as string[];
  const amount = elements.amount;
  const amountParts: string[] = [];
  if (typeof amount?.numeric === 'number') {
    amountParts.push(`${amount.currency ?? '¥'}${amount.numeric.toLocaleString('zh-CN')}`);
  } else if (amount?.upperCase) {
    amountParts.push(amount.upperCase);
  }
  if (amount?.upperCase && typeof amount?.numeric === 'number') {
    // 金额大小写并存时保留大写作为可读补充（不重复拼接过长）
    amountParts.push(amount.upperCase);
  }
  const payment = (elements.paymentNodes ?? [])
    .map((node) => (typeof node.percent === 'number' ? `${node.percent}%` : typeof node.amount === 'number' ? `${node.amount}` : ''))
    .filter(Boolean)
    .join(' · ');
  const acceptance = [elements.acceptance?.period, elements.acceptance?.standard].filter(Boolean).join(' / ');
  return [
    { label: '对方', value: partyNames[0] ?? '—' },
    { label: '合同金额', value: amountParts.join(' ') || '—' },
    { label: '工期', value: elements.delivery?.period ?? '—' },
    { label: '付款', value: payment || '—' },
    { label: '验收', value: acceptance || '—' },
    { label: '我方角色', value: result?.input?.myRoleLabel ?? ourRoleLabel(result?.input?.myRole ?? 'party_b') },
  ];
}

export interface StageView {
  id: 'parse' | 'checklist' | 'verify' | 'suggest';
  label: string;
  state: 'pending' | 'active' | 'done' | 'failed';
  detail: string;
}

const STAGE_DEFS: Array<{ id: StageView['id']; label: string; detail: string }> = [
  { id: 'parse', label: '解析合同', detail: '读取合同文本，切分条款并识别合同要素' },
  { id: 'checklist', label: '对照清单', detail: '装配合规清单规则，逐条对照检查' },
  { id: 'verify', label: '核对原文', detail: '回查引用在原文中的位置与条款号' },
  { id: 'suggest', label: '生成建议', detail: '生成建议改法、让步版、依据与谈判档位' },
];

export function deriveStages(progress: ContractProgress | null | undefined): StageView[] {
  const status = progress?.status ?? 'running';
  const phase = progress?.phase;
  const provided = progress?.stages ?? [];
  if (provided.length > 0) {
    return STAGE_DEFS.map((def, index) => {
      const match = provided.find((s) => s.id === def.id) ?? provided[index];
      let state: StageView['state'] = match?.state ?? 'pending';
      if (status === 'completed' || status === 'partial') state = 'done';
      if (status === 'failed' && state === 'active') state = 'failed';
      return {
        id: def.id,
        label: def.label,
        state,
        detail: match?.label && match.label !== def.label ? match.label : def.detail,
      };
    });
  }
  const phaseOrder: Record<string, number> = {
    prepare: 0,
    parse: 0,
    deterministic: 1,
    retrieve: 1,
    review: 2,
    verify: 2,
    finalize: 3,
  };
  const activeIndex = status === 'completed' || status === 'partial'
    ? 3
    : (phaseOrder[String(phase)] ?? 0);
  return STAGE_DEFS.map((def, index) => {
    let state: StageView['state'] = 'pending';
    if (status === 'completed' || status === 'partial') state = 'done';
    else if (index < activeIndex) state = 'done';
    else if (index === activeIndex) state = status === 'failed' ? 'failed' : status === 'cancelled' ? 'pending' : 'active';
    return { ...def, state };
  });
}

export function deriveProgressPercent(stages: readonly StageView[]): number {
  if (!stages.length) return 0;
  let score = 0;
  for (const stage of stages) {
    if (stage.state === 'done') score += 1;
    else if (stage.state === 'active') score += 0.5;
  }
  return Math.round((score / stages.length) * 100);
}

export function stageSummary(progress: ContractProgress | null | undefined): {
  stages: StageView[];
  percent: number;
  currentIndex: number;
  currentLabel: string;
  running: boolean;
  cancelled: boolean;
  failed: boolean;
  partial: boolean;
  completed: boolean;
} {
  const stages = deriveStages(progress);
  const percent = deriveProgressPercent(stages);
  const firstOpen = stages.findIndex((s) => s.state === 'active' || s.state === 'failed' || s.state === 'pending');
  const doneAll = stages.every((s) => s.state === 'done');
  const currentIndex = doneAll ? stages.length : Math.max(1, firstOpen + 1);
  // 全部完成时不得再把 firstOpen=-1 夹成 0（那会把阶段名取成「解析合同」）。
  const active = doneAll
    ? undefined
    : (stages.find((s) => s.state === 'active') ?? stages[Math.min(stages.length - 1, Math.max(0, firstOpen))]);
  const status = progress?.status ?? 'running';
  return {
    stages,
    percent: doneAll ? 100 : percent,
    currentIndex,
    currentLabel: doneAll ? '完成' : (active?.label ?? stages[stages.length - 1]?.label ?? '解析合同'),
    running: status === 'running',
    cancelled: status === 'cancelled',
    failed: status === 'failed',
    partial: status === 'partial',
    completed: status === 'completed' || status === 'partial',
  };
}

export function exportDefaultFileName(fileName: string | undefined, kind: 'opinion' | 'revised' | 'clean'): string {
  // 与 W5 共享同一默认建议名生成（拒绝式校验仍是 validateExportFileName）。
  return suggestExportFileName(fileName && fileName.trim() ? fileName : '合同审核', kind);
}

/** 服务端/异常信息不直接进 DOM：识别 JSON/stack 后退回人话。 */
export function safeHumanMessage(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const text = raw.trim();
  if (!text) return fallback;
  if (/^\s*[[{]/.test(text)) return fallback;
  if (/\b(?:Error|TypeError|stack|at\s+\S+\s*\()/i.test(text)) return fallback;
  if (/\n/.test(text) || text.length > 120) return fallback;
  if (/payload|etag|token|password|stack/i.test(text)) return fallback;
  return text;
}

export function humanizeExportError(error: unknown): { title: string; detail: string } {
  const rec = (error && typeof error === 'object') ? (error as Record<string, unknown>) : {};
  const code = typeof rec.code === 'string' ? rec.code : '';
  const rawText = typeof error === 'string' ? error : '';
  const all = `${code} ${rawText}`.toLowerCase();
  if (/approval[_-]?expired|approval[_-]?timeout|export_approval_expired|timeout/.test(all)) {
    return {
      title: '审批已过期或超时',
      detail: '审批被拒绝或已过期。请重试（如审批已过期，会再次提示），或联系审批人后重新提交。',
    };
  }
  if (/workspace[_-]?changed|export_workspace_changed/.test(all)) {
    return {
      title: '导出失败：工作区已变更',
      detail: '会话工作区已变更，不能写入旧位置。请确认当前会话工作区后重新提交导出（重试仍需经过审批门）。',
    };
  }
  if (/workspace[_-]?missing/.test(all)) {
    return {
      title: '导出失败：工作区不存在',
      detail: '当前会话工作区目录不存在或已被移除，请重新发起审核后重试（导出固定写入当前工作区 output/contract-review/）。',
    };
  }
  if (/structure[_-]?empty|structure[_-]?unavailable|structure[_-]?invalid|structure[_-]?mismatch|合同正文结构|合同结构/.test(all)) {
    return {
      title: '导出失败：合同结构缺失或无效',
      detail: '当前审核记录没有可用的合同正文结构（或结构与审核时原文不一致）。请重新审核后再导出修订版/清洁版，避免生成没有正文的文档。',
    };
  }
  if (/invalid[_-]?filename|filename|文件名/.test(all)) {
    return {
      title: '导出失败：文件名不合法',
      detail: '请检查文件名（不能包含 / \\ : * ? " < > |，必须以 .docx 结尾），修改后重试。',
    };
  }
  if (/export_write_failed|write[_-]?failed|导出文件写入失败/.test(all)) {
    return {
      title: '导出失败：写入文件失败',
      detail: '文件未能写入当前工作区 output/contract-review/。请检查工作区是否可写后重试；重试仍需经过审批门。',
    };
  }
  if (/export_path_denied|path[_-]?denied|fence|workspace|path/.test(all)) {
    return {
      title: '导出失败：保存位置不可用',
      detail: '文件只能导出到当前工作区 output/contract-review/。请确认工作区可用后重试。',
    };
  }
  if (/busy|ebusy|eacces|eperm|locked|占用/.test(all)) {
    return {
      title: '导出失败：文件被占用',
      detail: '无法写入目标文件。请关闭占用该文件的 Word 窗口后重试，或更换文件名后重试。',
    };
  }
  if (/not[_-]?approved|export_not_approved/.test(all)) {
    return {
      title: '导出未获批准',
      detail: '本次导出未通过审批门。请重试（会再次请求审批），或联系审批人后重新提交。',
    };
  }
  if (/approval[_-]?denied|export_denied|denied|rejected|refused/.test(all)) {
    return {
      title: '审批被拒绝',
      detail: '审批人拒绝了本次导出。可调整导出内容或文件名后重新提交，重试时仍需经过审批门。',
    };
  }
  return {
    title: '导出失败',
    detail: '文件未能写入当前工作区 output/contract-review/。请稍后重试；重试时如审批已过期，会再次提示。',
  };
}

export function formatRoleLabel(role: OurRole | undefined): string {
  return ourRoleLabel(role ?? 'party_b');
}

export function formatBusinessLines(lines: readonly BusinessLine[] | undefined): string {
  if (!lines || lines.length === 0) return '默认（无专项）';
  return lines.map((line) => businessLineLabel(line)).join(' / ');
}

export function formatSeverity(severity: Severity): string {
  return severityLabel(severity);
}

export function formatTier(tier: NegotiationTier): string {
  return negotiationTierLabel(tier);
}

export function reviewStatusLabel(status: string | undefined): string {
  if (status === 'running') return '审核中';
  if (status === 'failed') return '审核失败';
  if (status === 'cancelled') return '已取消';
  if (status === 'partial') return '部分完成';
  return '已完成';
}

export function sortReviewList(items: readonly ReviewListItem[]): ReviewListItem[] {
  return [...items].sort((a, b) => {
    const ta = a.updatedAt ?? a.createdAt ?? '';
    const tb = b.updatedAt ?? b.createdAt ?? '';
    if (ta !== tb) return ta < tb ? 1 : -1;
    return a.reviewId.localeCompare(b.reviewId);
  });
}
