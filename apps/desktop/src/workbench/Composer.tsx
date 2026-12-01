import { ChatComposer, type ComposerAttachment, type ComposerSendResult, type ContextUsage } from '@sparkii/ui';

export interface ComposerProps {
  busy: boolean;
  stopping?: boolean;
  models: string[];
  defaultModel: string | null;
  model: string | null;
  onModelChange(model: string | null): void;
  thinkingLevels: string[];
  thinkingLevel: string | null;
  onThinkingLevelChange(level: string | null): void;
  contextUsage: ContextUsage | null;
  isCompacting: boolean;
  workspacePath: string | null;
  getLocalPath?(file: File): string;
  onChooseWorkspace(): void;
  onOpenWorkspace(): void;
  onSend(text: string, attachments: ComposerAttachment[]): ComposerSendResult;
  onStop(): void;
}

export function Composer(props: ComposerProps) {
  return (
    <ChatComposer
      busy={props.busy}
      stopping={props.stopping}
      workspacePath={props.workspacePath}
      getLocalPath={props.getLocalPath}
      onChooseWorkspace={props.onChooseWorkspace}
      onOpenWorkspace={props.onOpenWorkspace}
      modelProps={{
        model: props.model,
        defaultModel: props.defaultModel,
        models: props.models,
        thinkingLevel: props.thinkingLevel,
        thinkingLevels: props.thinkingLevels,
        onModelChange: props.onModelChange,
        onThinkingLevelChange: props.onThinkingLevelChange,
      }}
      contextUsage={props.contextUsage}
      isCompacting={props.isCompacting}
      onSend={props.onSend}
      onStop={props.onStop}
    />
  );
}
