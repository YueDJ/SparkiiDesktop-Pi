/** Legacy ContractSurface props shared by the lazy wrapper and LegacySurface itself. */
export interface ContractSurfaceProps {
  state: Record<string, unknown>;
  workflow: { status: string; step?: string };
  sessionId?: string | null;
  onAction(action: string): void;
  onWorkflowState?(action: string, payload: Record<string, unknown>): void;
  onRequestExport(): void;
}
