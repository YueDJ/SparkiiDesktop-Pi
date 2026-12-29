import type { CheckerContext, CheckerOutcome } from '../types.js';
import { unlocatedEvidence } from '../extract-elements.js';
import { passOutcome, unknownOutcome } from './helpers.js';

function normalizeForKeyword(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

export function checkClausePresence(ctx: CheckerContext): CheckerOutcome {
  const params = ctx.checkPoint.checker?.params ?? {};
  const topic = typeof params.topic === 'string' ? params.topic : ctx.checkPoint.id;
  // 用户可见文案只用人类可读检查点描述；内部 topic key 仅保留在 details 供引擎/测试使用。
  const topicLabel = (ctx.checkPoint.text?.trim() || ctx.rule.title?.trim() || '合同审查条款')
    .replace(/[。.]?$/, '')
    .replace(/即\s*fail\s*$/i, '')
    .trim() || '合同审查条款';
  const requiredKeywords = Array.isArray(params.required_keywords)
    ? params.required_keywords.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
    : [];
  if (requiredKeywords.length === 0) {
    return unknownOutcome(ctx, { topic, reason: 'no_required_keywords' });
  }
  const haystack = normalizeForKeyword(ctx.structure.text);
  const found: string[] = [];
  const missing: string[] = [];
  for (const keyword of requiredKeywords) {
    if (haystack.includes(normalizeForKeyword(keyword))) found.push(keyword);
    else missing.push(keyword);
  }
  const failIf = typeof params.fail_if === 'string' ? params.fail_if : 'none_found';
  let fail = false;
  if (failIf === 'any_required_keyword_missing') {
    fail = missing.length > 0;
  } else {
    fail = found.length === 0;
  }

  if (!fail) {
    return passOutcome(ctx, { topic, foundKeywords: found, missingKeywords: missing });
  }

  // 缺失条款没有“原文证据”：不得把文末签署区当 quote/anchor（否则 UI 高亮签名行、
  // 导出还会把签名行当可替换原文）。统一走 unlocated，模型给出真实 quote 时由 recheck 合并。
  const tail = unlocatedEvidence();
  const reasonText = failIf === 'any_required_keyword_missing'
    ? `缺少必要要素关键词：${missing.join('、')}`
    : `未找到相关条款/关键词（期望任一：${requiredKeywords.join('、')}）`;
  const rationale = `缺失条款主题「${topicLabel}」：${reasonText}。`;
  const details = {
    topic,
    requiredKeywords,
    foundKeywords: found,
    missingKeywords: missing,
    failIf,
    anchorStatus: 'unlocated',
  };
  const finding = { quote: tail.quote, anchor: tail.anchor, rationale, details };
  return {
    status: 'fail',
    quote: tail.quote,
    anchor: tail.anchor,
    details,
    findings: [finding],
  };
}
