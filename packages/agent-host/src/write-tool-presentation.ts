import type { ApprovalPresentation, ApprovalPreview, ConnectorAuditMode, ProposalRequest } from "@sparkii/approval";
import type { SideEffect } from "@sparkii/connectors";

export type { ApprovalPresentation };

function looksLikePayloadText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/^[[{]/.test(trimmed)) return true;
  if (trimmed.includes('"content"') || trimmed.includes('"base64"')) return true;
  if (/(?:UEsDB|data:application\/|[A-Za-z0-9+/]{120,}={0,2})/.test(trimmed)) return true;
  return false;
}

export function looksLikePathOrCredential(line: string): boolean {
  const n = line.trim().replace(/\\/g, '/');
  if (!n) return false;
  if (/^(?:[A-Za-z]:\/|\/(?!\/)|\/\/|~\/|[a-z][a-z0-9+.-]*:\/\/)/i.test(n)) return true;
  if (/^(?:\/)?(?:Users|home|Windows|Program Files|ProgramData|etc|var|tmp|root|AppData)\//i.test(n)) return true;
  if (/(?:^|[._\s/《「('"\-：，。、；])(?:\.env(?:\.[^/\s]*)?|\.ssh|id_rsa|id_ed25519)(?=$|[./\s)）》"'。，、；：])/i.test(n)) return true;
  if (/(?:^|[._\s/《「('"\-：，。、；])(?:credentials?|passwords?)(?:[._-][^\s/]*)?(?=$|[./\s)）》"'。，、；：])/i.test(n)) return true;
  if (/(?:^|[._\s/《「('"\-：，。、；])(?:secrets?|tokens?)(?:[._-][^\s/]*)?(?=$|[./)）》"'。，、；：])/i.test(n)) return true;
  return false;
}

export function safePresentationLine(line: unknown, maxLength = 300): string | undefined {
  if (typeof line !== "string") return undefined;
  const trimmed = line.trim();
  if (!trimmed || looksLikePayloadText(trimmed) || looksLikePathOrCredential(trimmed)) return undefined;
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength)}…` : trimmed;
}

function contractExportPresentation(
  rec: Record<string, unknown>,
  presentation?: ApprovalPresentation,
): { summary: string; preview?: ApprovalPreview } | undefined {
  const contractReview = rec.contractReview;
  if (!contractReview || typeof contractReview !== "object" || Array.isArray(contractReview)) return undefined;
  const cr = contractReview as Record<string, unknown>;
  const kindRaw = typeof cr.kind === "string" ? cr.kind : "";
  const kindLabel = kindRaw === "opinion"
    ? "审查意见书"
    : kindRaw === "revised"
      ? "修订版"
      : kindRaw === "clean"
        ? "清洁版"
        : "合同审核产物";
  const contractName = typeof cr.contractName === "string" && cr.contractName.trim()
    ? cr.contractName.trim()
    : "合同";
  const fileName = typeof cr.fileName === "string" ? cr.fileName.trim() : "";
  const counts = cr.counts && typeof cr.counts === "object" && !Array.isArray(cr.counts)
    ? cr.counts as Record<string, unknown>
    : {};
  const countPart = ["mustFix", "negotiate", "lowConfirm", "needsLegal"].every((key) => typeof counts[key] === "number")
    ? `（必改 ${counts.mustFix} / 建议争取 ${counts.negotiate} / 需确认 ${counts.lowConfirm} / 需法务 ${counts.needsLegal}）`
    : "";
  const fallbackSummary = `导出${kindLabel}：${contractName}${fileName ? ` → ${fileName}` : ""}${countPart}`;
  const summary = safePresentationLine(presentation?.summary, 240) ?? fallbackSummary;
  const detailSource = presentation?.details && presentation.details.length > 0
    ? presentation.details
    : [
        fileName ? `导出位置：当前工作区 output/contract-review/${fileName}` : "导出位置：当前工作区 output/contract-review/",
        ...(countPart ? [`发现统计：${countPart.replace(/^（|）$/g, "")}`] : []),
      ];
  const lines = detailSource
    .map((line) => safePresentationLine(line))
    .filter((line): line is string => Boolean(line));
  return lines.length > 0 ? { summary, preview: { kind: "text", lines } } : { summary };
}

export function writeToolPresentation(toolName: string, args: unknown, presentation?: ApprovalPresentation): {
  summary: string;
  preview?: ApprovalPreview;
} {
  if (toolName === "report.export") {
    const rec = args && typeof args === "object" ? args as Record<string, unknown> : {};
    const contract = contractExportPresentation(rec, presentation);
    if (contract) return contract;
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    const summary = title ? `导出《${title}》` : "导出报告";
    const sections = Array.isArray(rec.sections) ? rec.sections : [];
    const lines = sections
      .map((section) => (section && typeof section === "object" ? (section as { heading?: unknown }).heading : undefined))
      .filter((heading): heading is string => typeof heading === "string" && heading.trim() !== "");
    return lines.length > 0 ? { summary, preview: { kind: "text", lines } } : { summary };
  }
  if (presentation?.summary.trim()) {
    const lines = (presentation.details ?? []).map((line) => line.trim()).filter(Boolean);
    return lines.length > 0
      ? { summary: presentation.summary, preview: { kind: "text", lines } }
      : { summary: presentation.summary };
  }
  return { summary: toolName };
}

export function connectorWriteProposal(
  toolName: string,
  args: unknown,
  extras: {
    requestId: string;
    risk: SideEffect;
    presentation?: ApprovalPresentation;
    memoryEligible?: 'session-shell' | 'session-tool' | null;
    auditMode?: ConnectorAuditMode;
  },
): ProposalRequest & { requestId: string } {
  const { summary, preview } = writeToolPresentation(toolName, args, extras.presentation);
  return {
    requestId: extras.requestId,
    toolName,
    targetSystem: toolName.split(".")[0] ?? toolName,
    summary,
    ...(preview ? { preview } : {}),
    payload: args,
    risk: extras.risk,
    ...(extras.presentation ? { presentation: extras.presentation } : {}),
    ...(extras.memoryEligible !== undefined ? { memoryEligible: extras.memoryEligible } : {}),
    ...(extras.auditMode !== undefined ? { auditMode: extras.auditMode } : {}),
  };
}
