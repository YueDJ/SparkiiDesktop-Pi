import { ToolCard as UiToolCard, summarizeToolInput } from '@sparkii/ui';
import { DiffView } from './DiffView.js';

export interface ToolCardProps {
  toolName: string;
  input: unknown;
  result?: unknown;
  awaitingApproval?: boolean;
  defaultExpanded?: boolean;
}

function summaryOf(toolName: string, input: unknown): string {
  return summarizeToolInput(toolName, input);
}

export function ToolCard(props: ToolCardProps) {
  const { toolName, input, result, awaitingApproval, defaultExpanded = false } = props;
  const resultRec = (result ?? {}) as { details?: { diff?: string } };
  const inputRec = (input ?? {}) as { diff?: string };
  const diff = inputRec.diff ?? resultRec.details?.diff;
  return (
    <UiToolCard
      toolName={toolName}
      input={input}
      result={result}
      awaitingApproval={awaitingApproval}
      summary={summaryOf(toolName, input)}
      detail={typeof diff === 'string' ? <DiffView diff={diff} /> : undefined}
      defaultOpen={defaultExpanded}
    />
  );
}
