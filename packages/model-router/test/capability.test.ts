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
});
