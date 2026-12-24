import {
  lstat,
  mkdir,
  rename,
  rm,
} from 'node:fs/promises';
import {
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';
import {
  hashPayload,
  type ExecutionAuthorization,
  type ResourceRef,
  type SecurityAction,
  type TaskGrant,
  type WorkspacePathInfo,
  type WorkspacePathProbe,
} from '@sparkii/approval';
import { isPlatformReservedPath } from '@sparkii/agent-host';
import { atomicWriteText } from './atomic-file.js';
import { backupExistingFile } from './workspace-backup.js';
import {
  collectWorkspaceTree,
  WorkspaceTreeFenceError,
} from './workspace-tree-fence.js';

export type WorkspaceExecutionCode =
  | 'UNSUPPORTED_TOOL'
  | 'SCOPE_DENIED'
  | 'DENIED'
  | 'CRITICAL_TARGET'
  | 'TRUST_ANCHOR'
  | 'HIGH_RISK_UNAPPROVED'
  | 'AUTHORIZATION_INVALID'
  | 'TARGET_CHANGED'
  | 'PAYLOAD_CHANGED'
  | 'PARENT_CHANGED'
  | 'REPARSE_POINT'
  | 'HARDLINK_ALIAS'
  | 'TARGET_INVALID'
  | 'WORKSPACE_CHANGED'
  | 'BACKUP_FAILED'
  | 'ATOMIC_WRITE_FAILED'
  | 'IO_FAILED';

export class WorkspaceExecutionError extends Error {
  constructor(
    public readonly code: WorkspaceExecutionCode,
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceExecutionError';
  }
}

export interface WorkspaceChange {
  path: string;
  kind: 'created' | 'modified' | 'deleted' | 'moved';
  to?: string;
}

export interface WorkspaceExecutionResult {
  path: string;
  changes: WorkspaceChange[];
  backupPath?: string;
}

export interface WorkspaceExecutor {
  execute(
    action: SecurityAction,
    grant: TaskGrant,
    auth: ExecutionAuthorization,
  ): Promise<WorkspaceExecutionResult>;
  ensureWorkspace(grant: TaskGrant): Promise<WorkspacePathInfo>;
  liveWorkspaceIdentity(taskId: string): string | undefined;
}

function pathKey(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function equalPath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}

function isInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === ''
    || (!rel.startsWith('..') && !isAbsolute(rel));
}

function resourceFor(action: SecurityAction, index: number): ResourceRef {
  const resource = action.resources[index];
  if (!resource || resource.kind !== 'path') {
    throw new WorkspaceExecutionError(
      'TARGET_INVALID',
      `missing trusted path resource ${index}`,
    );
  }
  return resource;
}

export function createWorkspaceExecutor(opts: {
  probe: WorkspacePathProbe;
  dataDir: string;
  trustedDirs?: () => string[];
  trustAnchors?: string[];
}): WorkspaceExecutor {
  const liveWorkspaceIdentity = new Map<string, string>();
  const trustedDirs = opts.trustedDirs ?? (() => []);

  const inspect = async (path: string): Promise<WorkspacePathInfo> => {
    try {
      return await opts.probe.inspect(path);
    } catch (error) {
      throw new WorkspaceExecutionError(
        'TARGET_INVALID',
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  const assertNoReparseAncestors = async (
    target: string,
    stopRoot?: string,
  ): Promise<void> => {
    let current = resolve(target);
    for (;;) {
      const info = await inspect(current);
      if (info.isReparsePoint) {
        throw new WorkspaceExecutionError(
          'REPARSE_POINT',
          `path component is a reparse point: ${current}`,
        );
      }
      if (stopRoot && equalPath(current, stopRoot)) break;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  };

  const verifyResource = async (
    action: SecurityAction,
    grant: TaskGrant,
    resource: ResourceRef,
    auth: ExecutionAuthorization,
  ): Promise<WorkspacePathInfo> => {
    if (resource.scope === 'critical' || resource.hardDenyReason !== undefined) {
      throw new WorkspaceExecutionError(
        'CRITICAL_TARGET',
        `workspace mutation is not allowed for ${resource.scope}`,
      );
    }
    if (resource.trustAnchor) {
      throw new WorkspaceExecutionError(
        'TRUST_ANCHOR',
        'workspace mutation target is a protected alias',
      );
    }
    if (resource.scope === 'input') {
      throw new WorkspaceExecutionError('SCOPE_DENIED', 'input resources are read-only');
    }
    const highRisk = resource.scope === 'high-risk' || resource.highRiskReason !== undefined;
    if (highRisk && auth.approvedHighRisk !== true) {
      throw new WorkspaceExecutionError(
        'HIGH_RISK_UNAPPROVED',
        'high-risk target requires approved execution authorization',
      );
    }
    if (!['workspace', 'scratch', 'trusted', 'external', 'high-risk'].includes(resource.scope)) {
      throw new WorkspaceExecutionError('SCOPE_DENIED', `scope ${resource.scope} is not writable`);
    }

    const inspected = await inspect(resource.value);
    if (isPlatformReservedPath(inspected.canonicalPath)) {
      throw new WorkspaceExecutionError('DENIED', '.sparkii 是平台保留目录');
    }
    const trustedRoot = resource.scope === 'trusted'
      ? trustedDirs().find((dir) => isInside(dir, inspected.canonicalPath))
      : undefined;
    if (resource.scope === 'trusted' && !trustedRoot) {
      throw new WorkspaceExecutionError(
        'SCOPE_DENIED',
        'target is no longer inside a trusted directory',
      );
    }
    const stopRoot = resource.scope === 'workspace'
      ? grant.workspaceRoot
      : resource.scope === 'scratch'
        ? grant.scratchRoot
        : resource.scope === 'trusted'
          ? trustedRoot
          : undefined;
    await assertNoReparseAncestors(inspected.canonicalPath, stopRoot);
    if (inspected.exists) {
      const current = await lstat(inspected.canonicalPath, { bigint: true });
      if (!current.isDirectory() && current.nlink > 1n) {
        throw new WorkspaceExecutionError(
          'HARDLINK_ALIAS',
          'workspace file has multiple hard links and cannot be mutated safely',
        );
      }
    }
    if (inspected.isReparsePoint) {
      throw new WorkspaceExecutionError(
        'REPARSE_POINT',
        'workspace mutation target is a reparse point',
      );
    }
    if (resource.scope === 'workspace' && !isInside(grant.workspaceRoot, inspected.canonicalPath)) {
      throw new WorkspaceExecutionError('SCOPE_DENIED', 'target escaped the current workspace');
    }
    if (resource.scope === 'scratch' && !isInside(grant.scratchRoot, inspected.canonicalPath)) {
      throw new WorkspaceExecutionError('SCOPE_DENIED', 'target escaped the task scratch root');
    }
    if (trustedDirs().some((dir) => equalPath(dir, inspected.canonicalPath))) {
      throw new WorkspaceExecutionError(
        'CRITICAL_TARGET',
        'a trusted directory root cannot be replaced',
      );
    }
    if (resource.identity && resource.identity !== inspected.identity) {
      throw new WorkspaceExecutionError(
        'TARGET_CHANGED',
        'target identity changed after normalization',
      );
    }
    const parent = await inspect(dirname(inspected.canonicalPath));
    if (resource.parentIdentity && resource.parentIdentity !== parent.identity) {
      throw new WorkspaceExecutionError(
        'PARENT_CHANGED',
        'target parent identity changed after normalization',
      );
    }
    if (
      equalPath(inspected.canonicalPath, grant.workspaceRoot)
      || equalPath(inspected.canonicalPath, dirname(grant.workspaceRoot))
    ) {
      throw new WorkspaceExecutionError(
        'CRITICAL_TARGET',
        'the workspace root or its parent cannot be replaced',
      );
    }
    return inspected;
  };

  const verifyWorkspaceRoot = async (grant: TaskGrant): Promise<WorkspacePathInfo> => {
    const root = await inspect(grant.workspaceRoot);
    const expected = liveWorkspaceIdentity.get(grant.taskId)
      ?? grant.workspaceIdentity;
    if (root.identity !== expected) {
      throw new WorkspaceExecutionError(
        'WORKSPACE_CHANGED',
        'workspace root identity changed after Task Grant creation',
      );
    }
    if (root.isReparsePoint) {
      throw new WorkspaceExecutionError(
        'REPARSE_POINT',
        'workspace root became a reparse point',
      );
    }
    return root;
  };

  const ensureRoot = async (
    grant: TaskGrant,
    scope: ResourceRef['scope'],
  ): Promise<string> => {
    const root = scope === 'scratch' ? grant.scratchRoot : grant.workspaceRoot;
    const inspected = await inspect(root);
    if (inspected.isReparsePoint) {
      throw new WorkspaceExecutionError(
        'REPARSE_POINT',
        `${scope} root is a reparse point`,
      );
    }
    if (!inspected.exists) {
      if (scope === 'workspace') await verifyWorkspaceRoot(grant);
      await mkdir(root, { recursive: true });
      const created = await inspect(root);
      if (scope === 'workspace') {
        liveWorkspaceIdentity.set(grant.taskId, created.identity);
      }
    }
    return root;
  };

  const ensureDirectoryChain = async (
    root: string,
    targetDirectory: string,
  ): Promise<void> => {
    if (!isInside(root, targetDirectory)) {
      throw new WorkspaceExecutionError('SCOPE_DENIED', 'directory escaped its root');
    }
    const rel = relative(resolve(root), resolve(targetDirectory));
    let current = resolve(root);
    for (const segment of rel.split(/[\\/]+/).filter(Boolean)) {
      current = join(current, segment);
      const probed = await inspect(current);
      if (probed.isReparsePoint) {
        throw new WorkspaceExecutionError(
          'REPARSE_POINT',
          `workspace path component is a reparse point: ${current}`,
        );
      }
      let info;
      try {
        info = await lstat(current, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await mkdir(current);
        info = await lstat(current, { bigint: true });
      }
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new WorkspaceExecutionError(
          info.isSymbolicLink() ? 'REPARSE_POINT' : 'TARGET_INVALID',
          `workspace path component is not a real directory: ${current}`,
        );
      }
    }
  };

  const ensureAuthorizedDirectory = async (
    targetDir: string,
    boundaryRoot?: string,
  ): Promise<void> => {
    const targetInfo = await inspect(targetDir);
    let anchor = targetInfo.nearestExistingAncestor;
    let anchorInfo = await inspect(anchor);
    if (!anchorInfo.exists || !anchorInfo.isDirectory) {
      let cursor = resolve(targetDir);
      for (;;) {
        const parent = dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
        const candidate = await inspect(cursor).catch(() => undefined);
        if (candidate?.exists && candidate.isDirectory) {
          anchor = candidate.canonicalPath;
          anchorInfo = candidate;
          break;
        }
      }
    }
    if (anchorInfo.isReparsePoint || !anchorInfo.isDirectory) {
      throw new WorkspaceExecutionError(
        'REPARSE_POINT',
        'authorized ancestor is not a real directory',
      );
    }
    if (boundaryRoot && !isInside(boundaryRoot, anchor)) {
      throw new WorkspaceExecutionError(
        'SCOPE_DENIED',
        'directory chain escaped its trusted boundary',
      );
    }
    if (targetInfo.exists) return;
    const rel = relative(resolve(anchor), resolve(targetDir));
    let current = resolve(anchor);
    for (const segment of rel.split(/[\\/]+/).filter(Boolean)) {
      current = join(current, segment);
      try {
        await mkdir(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new WorkspaceExecutionError(
            'IO_FAILED',
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      const info = await lstat(current, { bigint: true });
      const probed = await inspect(current);
      if (!info.isDirectory() || info.isSymbolicLink() || probed.isReparsePoint) {
        throw new WorkspaceExecutionError(
          probed.isReparsePoint || info.isSymbolicLink() ? 'REPARSE_POINT' : 'TARGET_INVALID',
          `authorized directory segment is not a real directory: ${current}`,
        );
      }
    }
  };

  const collectTree = async (target: string): Promise<string[]> => {
    try {
      return await collectWorkspaceTree(
        target,
        async (path) => (await inspect(path)).isReparsePoint,
      );
    } catch (error) {
      if (error instanceof WorkspaceTreeFenceError) {
        throw new WorkspaceExecutionError(error.code, error.message);
      }
      throw error;
    }
  };

  return {
    liveWorkspaceIdentity: (taskId) => liveWorkspaceIdentity.get(taskId),
    async ensureWorkspace(grant) {
      await ensureRoot(grant, 'workspace');
      return inspect(grant.workspaceRoot);
    },
    async execute(action, grant, auth) {
      if (action.capability !== 'fs.write') {
        throw new WorkspaceExecutionError(
          'UNSUPPORTED_TOOL',
          `workspace executor cannot perform ${action.capability}`,
        );
      }
      if (!auth || auth.actionId !== action.id || auth.approvedPayloadHash !== action.payloadHash) {
        throw new WorkspaceExecutionError(
          'AUTHORIZATION_INVALID',
          'execution authorization does not match this action',
        );
      }
      if (hashPayload(action.payload) !== action.payloadHash) {
        throw new WorkspaceExecutionError(
          'PAYLOAD_CHANGED',
          'action payload changed after normalization',
        );
      }
      await verifyWorkspaceRoot(grant);

      if (action.toolName === 'write' || action.toolName === 'edit') {
        const resource = resourceFor(action, 0);
        const target = await verifyResource(action, grant, resource, auth);
        if (resource.scope === 'workspace' || resource.scope === 'scratch') {
          const baseRoot = await ensureRoot(grant, resource.scope);
          await ensureDirectoryChain(baseRoot, dirname(target.canonicalPath));
        } else {
          const trustedRoot = resource.scope === 'trusted'
            ? trustedDirs().find((dir) => isInside(dir, target.canonicalPath))
            : undefined;
          await ensureAuthorizedDirectory(dirname(target.canonicalPath), trustedRoot);
        }
        const content = String((action.payload as Record<string, unknown>)?.content ?? '');
        let backupPath: string | undefined;
        const kind = await atomicWriteText(target.canonicalPath, content, {
          mustExist: action.toolName === 'edit',
          beforeRename: async () => {
            const backup = await backupExistingFile({
              dataDir: opts.dataDir,
              sessionId: action.sessionId,
              actionId: action.id,
              canonicalPath: target.canonicalPath,
            });
            backupPath = backup?.backupPath;
          },
        }).catch((error: unknown) => {
          const code = (error as { code?: string } | undefined)?.code;
          if (code === 'BACKUP_FAILED') {
            throw new WorkspaceExecutionError(
              'BACKUP_FAILED',
              error instanceof Error ? error.message : String(error),
            );
          }
          if (code === 'ATOMIC_WRITE_FAILED' || code === 'IO_FAILED') {
            throw new WorkspaceExecutionError(
              code,
              error instanceof Error ? error.message : String(error),
            );
          }
          throw new WorkspaceExecutionError(
            'IO_FAILED',
            error instanceof Error ? error.message : String(error),
          );
        });
        return {
          path: target.canonicalPath,
          changes: [{ path: target.canonicalPath, kind }],
          ...(backupPath ? { backupPath } : {}),
        };
      }

      if (action.toolName === 'delete') {
        const resource = resourceFor(action, 0);
        const target = await verifyResource(action, grant, resource, auth);
        if (!target.exists) {
          throw new WorkspaceExecutionError('TARGET_INVALID', 'delete target does not exist');
        }
        const deleted = await collectTree(target.canonicalPath);
        const current = await inspect(target.canonicalPath);
        if (current.identity !== target.identity) {
          throw new WorkspaceExecutionError(
            'TARGET_CHANGED',
            'delete target changed immediately before removal',
          );
        }
        try {
          await rm(target.canonicalPath, { recursive: true, force: false });
        } catch (error) {
          throw new WorkspaceExecutionError(
            'IO_FAILED',
            error instanceof Error ? error.message : String(error),
          );
        }
        return {
          path: target.canonicalPath,
          changes: deleted.map((path) => ({ path, kind: 'deleted' as const })),
        };
      }

      if (action.toolName === 'move') {
        const sourceResource = resourceFor(action, 0);
        const destinationResource = resourceFor(action, 1);
        const source = await verifyResource(action, grant, sourceResource, auth);
        const destination = await verifyResource(action, grant, destinationResource, auth);
        if (!source.exists) {
          throw new WorkspaceExecutionError('TARGET_INVALID', 'move source does not exist');
        }
        if (destination.exists) {
          throw new WorkspaceExecutionError(
            'TARGET_INVALID',
            'move destination already exists',
          );
        }
        await collectTree(source.canonicalPath);
        if (destinationResource.scope === 'workspace' || destinationResource.scope === 'scratch') {
          const baseRoot = await ensureRoot(grant, destinationResource.scope);
          await ensureDirectoryChain(baseRoot, dirname(destination.canonicalPath));
        } else {
          const trustedRoot = destinationResource.scope === 'trusted'
            ? trustedDirs().find((dir) => isInside(dir, destination.canonicalPath))
            : undefined;
          await ensureAuthorizedDirectory(dirname(destination.canonicalPath), trustedRoot);
        }
        const destinationRace = await lstat(destination.canonicalPath).catch(() => undefined);
        if (destinationRace) {
          throw new WorkspaceExecutionError(
            'TARGET_INVALID',
            'move destination already exists',
          );
        }
        try {
          await rename(source.canonicalPath, destination.canonicalPath);
        } catch (error) {
          throw new WorkspaceExecutionError(
            'IO_FAILED',
            error instanceof Error ? error.message : String(error),
          );
        }
        return {
          path: destination.canonicalPath,
          changes: [{
            path: source.canonicalPath,
            to: destination.canonicalPath,
            kind: 'moved',
          }],
        };
      }

      throw new WorkspaceExecutionError(
        'UNSUPPORTED_TOOL',
        `unsupported workspace tool: ${action.toolName}`,
      );
    },
  };
}
