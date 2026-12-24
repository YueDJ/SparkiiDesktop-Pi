import { describe, it, expect } from "vitest";
import { connectorWriteProposal, looksLikePathOrCredential, safePresentationLine, writeToolPresentation } from "../src/write-tool-presentation.js";

describe("writeToolPresentation", () => {
  it("titles a report export from the document title and lists headings", () => {
    expect(writeToolPresentation("report.export", {
      title: "采购合同审核",
      sections: [{ heading: "摘要" }, { heading: "" }, { heading: "风险" }, { body: "x" }],
    })).toEqual({
      summary: "导出《采购合同审核》",
      preview: { kind: "text", lines: ["摘要", "风险"] },
    });
  });

  it("falls back to 导出报告 when the title is empty", () => {
    expect(writeToolPresentation("report.export", { title: "  " })).toEqual({ summary: "导出报告" });
  });

  it("uses the tool name for other write tools and never stringifies params", () => {
    const out = writeToolPresentation("knowledge.write", { foo: "bar" });
    expect(out).toEqual({ summary: "knowledge.write" });
    expect(out.summary).not.toContain("{");
  });

  it("uses trusted declaration presentation for an external write tool", () => {
    expect(writeToolPresentation("tender.generate_analysis", { targetTenderId: "T-1" }, {
      summary: "生成团队详评",
      details: ["预计成本 ¥2 · 约 1–3 分钟 · 缓存优先"],
    })).toEqual({
      summary: "生成团队详评",
      preview: { kind: "text", lines: ["预计成本 ¥2 · 约 1–3 分钟 · 缓存优先"] },
    });
  });
});

describe("connectorWriteProposal", () => {
  it("keeps the same report.export title for every call site", () => {
    const args = { title: "审核报告", sections: [{ heading: "条款" }] };
    const req = connectorWriteProposal("report.export", args, { requestId: "id1", risk: "write" });
    expect(req.summary).toBe("导出《审核报告》");
    expect(req.summary).not.toContain("{");
    expect(req.preview).toEqual({ kind: "text", lines: ["条款"] });
    expect(req.payload).toBe(args);
  });

  it("contract review export uses human summary/preview and never leaks base64/content/JSON", () => {
    const base64 = Buffer.from("PK\u0003\u0004contract-docx-bytes").toString("base64");
    const args = {
      title: "合同审查意见书-采购合同.docx",
      format: "docx",
      path: "C:/ws/output/contract-review/采购合同_意见书.docx",
      content: base64,
      contractReview: {
        kind: "opinion",
        contractName: "采购合同.docx",
        fileName: "采购合同_意见书.docx",
        counts: { total: 5, mustFix: 2, negotiate: 2, lowConfirm: 1, needsLegal: 1 },
      },
    };
    const presentation = {
      summary: "导出审查意见书：采购合同.docx → 采购合同_意见书.docx（必改 2 / 建议争取 2 / 需确认 1 / 需法务 1）",
      details: [
        "导出位置：当前工作区 output/contract-review/采购合同_意见书.docx",
        `伪造的 base64 行 ${base64}`,
        '{"content":"should-not-show"}',
      ],
    };
    const req = connectorWriteProposal("report.export", args, {
      requestId: "id-contract",
      risk: "write",
      presentation,
    });
    expect(req.summary).toContain("采购合同.docx");
    expect(req.summary).toContain("审查意见书");
    expect(req.summary).toContain("采购合同_意见书.docx");
    expect(req.summary).toContain("必改 2");
    expect(req.summary).not.toContain(base64);
    expect(req.summary).not.toContain("{");
    expect(req.preview?.kind).toBe("text");
    const preview = (req.preview?.lines ?? []).join("\n");
    expect(preview).toContain("output/contract-review/采购合同_意见书.docx");
    expect(preview).not.toContain(base64);
    expect(preview).not.toContain("should-not-show");
    expect(preview).not.toContain('{"content"');
    // 未传 presentation 时也能从 contractReview 结构化字段生成人话摘要
    const fallback = writeToolPresentation("report.export", args);
    expect(fallback.summary).toContain("采购合同.docx");
    expect(fallback.summary).toContain("必改 2");
    expect(fallback.summary).not.toContain(base64);
  });
});

describe("P0b presentation privacy filters (R15/R16/R17)", () => {
  it("drops credential/absolute-path lines and keeps ordinary slash titles", () => {
    const dropped = [
      '.env', '.ssh', 'id_rsa', 'id_ed25519', 'credentials', 'secrets', 'tokens', 'passwords',
      '查看 .env 配置', '查看 .env。', 'credentials 配置', 'passwords 文件', '凭据：credentials，',
      'Credentials', 'CREDENTIALS', 'credentials.json', 'my-token.txt', 'my_token.txt', 'my_secret.txt', 'my_credentials.txt',
      '/opt/secret', '/usr/local/bin', '/mnt/data', 'C:/Windows/System32', '//server/share', '~/x', 'https://example.com/a',
    ];
    for (const line of dropped) expect(looksLikePathOrCredential(line), line).toBe(true);
    const kept = ['2025/12 报告', '风险/建议', 'Token 用量', 'Secret 配置说明', 'secrets 文件', '导出合同审查意见书'];
    for (const line of kept) expect(looksLikePathOrCredential(line), line).toBe(false);
    expect(safePresentationLine('导出《.env》')).toBeUndefined();
    expect(safePresentationLine('/opt/secret')).toBeUndefined();
    expect(safePresentationLine('2025/12 报告')).toBe('2025/12 报告');
  });

  it("connectorWriteProposal carries presentation, memoryEligible and auditMode in ProposalRequest", () => {
    const req = connectorWriteProposal('report.export', { title: '报告', format: 'docx' }, {
      requestId: 'r1', risk: 'write', presentation: { summary: '导出《报告》', details: ['章节'] }, memoryEligible: null, auditMode: 'business-proposal',
    });
    expect(req.presentation).toEqual({ summary: '导出《报告》', details: ['章节'] });
    expect(req.memoryEligible).toBeNull();
    expect(req.auditMode).toBe('business-proposal');
  });
});
