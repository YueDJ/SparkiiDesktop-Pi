export type CapabilityKind =
  | 'fs.read'
  | 'fs.write'
  | 'process.exec'
  | 'net.connect'
  | 'connector.invoke'
  | 'task.delegate';

export type PolicyDecision = 'allow' | 'ask' | 'deny';
/** Whether a Task may mutate anything at all. Independent from the permission mode. */
export type PlanMode = 'plan' | 'execute';
/** How the platform obtained permission: automatic, reviewable, or human only. */
export type ActionApprovalClass = 'auto' | 'shell' | 'human_required';
/** The only permission modes the platform offers. There is no full-access mode. */
export type PlatformPermissionMode = 'ask' | 'auto_review';
export type ReviewerDecision =
  | { decision: 'allow'; risk: 'low' | 'medium'; reason: string }
  | { decision: 'ask'; risk: 'high'; reason: string }
  | { decision: 'deny'; risk: 'critical'; reason: string };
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
  defaultPermissionMode: PlatformPermissionMode;
  allowedPermissionModes: PlatformPermissionMode[];
  /**
   * Declared by the Profile in `security/approval.yaml`. `strict` replaces the
   * Human-approval path for file reads/writes with the fixed workspace rule
   * (reads always allowed, mutations only inside the workspace).
   */
  workspaceBoundary?: 'strict';
  requireApproval?: string[];
  autoApprove?: string[];
  timeoutMs?: number;
  highRiskDoubleConfirm?: boolean;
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
