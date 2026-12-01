import { describe, expect, it } from 'vitest';
import { explainModelCompatibility, findCompatibleModels, recommendModel } from '../src/router.js';
import type { ModelDescriptor } from '../src/types.js';

const models: ModelDescriptor[] = [
  { provider: 'deepseek', modelId: 'pro', capabilities: ['chat', 'reasoning'] },
  { provider: 'deepseek', modelId: 'flash', capabilities: ['chat', 'fast'] },
];

describe('capability model selection', () => {
  it('filters models by required capabilities', () => {
    const result = findCompatibleModels(models, { requires: ['reasoning'] });
    expect(result.map((model) => model.modelId)).toEqual(['pro']);
  });

  it('recommends default when compatible', () => {
    const result = recommendModel(models, { requires: ['chat'] }, 'deepseek/flash');
    expect(result?.modelId).toBe('flash');
  });

  it('falls back to first compatible model when preferred is incompatible', () => {
    const result = recommendModel(models, { requires: ['reasoning'] }, 'deepseek/flash');
    expect(result?.modelId).toBe('pro');
  });

  it('names the missing capability for a registered model', () => {
    const [status] = explainModelCompatibility(
      [{ provider: 'deepseek', modelId: 'vision-only', capabilities: ['chat', 'vision'] }],
      { requires: ['chat', 'reasoning', 'toolCall'] },
    );
    expect(status.compatible).toBe(false);
    expect(status.missing).toEqual(['reasoning', 'toolCall']);
    expect(status.registered).toBe(true);
  });

  it('marks an unregistered model as unknown instead of unsupported', () => {
    const [status] = explainModelCompatibility(
      [{ provider: 'deepseek', modelId: 'brand-new', capabilities: ['chat'], capabilitiesRegistered: false }],
      { requires: ['chat', 'reasoning'] },
    );
    expect(status.compatible).toBe(false);
    expect(status.missing).toEqual(['reasoning']);
    expect(status.registered).toBe(false);
  });

  it('reports no missing capability when everything is supported', () => {
    const [status] = explainModelCompatibility(
      [{ provider: 'deepseek', modelId: 'pro', capabilities: ['chat', 'reasoning', 'toolCall'] }],
      { requires: ['chat', 'reasoning', 'toolCall'] },
    );
    expect(status.compatible).toBe(true);
    expect(status.missing).toEqual([]);
    expect(status.registered).toBe(true);
  });

  it('reports missing preferences separately without making the model incompatible', () => {
    const [status] = explainModelCompatibility(
      [{ provider: 'deepseek', modelId: 'flash', capabilities: ['chat', 'toolCall'] }],
      { requires: ['chat', 'toolCall'], prefers: ['reasoning'] },
    );
    expect(status.compatible).toBe(true);
    expect(status.missing).toEqual([]);
    expect(status.missingPreferred).toEqual(['reasoning']);
  });
});

/**
 * 分级口径：requires 是门槛（必须满足），prefers 是档位（只排序，绝不过滤）。
 *
 * 反例就是这次的真机问题：把 reasoning 写进 requires，非推理模型直接消失，
 * 用户被挡在门外；写进 prefers 才是「能用，但换一个更好」。
 */
describe('prefers only orders among equals', () => {
  const mixed: ModelDescriptor[] = [
    { provider: 'deepseek', modelId: 'flash', capabilities: ['chat', 'toolCall'] },
    { provider: 'deepseek', modelId: 'pro', capabilities: ['chat', 'toolCall', 'reasoning'] },
  ];

  it('keeps every hard-compatible model even when it lacks a preference', () => {
    const result = findCompatibleModels(mixed, { requires: ['chat', 'toolCall'], prefers: ['reasoning'] });
    // 软偏好不是门槛：不满足偏好的模型还在列表里，只是排在后面。
    expect(result.map((model) => model.modelId)).toEqual(['pro', 'flash']);
  });

  it('still filters out models that miss a hard requirement', () => {
    const result = findCompatibleModels(
      [
        { provider: 'deepseek', modelId: 'chat-only', capabilities: ['chat'] },
        { provider: 'deepseek', modelId: 'pro', capabilities: ['chat', 'toolCall'] },
      ],
      { requires: ['chat', 'toolCall'], prefers: ['reasoning'] },
    );
    expect(result.map((model) => model.modelId)).toEqual(['pro']);
  });

  it('recommends the preference-satisfying model over the first compatible one', () => {
    const result = recommendModel(mixed, { requires: ['chat', 'toolCall'], prefers: ['reasoning'] });
    expect(result?.modelId).toBe('pro');
  });

  it('keeps an explicit user choice above the preference order', () => {
    const result = recommendModel(
      mixed,
      { requires: ['chat', 'toolCall'], prefers: ['reasoning'] },
      'deepseek/flash',
    );
    expect(result?.modelId).toBe('flash');
  });
});
