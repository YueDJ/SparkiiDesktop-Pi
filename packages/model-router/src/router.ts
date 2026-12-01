import type { ModelCapability, ModelCompatibility, ModelDescriptor, ModelRequirement, ModelTask, ModelTarget } from './types.js';

export function normalizeRouting(raw: Record<string, ModelTarget[]>): Record<ModelTask, ModelTarget[]> {
  const out = { default: raw.default ?? [], chat: [], extract: [], report: [], coding: [], title: [], memory: [] } as Record<ModelTask, ModelTarget[]>;
  for (const key of ['chat', 'extract', 'report', 'coding', 'title', 'memory'] as const) {
    out[key] = raw[key] ?? out.default;
  }
  return out;
}

export class ModelRouter {
  constructor(private routing: Record<ModelTask, ModelTarget[]>) {}
  resolve(task: ModelTask, available: (t: ModelTarget) => boolean = () => true): ModelTarget | null {
    const chain = this.routing[task] ?? this.routing.default;
    return chain.find(available) ?? null;
  }
}

/**
 * 能满足硬要求的模型；同等可选里，满足软偏好的排在前面。
 *
 * 分级口径：requires 是门槛（缺了就不能用，必须过滤掉），prefers 是档位
 * （缺了还能用，只是质量打折）。所以 prefers 只做稳定排序、绝不过滤 ——
 * 否则「没有推理能力的模型」会从列表里消失，等于把软偏好偷偷升级成硬门槛。
 */
export function findCompatibleModels(
  models: ModelDescriptor[],
  requirement: ModelRequirement,
): ModelDescriptor[] {
  const compatible = models.filter(
    (model) => missingFrom(model, requirement.requires).length === 0,
  );
  const prefers = requirement.prefers ?? [];
  if (prefers.length === 0) return compatible;
  return [
    ...compatible.filter((model) => missingFrom(model, prefers).length === 0),
    ...compatible.filter((model) => missingFrom(model, prefers).length > 0),
  ];
}

function missingCapabilities(
  model: ModelDescriptor,
  requirement: ModelRequirement,
): ModelCapability[] {
  return missingFrom(model, requirement.requires);
}

function missingFrom(model: ModelDescriptor, capabilities: string[]): ModelCapability[] {
  return (capabilities as ModelCapability[]).filter(
    (capability) => !model.capabilities.includes(capability),
  );
}

/**
 * 逐个模型给出判定结果，并保留「缺哪几项」与「能力是否登记过」。
 *
 * 未登记（模型不在能力表里、能力由兜底推断）与已知不支持必须分开：
 * 前者只能说「无法确认」，不能当成「该模型不支持」。
 */
export function explainModelCompatibility(
  models: ModelDescriptor[],
  requirement: ModelRequirement,
): ModelCompatibility[] {
  return models.map((model) => {
    const missing = missingCapabilities(model, requirement);
    return {
      provider: model.provider,
      modelId: model.modelId,
      compatible: missing.length === 0,
      missing,
      // 软偏好缺哪几项：界面据此出一行「能用，但换一个更好」的轻提示。
      missingPreferred: missingFrom(model, requirement.prefers ?? []),
      registered: model.capabilitiesRegistered !== false,
    };
  });
}

export function recommendModel(
  models: ModelDescriptor[],
  requirement: ModelRequirement,
  preferredKey?: string | null,
): ModelDescriptor | null {
  if (preferredKey) {
    const preferred = models.find(
      (model) => `${model.provider}/${model.modelId}` === preferredKey,
    );
    if (preferred && missingCapabilities(preferred, requirement).length === 0) {
      return preferred;
    }
  }
  return findCompatibleModels(models, requirement)[0] ?? null;
}
