/**
 * 硬要求 / 软偏好的分档防漂测试。
 *
 * 真机事故：reasoning 被写进 `requires`，于是非推理模型（deepseek-flash）被判成
 * 「不满足能力要求」。可它其实能写标书 —— 只是漏条、自相矛盾更多。把「用起来好不好」
 * 混进「能不能用」，代价是该能用的模型被挡在门外。
 *
 * 所以这里钉死两件事：
 *   1. 六个智能体的 requires 只留真·门槛（chat / toolCall），reasoning、vision 一律
 *     进 prefers；
 *   2. 用真实的 `loadProfile` 读真实的 manifest，别只测一份手抄的假 manifest。
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadProfile } from '@sparkii/config';

const AGENTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'agents');

const EXPECTED: Record<string, { requires: string[]; prefers: string[] }> = {
  // 标书写作全靠工具：读招标文件、写 requirements.json、写章节。
  'bid-writing': { requires: ['chat', 'toolCall'], prefers: ['reasoning'] },
  // 合同审查要读合同正文并写审查报告；扫描件才需要看图，属于体验档位。
  'contract-review': { requires: ['chat', 'toolCall'], prefers: ['reasoning', 'vision'] },
  // 通用助手：chat + 工具是底线，编码任务另有 pro 档（modelRouting.coding）。
  general: { requires: ['chat', 'toolCall'], prefers: ['reasoning'] },
  // 知识问答靠 knowledge.search 取原文，问题在于归纳质量而非能不能取。
  'knowledge-qa': { requires: ['chat', 'toolCall'], prefers: ['reasoning'] },
  // 采购文件审查与合同审查同构：文档读进来，再出结论。
  'procurement-review': { requires: ['chat', 'toolCall'], prefers: ['reasoning', 'vision'] },
  // 招标雷达：搜索/认领/跟进全是工具调用，推理只影响分析质量。
  'tender-radar': { requires: ['chat', 'toolCall'], prefers: ['reasoning'] },
};

describe('六个智能体的模型能力要求分了硬/软两档', () => {
  it.each(Object.entries(EXPECTED))('%s 的 requires / prefers', async (agentId, expected) => {
    const profile = await loadProfile(join(AGENTS, agentId), { allowUnsigned: true });
    const requirements = profile.manifest.modelRequirements;
    expect(requirements?.requires).toEqual(expected.requires);
    expect(requirements?.prefers).toEqual(expected.prefers);
  });

  it('没有任何智能体把 reasoning / vision 当硬门槛', async () => {
    for (const agentId of Object.keys(EXPECTED)) {
      const profile = await loadProfile(join(AGENTS, agentId), { allowUnsigned: true });
      const requires = profile.manifest.modelRequirements?.requires ?? [];
      // 这一条就是事故本身：非推理模型必须还能被选上。
      expect(requires, agentId).not.toContain('reasoning');
      expect(requires, agentId).not.toContain('vision');
    }
  });
});
