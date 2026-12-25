import { describe, it, expect, vi } from 'vitest';
import { buildApi } from '../electron/preload/api.js';

vi.mock('electron', () => ({
  webUtils: {
    getPathForFile: () => 'C:/mock/file',
  },
}));

describe('sparkii api shape', () => {
  it('exposes the expected method names', () => {
    const names = [
      'getLocalSubject', 'chooseDocument', 'grantDocumentPath', 'readDocumentBytes', 'parseDocumentPreview', 'runWorkflow', 'prompt', 'listPendingApprovals', 'decideApproval', 'listTrustedDirs', 'addTrustedDir', 'removeTrustedDir', 'queryAudit', 'getSettings', 'saveSettings', 'saveRagSettings', 'saveKnowledgeSettings', 'testRagConnection', 'listRagDatasets', 'testKnowledgeConnection', 'listKnowledgeDatasets', 'getApiKey', 'listModels', 'testConnection', 'listProviders', 'diagnostics', 'on',
      'workspaceRead', 'workspaceReadBytes', 'workspaceWrite', 'workspaceWriteBytes', 'workspaceList', 'workspaceMkdir', 'workspaceDelete', 'workspaceRename', 'workspaceMove', 'artifactsVersions', 'artifactsResolveWorkspace', 'artifactsSnapshot', 'figureRetry', 'figureKeepManual', 'figureRedraw', 'figureReconcile', 'renderDiagram', 'compileDocx',
      'relocateWorkspace',
      'listMemories', 'addMemory', 'updateMemory', 'deleteMemory', 'resolvePending', 'archiveProject',
      'getMemorySettings', 'saveMemorySettings', 'rebuildMemoryIndex', 'repairProjectMemory', 'searchMemory',
      'listErrors', 'appendError', 'clearError', 'clearErrors', 'markAllErrorsRead',
      'openChatSession', 'listChatSessions', 'getChatSession', 'createSession', 'promptSession', 'isolateSession', 'abortChat', 'getChatState', 'queueMutate', 'setChatTitle', 'completeText', 'setChatModel', 'setChatThinkingLevel', 'setChatWorkspace', 'updateWorkflowState', 'requestExportReport', 'allocateAutoWorkspace', 'chooseWorkspace', 'openWorkspace', 'openAttachmentFile', 'getModelOptions', 'listThinkingLevels', 'deleteChatSession', 'setSessionPinned', 'setSessionArchived', 'setSessionOrder', 'listAgents', 'probeOntologyGraph', 'getSessionKnowledge', 'setSessionKnowledge', 'openRagDocument',
      'listUserSkills', 'listAgentSkills', 'previewUserSkill', 'chooseSkillFolder', 'importUserSkill', 'uninstallUserSkill', 'openUserSkillsDir',
      'agentDataRead', 'agentDataWrite', 'agentDataList', 'agentDataDelete', 'agentDataSeal', 'agentDataUnseal', 'agentDataDeleteSealed',
      'connectorGetConfig', 'connectorSaveConfig', 'connectorDeleteCredential', 'connectorRequest', 'connectorCancel', 'connectorSubscribe', 'connectorUnsubscribe', 'connectorValidateTarget', 'connectorLocalAction', 'openAgentWithContext', 'openAgentSession', 'bidImportLookup', 'bidImportLookupBatch', 'bidImportTender', 'projectAccount', 'projectOwnership', 'projectImportFromHandoff', 'projectClaimPrecheck', 'projectClaim',
      'getRuntimePool', 'getDocumentParse', 'stopDocumentParse', 'releaseDocumentParse', 'cancelDocumentParseLoad', 'saveDocumentParseSettings', 'listDocumentParseModules', 'retryDocumentParse', 'importDocumentParseModule', 'downloadDocumentParseModule', 'cancelQueuedSession', 'releaseSessionSlot',
      'getPathForFile',
      'platformStatus', 'platformLogin', 'platformLogout', 'platformRetry', 'platformDismiss', 'platformProbe', 'platformRefreshKnowledge',
      'contractConfigState', 'contractConfigRefresh', 'contractConfigUpdateNow', 'openPlatformContractSettings',
      'contractPreflight', 'contractStartReview', 'contractCancelReview', 'contractGetReview', 'contractListReviews', 'contractSaveDecision', 'contractExport',
      'windowMinimize', 'windowToggleMaximize', 'windowClose', 'windowIsMaximized',
      'getAppVersion', 'getUpdateState', 'checkForUpdate', 'downloadUpdate', 'cancelDownload', 'installUpdate', 'clearDownloaded', 'deferUpdate', 'skipUpdate', 'getUpdateSettings', 'saveUpdateSettings', 'resetInstallId',
    ];
    const api = buildApi({ invoke: () => Promise.resolve(null), on: () => () => {}, removeListener: () => {} } as any);
    expect(Object.keys(api).sort()).toEqual([...names].sort());
    for (const n of names) expect(typeof (api as any)[n]).toBe('function');
  });

  it('exposes chat session and agent APIs', () => {
    const calls: string[] = [];
    const ipc = {
      invoke: (channel: string) => { calls.push(channel); return Promise.resolve({ ok: true }); },
      on: () => {},
      removeListener: () => {},
    };
    const api = buildApi(ipc as any);
    void api.listChatSessions();
    void api.getModelOptions();
    void api.setChatThinkingLevel('s1', 'high');
    void api.listThinkingLevels('deepseek', 'deepseek-v4-pro');
    void api.listAgents();
    void api.createSession({ profileId: 'bid-writing' });
    void api.promptSession('s1', 'hi');
    void api.isolateSession('s1');
    void api.listAgentSkills('writer');
    void api.relocateWorkspace('s1', 'C:/new-ws');
    void api.workspaceWriteBytes({ sessionId: 's1', path: 'input/a.pdf', bytesBase64: 'AA==' });
    void api.contractConfigState();
    void api.contractConfigRefresh({ forceAcl: true });
    void api.contractConfigUpdateNow();
    void api.openPlatformContractSettings();
    expect(calls).toEqual([
      'sparkii:listChatSessions', 'sparkii:getModelOptions',
      'sparkii:setChatThinkingLevel', 'sparkii:listThinkingLevels', 'sparkii:listAgents', 'sparkii:createSession', 'sparkii:promptSession', 'sparkii:isolateSession',
      'sparkii:listAgentSkills',
      'sparkii:relocateWorkspace',
      'sparkii:workspaceWriteBytes',
      'sparkii:contractConfigState',
      'sparkii:contractConfigRefresh',
      'sparkii:contractConfigUpdateNow',
      'sparkii:openPlatformContractSettings',
    ]);
  });
});
