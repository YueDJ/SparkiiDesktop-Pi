import { join } from 'node:path';
import type { SessionSaddle } from '@sparkii/agent-host';
import type { ExternalToolDefinition } from '@sparkii/connectors';
import type { ProfileRuntime } from './runtime.js';
import type { AgentRuntime } from './agent-registry.js';
import { P0B_UNIFIED_TOOL_NAMES } from './security/p0b-rollout.js';

const MEMORY_TOOLS = ['memory_remember', 'memory_forget', 'memory_search'];

export function buildProfileSaddle(
  pr: ProfileRuntime,
  cwd: string,
  workspaceRoot?: string,
  model?: { provider: string; modelId: string },
  thinkingLevel?: string | null,
  memoryBlock?: string,
  withMemoryTools = false,
  extraTools?: ExternalToolDefinition[],
): SessionSaddle {
  return {
    tools: withMemoryTools ? [...pr.profile.agent.tools, ...MEMORY_TOOLS] : pr.profile.agent.tools,
    ...(extraTools?.length ? { extraTools } : {}),
    skillsDir: join(pr.dir, 'agent', 'skills'),
    cwd,
    systemPrompt: memoryBlock
      ? `${pr.profile.agent.prompts.system}\n\n${memoryBlock}`
      : pr.profile.agent.prompts.system,
    workspaceRoot,
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    unifiedTools: [...P0B_UNIFIED_TOOL_NAMES],
  };
}

export function buildAgentSaddle(
  agent: AgentRuntime,
  cwd: string,
  workspaceRoot?: string,
  model?: { provider: string; modelId: string },
  thinkingLevel?: string | null,
  memoryBlock?: string,
  withMemoryTools = false,
  extraTools?: ExternalToolDefinition[],
): SessionSaddle {
  return {
    tools: withMemoryTools ? [...agent.tools, ...MEMORY_TOOLS] : agent.tools,
    ...(extraTools?.length ? { extraTools } : {}),
    skillsDir: agent.skillsDir,
    cwd,
    systemPrompt: memoryBlock
      ? `${agent.systemPrompt}\n\n${memoryBlock}`
      : agent.systemPrompt,
    workspaceRoot,
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    unifiedTools: [...P0B_UNIFIED_TOOL_NAMES],
  };
}
