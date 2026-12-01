export type ModelTask = 'chat' | 'extract' | 'report' | 'default' | 'coding' | 'title' | 'memory';
export interface ModelTarget { provider: string; modelId: string; }
export type ModelCapability = 'chat' | 'reasoning' | 'longContext' | 'vision' | 'fast' | 'toolCall' | 'thinking';
export interface ModelDescriptor {
  provider: string;
  modelId: string;
  capabilities: ModelCapability[];
  thinkingLevels?: string[];
  /**
   * 能力是登记过的（显式声明）还是兜底推断出来的。
   * 缺省视为已登记，保持既有调用方的语义不变。
   */
  capabilitiesRegistered?: boolean;
}
export interface ModelRequirement {
  requires: string[];
  prefers?: string[];
}

/**
 * 单个模型对某组能力需求的判定结果（含「缺哪几项」）。
 *
 * 硬要求（requires）与软偏好（prefers）分开报：前者缺了 compatible=false，
 * 后者缺了 compatible 依旧 true —— 偏好只影响「用起来好不好」，不影响「能不能用」。
 */
export interface ModelCompatibility {
  provider: string;
  modelId: string;
  compatible: boolean;
  /** 硬要求里该模型没有的能力项；未登记模型也会有值，但含义是「无法确认」。 */
  missing: ModelCapability[];
  /** 软偏好里该模型没有的能力项；不影响 compatible，只用来提示「换一个更好」。 */
  missingPreferred: ModelCapability[];
  /** false = 能力表里没有这个模型，结论来自兜底推断，不等于「已知不支持」。 */
  registered: boolean;
}
