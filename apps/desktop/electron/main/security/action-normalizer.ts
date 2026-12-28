import { randomUUID } from 'node:crypto';
import {
  dirnamePath,
  isAbsolutePath,
  pathKeyOf,
  resolvePath,
  hashPayload,
  classifyHighRiskSegment,
  resolveProtectedRootRiskClass,
  type ActionApprovalClass,
  type ApprovalPresentation,
  type CapabilityKind,
  type HardDenyReason,
  type HighRiskReason,
  type ProtectedRoot,
  type ResourceRef,
  type SecurityAction,
  type SecurityRisk,
  type ShellAuditMeta,
  type ShellSafetyInfo,
  type TaskGrant,
  type WorkspacePathProbe,
} from '@sparkii/approval';
import type { ExternalToolDefinition } from '@sparkii/connectors';
import { isPlatformReservedPath, type RuntimeActionRequest } from '@sparkii/agent-host';
import { classifyShellCommand, shellAuditCwdKey } from './shell-command-safety.js';

export interface NormalizedToolDescriptor {
  toolName: string;
  capability: CapabilityKind;
  /** Trusted classification of how permission must be obtained for this tool. */
  approvalClass: ActionApprovalClass;
  risk: SecurityRisk | ((args: Record<string, unknown>) => SecurityRisk);
  /** Path arguments selected by the trusted descriptor, never by Runtime metadata. */
  pathArgs?: string[];
  pathListArgs?: string[];
  pathListMaxItems?: number;
  /** Non-path resource arguments (connector targets) selected by the trusted descriptor. */
  resourceArgs?: string[];
  deferredTarget?: 'save-dialog';
  fixedResources?: ResourceRef[];
  resourceScope?: 'external' | 'plugin';
  bindMemoryForgetHits?: boolean;
  sessionMemoryExcluded?: boolean;
  presentation?: { summary: string; details?: string[]; previewLines?: string[] };
  processName?: string;
  externalEffect?: string;
  reason: string;
}

export interface ActionNormalizerOptions {
  descriptors: NormalizedToolDescriptor[];
  protectedRoots: ProtectedRoot[];
  probe: WorkspacePathProbe;
  /** Main-only provider; returns canonical trusted directories (case-insensitive compare via probe). */
  trustedDirs?: () => string[];
  now?: () => number;
  resolveMemoryForgetTargets?: (query: string) => Array<{ id: string; text: string }>;
  redactMemoryPreview?: (text: string) => string;
  containsValue?: (value: unknown) => boolean;
  recordPreviewDrop?: (info: { toolName: 'memory_forget'; droppedCount: number; reason: 'secret-after-redaction' }) => void;
}

export class ActionNormalizationError extends Error {
  constructor(
    public readonly code:
      | 'UNKNOWN_TOOL'
      | 'INVALID_TARGET'
      | 'PROBE_FAILED'
      | 'PRIVACY_REDACTED',
    message: string,
    public readonly ruleId?: string,
  ) {
    super(message);
  }
}

export const CATASTROPHIC_TARGET_RULE = 'platform.catastrophic-target';
export const HARD_DENY_POLICY_VERSION = 'hard-deny-v1';

export const DEFAULT_TOOL_DESCRIPTORS: NormalizedToolDescriptor[] = [
  {
    toolName: 'read',
    capability: 'fs.read',
    approvalClass: 'auto',
    risk: 'read',
    pathArgs: ['path'],
    reason: '读取工作区或已绑定输入',
  },
  {
    toolName: 'ls',
    capability: 'fs.read',
    approvalClass: 'auto',
    risk: 'read',
    pathArgs: ['path'],
    reason: '列出工作区或已绑定输入',
  },
  {
    toolName: 'grep',
    capability: 'fs.read',
    approvalClass: 'auto',
    risk: 'read',
    pathArgs: ['path'],
    reason: '搜索工作区或已绑定输入',
  },
  {
    toolName: 'find',
    capability: 'fs.read',
    approvalClass: 'auto',
    risk: 'read',
    pathArgs: ['path'],
    reason: '查找工作区或已绑定输入',
  },
  {
    toolName: 'write',
    capability: 'fs.write',
    approvalClass: 'auto',
    risk: 'write',
    pathArgs: ['path'],
    reason: '工作区内文件写入',
  },
  {
    toolName: 'edit',
    capability: 'fs.write',
    approvalClass: 'auto',
    risk: 'write',
    pathArgs: ['path'],
    reason: '工作区内文件修改',
  },
  {
    toolName: 'delete',
    capability: 'fs.write',
    approvalClass: 'auto',
    risk: 'write',
    pathArgs: ['path'],
    reason: '工作区内文件或目录删除',
  },
  {
    toolName: 'move',
    capability: 'fs.write',
    approvalClass: 'auto',
    risk: 'write',
    pathArgs: ['from', 'to'],
    reason: '工作区内文件移动或重命名',
  },
  {
    toolName: 'bash',
    capability: 'process.exec',
    approvalClass: 'shell',
    risk: 'write',
    processName: 'bash',
    externalEffect: 'local-process',
    reason: '以宿主 Git Bash 执行本地命令',
  },
  {
    toolName: 'report.export',
    capability: 'connector.invoke',
    approvalClass: 'human_required',
    risk: 'write',
    deferredTarget: 'save-dialog',
    sessionMemoryExcluded: true,
    externalEffect: 'connector',
    reason: '导出报告文件',
  },
];

export const PLATFORM_CONNECTOR_DESCRIPTORS: NormalizedToolDescriptor[] = [
  {
    toolName: 'document.read',
    capability: 'fs.read',
    approvalClass: 'auto',
    risk: 'read',
    pathListArgs: ['documents'],
    pathListMaxItems: 1,
    reason: '读取工作区/输入/信任目录/外部文档',
  },
  {
    toolName: 'knowledge.search',
    capability: 'connector.invoke',
    approvalClass: 'auto',
    risk: 'read',
    externalEffect: 'connector',
    resourceScope: 'external',
    reason: '检索知识库',
  },
  {
    toolName: 'knowledge.fetch_document',
    capability: 'connector.invoke',
    approvalClass: 'auto',
    risk: 'read',
    externalEffect: 'connector',
    resourceScope: 'external',
    reason: '读取知识库原文（内部缓存写入为平台受信）',
  },
];

export const PLATFORM_MEMORY_DESCRIPTORS: NormalizedToolDescriptor[] = [
  {
    toolName: 'memory_search',
    capability: 'memory.read',
    approvalClass: 'auto',
    risk: 'read',
    fixedResources: [{ kind: 'memory', value: 'memory', scope: 'external' }],
    reason: '检索平台记忆',
  },
  {
    toolName: 'memory_remember',
    capability: 'memory.write',
    approvalClass: 'auto',
    risk: 'write',
    fixedResources: [{ kind: 'memory', value: 'memory', scope: 'external' }],
    reason: '写入平台记忆',
  },
  {
    toolName: 'memory_forget',
    capability: 'memory.write',
    approvalClass: 'human_required',
    risk: 'high-risk',
    bindMemoryForgetHits: true,
    fixedResources: [{ kind: 'memory', value: 'memory', scope: 'external' }],
    reason: '删除平台记忆',
  },
];

function validateDescriptorResources(descriptors: readonly NormalizedToolDescriptor[]): void {
  for (const descriptor of descriptors) {
    for (const resource of descriptor.fixedResources ?? []) {
      if (resource.kind === 'memory' && (resource.value !== 'memory' || resource.scope !== 'external')) {
        throw new Error(`invalid fixed memory resource for ${descriptor.toolName}`);
      }
      if ((resource.kind === 'connector' || resource.kind === 'connector-target')
        && resource.scope !== 'external' && resource.scope !== 'plugin') {
        throw new Error(`invalid fixed connector resource for ${descriptor.toolName}`);
      }
    }
  }
}

export function mergeToolDescriptors(...groups: NormalizedToolDescriptor[][]): NormalizedToolDescriptor[] {
  const seen = new Set<string>();
  const out: NormalizedToolDescriptor[] = [];
  for (const group of groups) {
    for (const descriptor of group) {
      const key = descriptor.toolName.trim().toLowerCase();
      if (!key || seen.has(key)) throw new Error(`duplicate tool descriptor: ${descriptor.toolName}`);
      seen.add(key);
      validateDescriptorResources([descriptor]);
      out.push(descriptor);
    }
  }
  return out;
}

/**
 * Trusted descriptors for service-owned tools. They are produced before profile
 * policies are normalized so a profile may reference its own external tools
 * without loosening unknown-entry checks.
 */
export function externalToolDescriptors(
  definitions: readonly ExternalToolDefinition[],
): NormalizedToolDescriptor[] {
  const names = new Set(DEFAULT_TOOL_DESCRIPTORS.map((descriptor) => descriptor.toolName.toLowerCase()));
  return definitions.map((definition) => {
    const name = definition.name.trim();
    if (!name || names.has(name.toLowerCase())) {
      throw new Error(`invalid or duplicate external tool descriptor: ${definition.name}`);
    }
    names.add(name.toLowerCase());
    return {
      toolName: name,
      capability: 'connector.invoke',
      approvalClass: definition.sideEffect === 'read' ? 'auto' : 'human_required',
      risk: definition.sideEffect,
      resourceArgs: definition.resourceArgs,
      externalEffect: 'connector',
      resourceScope: definition.local ? 'plugin' : 'external',
      ...(definition.approval
        ? {
          presentation: {
            summary: definition.approval.summary,
            ...(definition.approval.details ? { details: definition.approval.details } : {}),
          },
        }
        : {}),
      reason: '外部服务工具',
    };
  });
}

function freezePayload(value: unknown): unknown {
  const clone = structuredClone(value);
  const deepFreeze = (entry: unknown): void => {
    if (!entry || typeof entry !== 'object' || Object.isFrozen(entry)) return;
    Object.freeze(entry);
    for (const child of Object.values(entry as Record<string, unknown>)) deepFreeze(child);
  };
  deepFreeze(clone);
  return clone;
}

function compact(text: string): string {
  const folded = text.replace(/\r\n|\r|\n/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(folded);
  return chars.length > 200 ? `${chars.slice(0, 199).join('')}…` : folded;
}

function isSameOrParent(left: string, right: string): boolean {
  const a = pathKeyOf(left);
  const b = pathKeyOf(right);
  return a === b || a === pathKeyOf(dirnamePath(b));
}

function isRootPath(canonical: string): boolean {
  return /^[a-z]:[\\/]*$/i.test(canonical) || canonical === '/' || canonical === '\\';
}

async function inspectProbe(
  probe: WorkspacePathProbe,
  target: string,
): Promise<Awaited<ReturnType<WorkspacePathProbe['inspect']>>> {
  try {
    return await probe.inspect(target);
  } catch (error) {
    throw new ActionNormalizationError(
      'PROBE_FAILED',
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function classifyPath(
  rawTarget: string,
  grant: TaskGrant,
  options: ActionNormalizerOptions,
  allowWorkspaceRoot = false,
): Promise<ResourceRef> {
  // 路径形态可能跟宿主平台不一致（win32 工作区 + POSIX 上的单测/CI）；
  // 用平台中立原语，不要直接用 `node:path` 的 isAbsolute/resolve。
  const absolute = isAbsolutePath(rawTarget)
    ? rawTarget
    : resolvePath(grant.workspaceRoot, rawTarget);
  const inspected = await inspectProbe(options.probe, absolute);
  const canonical = inspected.canonicalPath;
  const parent = await inspectProbe(options.probe, dirnamePath(canonical));

  // 1. 段名级凭据/配置模式：先于一切 scope，稍后保留 highRiskReason 不被 scope 洗掉。
  const segmentHighRisk = classifyHighRiskSegment(canonical);

  // 2. 硬拒绝：reparse → .sparkii → 硬链接别名 → 根/工作区根与父目录。
  let hardDenyReason: HardDenyReason | undefined;
  let alias = false;
  if (inspected.isReparsePoint || parent.isReparsePoint) {
    hardDenyReason = 'reparse';
  } else if (isPlatformReservedPath(canonical)) {
    hardDenyReason = 'reserved';
  } else if (
    inspected.exists === true
    && inspected.isDirectory === false
    && (inspected.linkCount ?? 0) > 1
  ) {
    hardDenyReason = 'alias';
    alias = true;
  } else if (isRootPath(canonical)) {
    hardDenyReason = 'root';
  } else if (isSameOrParent(canonical, grant.workspaceRoot)) {
    // 工作区是默认信任域：只读工具（ls/grep/find/read）可以列/读工作区根本身；
    // 工作区根的父目录、以及任何针对工作区根的 mutation，仍保持硬拒。
    const isWorkspaceRootItself = allowWorkspaceRoot
      && pathKeyOf(canonical) === pathKeyOf(grant.workspaceRoot);
    if (!isWorkspaceRootItself) hardDenyReason = 'root';
  }
  if (!hardDenyReason) {
    for (const root of options.protectedRoots) {
      if (
        resolveProtectedRootRiskClass(root) === 'deny'
        && await options.probe.isSameObject(root.path, canonical)
      ) {
        hardDenyReason = 'root';
        break;
      }
    }
  }
  if (hardDenyReason) {
    return {
      kind: 'path',
      value: canonical,
      identity: inspected.identity,
      parentIdentity: parent.identity,
      scope: 'critical',
      hardDenyReason,
      ...(alias ? { trustAnchor: true } : {}),
    };
  }

  // 3. TaskGrant 本体资源标记 scope。
  let scope: ResourceRef['scope'] = 'external';
  if (await options.probe.isSameOrDescendant(grant.workspaceRoot, canonical)) {
    scope = 'workspace';
  } else if (await options.probe.isSameOrDescendant(grant.scratchRoot, canonical)) {
    scope = 'scratch';
  } else {
    for (const input of grant.inputRoots) {
      if (await options.probe.isSameOrDescendant(input.path, canonical)) {
        scope = 'input';
        break;
      }
    }
  }

  // 4. 非本体资源：先判信任目录（仅作为 scope 标记，不能豁免高危）。
  if (scope === 'external' && options.trustedDirs) {
    for (const dir of options.trustedDirs()) {
      if (await options.probe.isSameOrDescendant(dir, canonical)) {
        scope = 'trusted';
        break;
      }
    }
  }

  // 5. 高危：段名模式优先；非本体资源再判高危根（scratch 位于 <dataDir> 内，仅豁免根高危）；
  //    信任目录内命中高危根时 scope 直接标 high-risk（不给 trusted allow）。
  //    不变量：workspace/input/scratch 本体资源跳过 high-risk 根扫描依赖准入时
  //    admitWorkspace/createTaskGrant 已拒绝任何落入 high-risk closure 根的根路径；
  //    凭据/配置段名模式已在第 1 步计算并始终保留。
  let highRiskReason: HighRiskReason | undefined = segmentHighRisk;
  if (
    !highRiskReason
    && scope !== 'workspace'
    && scope !== 'input'
    && scope !== 'scratch'
  ) {
    for (const root of options.protectedRoots) {
      if (resolveProtectedRootRiskClass(root) !== 'high-risk') continue;
      if (await options.probe.isSameOrDescendant(root.path, canonical)) {
        highRiskReason = root.highRiskCategory ?? 'app-data';
        break;
      }
    }
  }
  if (highRiskReason && (scope === 'trusted' || scope === 'external')) {
    scope = 'high-risk';
  }

  return {
    kind: 'path',
    value: canonical,
    identity: inspected.identity,
    parentIdentity: parent.identity,
    scope,
    ...(highRiskReason ? { highRiskReason } : {}),
  };
}

export interface ActionNormalizer {
  normalize(
    request: RuntimeActionRequest,
    grant: TaskGrant,
  ): Promise<SecurityAction>;
  authorizeRead(target: string, grant: TaskGrant): Promise<ResourceRef>;
  authorizeTarget(target: string, grant: TaskGrant): Promise<ResourceRef>;
}

export function createActionNormalizer(
  options: ActionNormalizerOptions,
): ActionNormalizer {
  const seen = new Set<string>();
  for (const descriptor of options.descriptors) {
    const key = descriptor.toolName.trim().toLowerCase();
    if (!key || seen.has(key)) throw new Error(`duplicate tool descriptor: ${descriptor.toolName}`);
    seen.add(key);
  }
  const descriptors = new Map(
    options.descriptors.map((descriptor) => [
      descriptor.toolName.toLowerCase(),
      descriptor,
    ]),
  );
  validateDescriptorResources(options.descriptors);
  const needsMemoryCallbacks = options.descriptors.some((descriptor) => descriptor.bindMemoryForgetHits === true);
  if (needsMemoryCallbacks && !(
    options.resolveMemoryForgetTargets && options.redactMemoryPreview && options.containsValue && options.recordPreviewDrop
  )) {
    throw new Error('memory_forget descriptor requires resolveMemoryForgetTargets, redactMemoryPreview, containsValue and recordPreviewDrop');
  }
  return {
    authorizeRead(target, grant) {
      return classifyPath(target, grant, options, true);
    },
    authorizeTarget(target, grant) {
      return classifyPath(target, grant, options);
    },
    async normalize(request, grant) {
      const descriptor = descriptors.get(request.toolName.toLowerCase());
      if (!descriptor) {
        throw new ActionNormalizationError(
          'UNKNOWN_TOOL',
          `unknown trusted tool: ${request.toolName}`,
        );
      }
      if (!request.requestId.trim()) {
        throw new ActionNormalizationError('INVALID_TARGET', 'requestId is required');
      }

      let args = request.args ?? {};
      let payload: unknown = args;
      const resources: ResourceRef[] = [];
      let presentation: ApprovalPresentation | undefined = descriptor.presentation
        ? {
          summary: descriptor.presentation.summary,
          ...(descriptor.presentation.details ? { details: [...descriptor.presentation.details] } : {}),
          ...(descriptor.presentation.previewLines ? { previewLines: [...descriptor.presentation.previewLines] } : {}),
        }
        : undefined;
      let noopReason: SecurityAction['noopReason'];
      let approvalClass = descriptor.approvalClass;
      let riskOverride: SecurityRisk | undefined;

      if (descriptor.deferredTarget === 'save-dialog') {
        resources.push(Object.freeze({ kind: 'connector', value: descriptor.toolName, scope: 'external' }));
        const { path: _stripped, ...rest } = args;
        args = rest;
        payload = args;
      } else {
        const readOnlyPaths = descriptor.capability === 'fs.read';
        for (const name of descriptor.pathArgs ?? []) {
          const value = args[name];
          if (typeof value !== 'string' || !value.trim()) {
            throw new ActionNormalizationError('INVALID_TARGET', `missing path argument: ${name}`);
          }
          resources.push(Object.freeze(await classifyPath(value, grant, options, readOnlyPaths)));
        }
        for (const name of descriptor.pathListArgs ?? []) {
          const value = args[name];
          if (!Array.isArray(value) || value.length === 0
            || value.some((item) => typeof item !== 'string' || !item.trim())) {
            throw new ActionNormalizationError('INVALID_TARGET', `invalid path list argument: ${name}`);
          }
          if (descriptor.pathListMaxItems !== undefined && value.length > descriptor.pathListMaxItems) {
            throw new ActionNormalizationError('INVALID_TARGET', `too many path list items: ${name}`);
          }
          for (const item of value) {
            resources.push(Object.freeze(await classifyPath(item as string, grant, options, readOnlyPaths)));
          }
        }
        for (const name of descriptor.resourceArgs ?? []) {
          const value = args[name];
          if (typeof value !== 'string' || !value.trim()) {
            throw new ActionNormalizationError('INVALID_TARGET', `missing resource argument: ${name}`);
          }
          resources.push(Object.freeze({
            kind: 'connector-target',
            value: `connector-target:${value.trim()}`,
            scope: descriptor.resourceScope ?? 'external',
          }));
        }
      }
      for (const fixed of descriptor.fixedResources ?? []) {
        resources.push(Object.freeze({ ...fixed }));
      }
      if (resources.length === 0 && descriptor.externalEffect === 'connector') {
        resources.push(Object.freeze({
          kind: 'connector',
          value: descriptor.toolName,
          scope: descriptor.resourceScope ?? 'external',
        }));
      }
      if (descriptor.bindMemoryForgetHits) {
        const query = String(args.query ?? args.text ?? '').trim();
        if (!query) throw new ActionNormalizationError('INVALID_TARGET', 'missing query argument: query');
        const hits = [...(options.resolveMemoryForgetTargets!(query))].sort((a, b) => a.id.localeCompare(b.id));
        if (hits.length === 0) {
          approvalClass = 'auto';
          riskOverride = 'read';
          noopReason = 'memory-forget-empty';
          payload = Object.freeze({ query, hitIds: [], hitDigest: '' });
        } else {
          const hitDigest = hashPayload(hits.map((hit) => ({ id: hit.id, textSha256: hashPayload(hit.text) })));
          const previewLines: string[] = [];
          let droppedCount = 0;
          for (const hit of hits) {
            const line = compact(options.redactMemoryPreview!(`- ${hit.id} ${hit.text}`));
            if (options.containsValue!(line)) {
              droppedCount += 1;
              continue;
            }
            previewLines.push(line);
          }
          if (droppedCount > 0) {
            options.recordPreviewDrop!({ toolName: 'memory_forget', droppedCount, reason: 'secret-after-redaction' });
          }
          if (previewLines.length === 0) {
            throw new ActionNormalizationError('PRIVACY_REDACTED', 'memory preview all redacted', 'privacy.redacted');
          }
          payload = Object.freeze({ query, hitIds: hits.map((hit) => hit.id), hitDigest });
          presentation = {
            summary: `删除 ${hits.length} 条记忆`,
            ...(presentation?.details ? { details: presentation.details } : {}),
            previewLines: previewLines.slice(0, 5),
          };
        }
      }
      let hardDenyRule: string | undefined;
      let shellSafety: ShellSafetyInfo | undefined;
      let shellMeta: ShellAuditMeta | undefined;
      if (descriptor.capability === 'process.exec') {
        const command = String(args.command ?? '');
        const classification = await classifyShellCommand(command, {
          cwd: grant.workspaceRoot,
          probe: options.probe,
          inspectPath: async (absolutePath) => {
            try {
              const resource = await classifyPath(absolutePath, grant, options);
              return {
                hardDeny: resource.scope === 'critical' || resource.hardDenyReason !== undefined,
                highRisk: resource.highRiskReason !== undefined || resource.scope === 'high-risk',
                safeRead: resource.scope === 'workspace' || resource.scope === 'trusted',
              };
            } catch {
              return { hardDeny: true, highRisk: false, safeRead: false };
            }
          },
        });
        approvalClass = classification.approvalClass;
        riskOverride = classification.risk;
        hardDenyRule = classification.hardDenyRule;
        shellSafety = {
          tier: classification.tier,
          reason: classification.reason,
          sessionEligible: classification.sessionEligible,
        };
        shellMeta = {
          commandSha256: classification.commandSha256,
          commandLength: classification.commandLength,
          cwdKey: shellAuditCwdKey(grant.workspaceRoot),
        };
        resources.push(Object.freeze({
          kind: 'process',
          value: descriptor.processName ?? descriptor.toolName,
          identity: `${descriptor.processName ?? descriptor.toolName}:host`,
          scope: 'workspace',
        }));
      }

      const baseRisk = typeof descriptor.risk === 'function'
        ? descriptor.risk(args)
        : descriptor.risk;
      const derivedRisk: SecurityRisk = resources.some(
        (resource) => resource.highRiskReason !== undefined
          || resource.scope === 'high-risk',
      ) ? 'high-risk' : baseRisk;
      const frozenPayload = freezePayload(payload);
      return {
        id: randomUUID(),
        subjectId: grant.actorId,
        taskId: grant.taskId,
        sessionId: grant.sessionId,
        agentId: grant.agentId,
        profileId: grant.profileId,
        toolName: descriptor.toolName,
        capability: descriptor.capability,
        approvalClass,
        resources,
        payload: frozenPayload,
        payloadHash: hashPayload(frozenPayload),
        risk: riskOverride ?? derivedRisk,
        reason: descriptor.reason,
        ...(descriptor.externalEffect
          ? { externalEffect: descriptor.externalEffect }
          : {}),
        ...(hardDenyRule ? { hardDenyRule } : {}),
        ...(shellSafety ? { shellSafety } : {}),
        ...(shellMeta ? { shellMeta } : {}),
        ...(presentation ? { presentation } : {}),
        ...(noopReason ? { noopReason } : {}),
        ...(descriptor.sessionMemoryExcluded ? { sessionMemoryExcluded: true } : {}),
      };
    },
  };
}
