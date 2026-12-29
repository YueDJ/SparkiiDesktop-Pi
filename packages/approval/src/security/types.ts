export type CapabilityKind =
  | 'fs.read'
  | 'fs.write'
  | 'process.exec'
  | 'net.connect'
  | 'connector.invoke'
  | 'task.delegate'
  | 'memory.read'
  | 'memory.write';

export const CAPABILITY_KINDS: readonly CapabilityKind[] = [
  'fs.read',
  'fs.write',
  'process.exec',
  'net.connect',
  'connector.invoke',
  'task.delegate',
  'memory.read',
  'memory.write',
] as const;

export interface ApprovalPresentation {
  summary: string;
  details?: string[];
  previewLines?: string[];
}

export type PolicyDecision = 'allow' | 'ask' | 'deny';
/** Whether a Task may mutate anything at all. Independent from the permission mode. */
export type PlanMode = 'plan' | 'execute';
/** How the platform obtained permission: automatic, reviewable, or human only. */
export type ActionApprovalClass = 'auto' | 'shell' | 'human_required';
/** Retained for TaskGrant compatibility with stored data; no longer drives decisions. */
export type PlatformPermissionMode = 'ask' | 'auto_review';
export type HardDenyReason = 'root' | 'reserved' | 'alias' | 'reparse' | 'catastrophic';
export type HighRiskReason = 'app-data' | 'system' | 'startup' | 'shell-config' | 'credentials';
export type ShellSafetyTier = 'allow' | 'ask' | 'high-risk' | 'deny';

export interface ShellSafetyInfo {
  tier: ShellSafetyTier;
  reason: string;
  sessionEligible: boolean;
}

export interface ShellAuditMeta {
  commandSha256: string;
  commandLength: number;
  cwdKey: string;
}

export type ResourceKind =
  | 'path'
  | 'domain'
  | 'connector'
  | 'process'
  | 'task'
  | 'connector-target'
  | 'memory';

export type ResourceScope =
  | 'workspace'
  | 'input'
  | 'scratch'
  | 'external'
  | 'critical'
  | 'trusted'
  | 'high-risk'
  | 'plugin';

export type SecurityRisk = 'read' | 'write' | 'high-risk';

export interface ResourceRef {
  kind: ResourceKind;
  value: string;
  identity?: string;
  parentIdentity?: string;
  scope: ResourceScope;
  /** Main-derived flag; Runtime payloads cannot set this. Only hard-link aliases keep this in P0. */
  trustAnchor?: boolean;
  hardDenyReason?: HardDenyReason;
  highRiskReason?: HighRiskReason;
}

/** The authoritative action produced by Main, never by Runtime. */
export interface SecurityAction {
  id: string;
  /** The authenticated principal this action is attributed to. */
  subjectId: string;
  taskId: string;
  sessionId: string;
  agentId: string;
  profileId: string;
  toolName: string;
  capability: CapabilityKind;
  approvalClass: ActionApprovalClass;
  resources: ResourceRef[];
  payload: unknown;
  payloadHash: string;
  risk: SecurityRisk;
  reason: string;
  externalEffect?: string;
  /** Set by Main when a deterministic rule forbids the action outright. */
  hardDenyRule?: string;
  shellSafety?: ShellSafetyInfo;
  shellMeta?: ShellAuditMeta;
  /** Main-only display metadata; never enters payloadHash/actionFingerprint. */
  presentation?: ApprovalPresentation;
  noopReason?: 'memory-forget-empty';
  sessionMemoryExcluded?: boolean;
}

export interface TaskGrant {
  taskId: string;
  sessionId: string;
  agentId: string;
  profileId: string;
  actorId: string;
  unattended: boolean;
  planMode: PlanMode;
  permissionMode: PlatformPermissionMode;
  workspaceRoot: string;
  workspaceIdentity: string;
  inputRoots: Array<{ path: string; identity: string }>;
  scratchRoot: string;
  networkDomains: string[];
  externalCapabilities: string[];
  createdAt: number;
  expiresAt: number;
}

export interface PlatformProfilePolicy {
  requireApproval?: string[];
  timeoutMs?: number;
}

export interface PolicyInput {
  action: SecurityAction;
  grant: TaskGrant;
  profilePolicy: PlatformProfilePolicy;
  platformReady: boolean;
  now?: number;
}

export interface PolicyOutcome {
  decision: PolicyDecision;
  ruleId: string;
  reason: string;
  risk?: SecurityRisk;
  memoryEligible?: 'session-shell' | 'session-tool' | null;
  /** 必须逐条确认：不可批量、不可暂停/静音绕过（高危 / profile.require-approval）。 */
  individualOnly?: boolean;
}

export interface WorkspacePathInfo {
  displayPath: string;
  canonicalPath: string;
  identity: string;
  nearestExistingAncestor: string;
  isDirectory: boolean;
  isReparsePoint: boolean;
  /** False only when the requested target itself does not exist yet. */
  exists?: boolean;
  /** Present for existing filesystem objects; used to fail closed on hard-link aliases. */
  linkCount?: number;
}

export interface WorkspacePathProbe {
  inspect(target: string): Promise<WorkspacePathInfo>;
  isSameOrDescendant(root: string, target: string): Promise<boolean>;
  isSameObject(left: string, right: string): Promise<boolean>;
}

export interface ProtectedRoot {
  path: string;
  policy: 'boundary' | 'closure';
  riskClass?: 'deny' | 'high-risk';
  highRiskCategory?: HighRiskReason;
}

/** Main-only execution grant. Never carried by RuntimeActionRequest or action payload. */
export interface ExecutionAuthorization {
  approvedHighRisk: boolean;
  actionId: string;
  approvedPayloadHash: string;
}

export interface WorkspaceAdmissionResult {
  ok: boolean;
  canonicalPath?: string;
  identity?: string;
  nearestExistingAncestor?: string;
  ruleId?: string;
  reason?: string;
}
