/**
 * 模型能力提示的文案（平台对话区 + 两个 agent 的对话区共用一份）。
 *
 * 两代历史教训叠在这里：
 *
 * 1. 能力表里漏登一项（DeepSeek V4.1 Flash 的 reasoning），界面就弹一句
 *    「当前模型不满足该智能体的能力要求，部分功能可能不可用」——既不说是哪一项，
 *    还把「没登记」当成「不支持」。
 * 2. `requires` 把「能不能用」和「用起来好不好」混在一起：没有 reasoning 的模型
 *    被判成不可用，可非推理模型照样能写标书，只是漏条、自相矛盾更多 —— 那是档位，
 *    不是门槛。
 *
 * 所以判定分两级，文案也分两级：
 *   - 缺 requires 里任一项（硬要求）→ banner 级提示，点名缺哪项 + 说清后果 + 指向
 *     「设置 → 大模型连接」；但**不阻止发送**（拦人比提示更糟，失败会自己显形）。
 *   - 只缺 prefers 里任一项（软偏好）→ 一行轻提示，可关闭（本次会话内记住），
 *     文案说清「能用，但换成带 X 的模型效果更好」。
 *   - 都满足 / 未登记 → 硬要求全满足时不出提示；未登记只说「无法确认」，不冒充
 *     「已知不支持」（维持 5ed2f5e 的口径）。
 */
export interface ModelCompatibilityInfo {
  modelId: string;
  /** 硬要求是否全满足；与 capability 表里的「能不能用」同义。 */
  compatible: boolean;
  /** 缺的硬要求项。 */
  missing: string[];
  /** 缺的软偏好项；不影响 compatible。 */
  missingPreferred?: string[];
  /** false = 能力表里没有这个模型，结论来自兜底推断（未登记 ≠ 不支持）。 */
  registered: boolean;
}

/** 提示的两个档位：hard 挡在发送前当 banner，soft 只占一行且可关。 */
export type ModelNoticeLevel = 'hard' | 'soft';

export interface ModelNotice {
  level: ModelNoticeLevel;
  /** 缺的能力项（原始 key），界面与测试都按它对账。 */
  missing: string[];
  message: string;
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

/** 缺了这项会怎样：硬要求缺了就点明后果，别只说「部分功能不可用」。 */
const CAPABILITY_CONSEQUENCES: Record<string, string> = {
  chat: '没法对话',
  toolCall: '没法读文件、写材料、调工具',
  vision: '读不了图片里的内容',
  reasoning: '复杂判断会更容易出错',
  longContext: '长文档容易被截断',
  thinking: '深度思考用不了',
  fast: '响应会慢一些',
};

/** 能力项的人话名称，未知能力直接回退到原始 key，不要吞掉信息。 */
export function capabilityLabel(capability: string): string {
  return CAPABILITY_LABELS[capability] ?? capability;
}

/** 把 getModelOptions 返回的数组按模型 id 索引。 */
export function compatibilityIndex(
  list: Array<{ modelId: string; compatible: boolean; missing?: string[]; missingPreferred?: string[]; registered?: boolean }> | null | undefined,
): Record<string, ModelCompatibilityInfo> {
  const index: Record<string, ModelCompatibilityInfo> = {};
  for (const item of list ?? []) {
    if (!item?.modelId) continue;
    index[item.modelId] = {
      modelId: item.modelId,
      compatible: item.compatible === true,
      missing: item.missing ?? [],
      missingPreferred: item.missingPreferred ?? [],
      registered: item.registered !== false,
    };
  }
  return index;
}

/**
 * 该模型该出的提示；没有判定结果、或硬要求与软偏好都满足时返回 null。
 *
 * 没有判定结果时保持沉默：宁可不提示，也不拿猜测去骗用户。
 */
export function modelRequirementNotice(
  info: ModelCompatibilityInfo | null | undefined,
  options: { platformManaged?: boolean } = {},
): ModelNotice | null {
  if (!info) return null;

  // 一级：硬要求。缺了就直说缺哪项、会怎样、去哪里换。
  if (!info.compatible) {
    const missing = info.missing ?? [];
    const what = missing.length ? missing.map(capabilityLabel).join('、') : '所需能力';
    if (!info.registered) {
      // 未登记 ≠ 已知不支持：只能说「无法确认」。
      return {
        level: 'hard',
        missing,
        message: `当前模型的能力未登记，无法确认是否支持${what}，相关功能可能受限。`,
      };
    }
    const consequences = missing
      .map((capability) => CAPABILITY_CONSEQUENCES[capability])
      .filter((text): text is string => Boolean(text));
    const impact = consequences.length ? `：${consequences.join('，')}` : '';
    return {
      level: 'hard',
      missing,
      message: options.platformManaged
        ? `当前模型缺少${what}${impact}，这个智能体没法正常工作。请联系管理员在平台配置该模型的${what}能力。`
        : `当前模型缺少${what}${impact}，这个智能体没法正常工作。去「设置 → 大模型连接」换一个支持${what}的模型。`,
    };
  }

  // 二级：软偏好。能用，只是效果打折 —— 一行轻提示，允许用户关掉。
  // 未登记模型不再往下说：我们只知道兜底推断出的 chat/toolCall，说它「没有推理」
  // 就是拿猜测冒充结论，宁可不提示。
  const missingPreferred = info.missingPreferred ?? [];
  if (info.registered && missingPreferred.length) {
    const what = missingPreferred.map(capabilityLabel).join('、');
    return {
      level: 'soft',
      missing: missingPreferred,
      message: `当前模型没有${what}，可以正常使用，但换成带${what}的模型效果更好。`,
    };
  }

  return null;
}
