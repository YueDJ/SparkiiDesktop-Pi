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

export function findCompatibleModels(
  models: ModelDescriptor[],
  requirement: ModelRequirement,
): ModelDescriptor[] {
  return models.filter((model) => missingCapabilities(model, requirement).length === 0);
}

function missingCapabilities(
  model: ModelDescriptor,
  requirement: ModelRequirement,
): ModelCapability[] {
  return (requirement.requires as ModelCapability[]).filter(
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
