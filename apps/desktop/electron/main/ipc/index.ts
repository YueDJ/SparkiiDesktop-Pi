import type { BrowserWindow } from 'electron';
import type { Runtime } from '../runtime.js';
import type { Logger } from '../logger.js';
import { createIpcContext } from './context.js';
import { createAppIpcRegistrars } from './app.js';
import { createChatIpcRegistrars } from './chat.js';
import { createWorkspaceIpcRegistrars } from './workspace.js';
import { createRadarIpcRegistrars } from './radar.js';
import { createContractIpcRegistrars } from './contract.js';
import { createPlatformIpcRegistrars } from './platform.js';
import { createDocumentIpcRegistrars } from './document.js';
import { createDiagnosticsIpcRegistrars } from './diagnostics.js';

export const IPC_CHANNEL_ORDER = [
  "sparkii:agentDataRead",
  "sparkii:agentDataWrite",
  "sparkii:agentDataList",
  "sparkii:agentDataDelete",
  "sparkii:agentDataSeal",
  "sparkii:agentDataUnseal",
  "sparkii:agentDataDeleteSealed",
  "sparkii:connectorGetConfig",
  "sparkii:connectorSaveConfig",
  "sparkii:connectorDeleteCredential",
  "sparkii:connectorRequest",
  "sparkii:connectorCancel",
  "sparkii:connectorSubscribe",
  "sparkii:connectorUnsubscribe",
  "sparkii:connectorValidateTarget",
  "sparkii:connectorLocalAction",
  "sparkii:workspaceRead",
  "sparkii:workspaceReadBytes",
  "sparkii:workspaceWrite",
  "sparkii:workspaceWriteBytes",
  "sparkii:workspaceList",
  "sparkii:workspaceMkdir",
  "sparkii:workspaceDelete",
  "sparkii:workspaceRename",
  "sparkii:workspaceMove",
  "sparkii:artifactsVersions",
  "sparkii:artifactsSnapshot",
  "sparkii:artifactsResolveWorkspace",
  "sparkii:figureRetry",
  "sparkii:figureKeepManual",
  "sparkii:figureRedraw",
  "sparkii:figureReconcile",
  "sparkii:listMemories",
  "sparkii:addMemory",
  "sparkii:updateMemory",
  "sparkii:deleteMemory",
  "sparkii:resolvePending",
  "sparkii:archiveProject",
  "sparkii:getMemorySettings",
  "sparkii:saveMemorySettings",
  "sparkii:rebuildMemoryIndex",
  "sparkii:repairProjectMemory",
  "sparkii:searchMemory",
  "sparkii:renderDiagram",
  "sparkii:compileDocx",
  "sparkii:bidImportTender",
  "sparkii:openChatSession",
  "sparkii:listChatSessions",
  "sparkii:getChatSession",
  "sparkii:createSession",
  "sparkii:openAgentWithContext",
  "sparkii:openAgentSession",
  "sparkii:bidImportLookup",
  "sparkii:bidImportLookupBatch",
  "sparkii:projectAccount",
  "sparkii:projectOwnership",
  "sparkii:projectImportFromHandoff",
  "sparkii:projectClaimPrecheck",
  "sparkii:projectClaim",
  "sparkii:isolateSession",
  "sparkii:promptSession",
  "sparkii:abortChat",
  "sparkii:getChatState",
  "sparkii:queueMutate",
  "sparkii:setChatTitle",
  "sparkii:completeText",
  "sparkii:setChatModel",
  "sparkii:setChatThinkingLevel",
  "sparkii:listThinkingLevels",
  "sparkii:setChatWorkspace",
  "sparkii:relocateWorkspace",
  "sparkii:updateWorkflowState",
  "sparkii:requestExportReport",
  "sparkii:allocateAutoWorkspace",
  "sparkii:chooseWorkspace",
  "sparkii:openWorkspace",
  "sparkii:listUserSkills",
  "sparkii:listAgentSkills",
  "sparkii:previewUserSkill",
  "sparkii:chooseSkillFolder",
  "sparkii:importUserSkill",
  "sparkii:uninstallUserSkill",
  "sparkii:openUserSkillsDir",
  "sparkii:getModelOptions",
  "sparkii:deleteChatSession",
  "sparkii:setSessionPinned",
  "sparkii:setSessionArchived",
  "sparkii:setSessionOrder",
  "sparkii:getRuntimePool",
  "sparkii:getDocumentParse",
  "sparkii:stopDocumentParse",
  "sparkii:releaseDocumentParse",
  "sparkii:cancelDocumentParseLoad",
  "sparkii:saveDocumentParseSettings",
  "sparkii:retryDocumentParse",
  "sparkii:listDocumentParseModules",
  "sparkii:importDocumentParseModule",
  "sparkii:downloadDocumentParseModule",
  "sparkii:cancelQueuedSession",
  "sparkii:releaseSessionSlot",
  "sparkii:getLocalSubject",
  "sparkii:listAgents",
  "sparkii:probeOntologyGraph",
  "sparkii:chooseDocument",
  "sparkii:grantDroppedDocument",
  "sparkii:readDocumentBytes",
  "sparkii:parseDocumentPreview",
  "sparkii:listTrustedDirs",
  "sparkii:addTrustedDir",
  "sparkii:removeTrustedDir",
  "sparkii:listPendingApprovals",
  "sparkii:decideApproval",
  "sparkii:decideApprovalsBatch",
  "sparkii:listSessionApprovals",
  "sparkii:revokeSessionApproval",
  "sparkii:revokeAllSessionApprovals",
  "sparkii:auditApprovalUiAction",
  "sparkii:queryAudit",
  "sparkii:getSettings",
  "sparkii:getApiKey",
  "sparkii:listProviders",
  "sparkii:saveSettings",
  "sparkii:saveKnowledgeSettings",
  "sparkii:saveRagSettings",
  "sparkii:testRagConnection",
  "sparkii:listRagDatasets",
  "sparkii:testKnowledgeConnection",
  "sparkii:listKnowledgeDatasets",
  "sparkii:openAttachmentFile",
  "sparkii:openRagDocument",
  "sparkii:getSessionKnowledge",
  "sparkii:setSessionKnowledge",
  "sparkii:listModels",
  "sparkii:testConnection",
  "sparkii:prompt",
  "sparkii:runWorkflow",
  "sparkii:recentLogs",
  "sparkii:diagnosticsPreview",
  "sparkii:diagnosticsListSessions",
  "sparkii:diagnosticsExport",
  "sparkii:listDiagnosticsExports",
  "sparkii:showDiagnosticsInFolder",
  "sparkii:platformStatus",
  "sparkii:platformLogin",
  "sparkii:platformLogout",
  "sparkii:platformRetry",
  "sparkii:platformLlmRetry",
  "sparkii:platformLlmUseLocal",
  "sparkii:platformDismiss",
  "sparkii:platformProbe",
  "sparkii:platformRefreshKnowledge",
  "sparkii:listErrors",
  "sparkii:listErrorsPage",
  "sparkii:listErrorPage",
  "sparkii:appendError",
  "sparkii:clearError",
  "sparkii:clearErrors",
  "sparkii:markAllErrorsRead",
  "sparkii:windowMinimize",
  "sparkii:windowToggleMaximize",
  "sparkii:windowClose",
  "sparkii:windowIsMaximized",
  "sparkii:getAppVersion",
  "sparkii:getUpdateState",
  "sparkii:checkForUpdate",
  "sparkii:downloadUpdate",
  "sparkii:cancelDownload",
  "sparkii:installUpdate",
  "sparkii:clearDownloaded",
  "sparkii:deferUpdate",
  "sparkii:skipUpdate",
  "sparkii:getUpdateSettings",
  "sparkii:resetInstallId",
  "sparkii:saveUpdateSettings"
] as const;

const registeredRuntimes = new WeakSet<object>();

/**
 * Register all 174 IPC channels in the original registration order (P1-2).
 * Domain modules hold the handler bodies; shared closure state is created once
 * in context.ts per Runtime. Calling once per Runtime is enforced.
 */
export function registerIpc(rt: Runtime, getWindow: () => BrowserWindow | null, logger: Logger): void {
  if (registeredRuntimes.has(rt as object)) {
    throw new Error('registerIpc called twice for the same runtime');
  }
  registeredRuntimes.add(rt as object);
  const ctx = createIpcContext(rt, getWindow, logger);
  if (new Set(IPC_CHANNEL_ORDER).size !== IPC_CHANNEL_ORDER.length) {
    throw new Error('duplicate channel in IPC_CHANNEL_ORDER');
  }
  const registrars: Record<string, () => void> = {};
  const parts = [
    createAppIpcRegistrars(ctx),
    createChatIpcRegistrars(ctx),
    createWorkspaceIpcRegistrars(ctx),
    createRadarIpcRegistrars(ctx),
    createContractIpcRegistrars(ctx),
    createPlatformIpcRegistrars(ctx),
    createDocumentIpcRegistrars(ctx),
    createDiagnosticsIpcRegistrars(ctx)
  ];
  for (const part of parts) {
    for (const [channel, register] of Object.entries(part)) {
      if (channel in registrars) throw new Error(`duplicate IPC channel registration: ${channel}`);
      registrars[channel] = register;
    }
  }
  if (Object.keys(registrars).length !== IPC_CHANNEL_ORDER.length) {
    throw new Error(`IPC channel count mismatch: ${Object.keys(registrars).length} !== ${IPC_CHANNEL_ORDER.length}`);
  }
  for (const channel of IPC_CHANNEL_ORDER) {
    const register = registrars[channel];
    if (!register) throw new Error(`missing IPC handler: ${channel}`);
    register();
  }
}
