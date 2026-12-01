/**
 * 模型能力警告的文案（平台对话区 + 两个 agent 的对话区共用一份）。
 *
 * 历史问题：能力表里漏登一项（DeepSeek V4.1 Flash 的 reasoning），界面就弹一句
 * 「当前模型不满足该智能体的能力要求，部分功能可能不可用」——既不说是哪一项，
 * 还把「没登记」当成「不支持」，用户看到的是假警报。
 *
 * 这里把三种情况分开：
 *   1. 已知不支持 → 点名缺哪一项（chat / reasoning / toolCall …）；
 *   2. 能力未登记 → 只说「未登记、无法确认、可能受限」，不冒充已知结论；
 *   3. 全部支持 → 不显示任何警告。
 */
export interface ModelCompatibilityInfo {
  modelId: string;
  compatible: boolean;
  missing: string[];
  /** false = 能力表里没有这个模型，结论来自兜底推断（未登记 ≠ 不支持）。 */
  registered: boolean;
}

const CAPABILITY_LABELS: Record<string, string> = {
  chat: '对话（chat）',
  reasoning: '推理（reasoning）',
  toolCall: '工具调用（toolCall）',
  vision: '图片理解（vision）',
  longContext: '长上下文（longContext）',
  thinking: '深度思考（thinking）',
  fast: '快速响应（fast）',
};

/** 能力项的人话名称，未知能力直接回退到原始 key，不要吞掉信息。 */
export function capabilityLabel(capability: string): string {
  return CAPABILITY_LABELS[capability] ?? capability;
}

/** 把 getModelOptions 返回的数组按模型 id 索引。 */
export function compatibilityIndex(
  list: Array<{ modelId: string; compatible: boolean; missing?: string[]; registered?: boolean }> | null | undefined,
): Record<string, ModelCompatibilityInfo> {
  const index: Record<string, ModelCompatibilityInfo> = {};
  for (const item of list ?? []) {
    if (!item?.modelId) continue;
    index[item.modelId] = {
      modelId: item.modelId,
      compatible: item.compatible === true,
      missing: item.missing ?? [],
      registered: item.registered !== false,
    };
  }
  return index;
}

/**
 * 该模型需要显示的警告文案；全部满足或没有判定结果时返回 null。
 *
 * 没有判定结果时保持沉默：宁可不提示，也不拿猜测去骗用户。
 */
export function modelRequirementNotice(info: ModelCompatibilityInfo | null | undefined): string | null {
  if (!info || info.compatible) return null;
  const missing = (info.missing ?? []).map(capabilityLabel);
  const what = missing.length ? missing.join('、') : '所需能力';
  if (!info.registered) {
    return `当前模型的能力未登记，无法确认是否支持${what}，相关功能可能受限。`;
  }
  return `当前模型缺少${what}能力，该智能体的相关功能可能无法使用。`;
}
