import { describe, expect, it } from 'vitest';
import { buildContractExportDocx } from '../electron/main/contract-review/export-docx.js';
import {
  acceptAllText,
  DEFAULT_OPINION_DECISIONS,
  DEFAULT_OPINION_ITEMS,
  extractCommentTexts,
  extractDelTexts,
  extractGridCols,
  extractInsTexts,
  extractTables,
  findQuoteAnchor,
  loadFixtureStructure,
  makeDecision,
  makeDecisionsFile,
  makePlainStructure,
  makeResult,
  makeReviewItem,
  makeTemplateCheck,
  visibleText,
} from './contract-export-helpers.js';
import { zipNames, zipText } from './zip-entry.js';

const NO_PASS_WORDS = ['已通过', '已用最新模板', '全部通过', '模板已一致'];

function docXml(buffer: Buffer): string {
  return zipText(buffer, 'word/document.xml');
}

describe('contract export docx — opinion（审查意见书）', () => {
  it('includes header/config/seed/summary/elements/findings/legal/knowledge and no raw JSON/base64', async () => {
    const result = makeResult({
      items: DEFAULT_OPINION_ITEMS,
      templateCheck: makeTemplateCheck(),
    });
    const built = await buildContractExportDocx('opinion', {
      result,
      decisions: DEFAULT_OPINION_DECISIONS,
      snapshot: null,
      timestamp: '2026-12-24T12:00:00.000Z',
    });
    const xml = docXml(built.buffer);
    const text = visibleText(xml);
    expect(text).toContain('合同审查意见书');
    expect(text).toContain('采购合同.docx');
    expect(text).toContain('采购合同');
    expect(text).toContain('企业配置 v3');
    expect(text).not.toContain('seed-2026.12');
    expect(text).toContain('企业审查清单');
    expect(text).toContain('采购');
    expect(text).toContain('合同编号');
    expect(text).toContain('HT-2026-001');
    expect(text).toContain('人民币壹佰贰拾万元整');
    expect(text).toContain('发现总数');
    expect(text).toContain('发现总数5');
    // 四数分开：必改 / 建议争取 / 需确认 / 需法务（B9：low+priority 不进需法务）
    expect(text).toContain('必改');
    expect(text).toContain('建议争取');
    expect(text).toContain('需确认');
    expect(text).toContain('需法务确认');
    expect(text).toContain('生成时 1 项；复核后 1 项');
    // 模板 evaluated 结论
    expect(text).toContain('采购合同标准模板');
    expect(text).toContain('版本 1.0');
    expect(text).toContain('是否使用当前模板：是');
    expect(text).toContain('锁定条款 3 条：通过 2 条，改动 1 条，缺失 0 条');
    expect(text).toContain('可填字段 2 个：已填 1 个，缺失 1 个');
    // 发现内容/依据/知识引用
    expect(text).toContain('付款金额大小写一致');
    expect(text).toContain('大小写金额不一致');
    expect(text).toContain('《中华人民共和国民法典》第五百七十七条（v2026.12）');
    // fixture 具体内部值（entryId/checksum/seedVersion/reviewPointId）不得进入 Word 正文
    expect(text).not.toContain('civil-577');
    expect(text).not.toContain('civil-584');
    expect(text).not.toContain('a'.repeat(64));
    expect(text).not.toContain('checksum：');
    expect(text).not.toContain('entryId：');
    expect(text).not.toContain('rule:pay-001#cp1');
    expect(text).not.toContain('rule:breach-001#cp1');
    expect(text).not.toContain('seed-2026.12');
    expect(text).toContain('必改：1 项');
    expect(text).toContain('建议争取：2 项');
    expect(text).not.toContain('必改（必改）');
    expect(text).not.toContain('建议争取（建议争取）');
    expect(text).toContain('未在法规库找到对应依据');
    expect(text).toContain('公司采购管理办法.pdf');
    expect(text).toContain('账期原则上不超过30日');
    expect(text).toContain('快照版本 ≠ 平台版本');
    // 需法务专组：只含 decisions.needsLegal===true；low+priority 不在其中
    const legalSection = text
      .slice(text.indexOf('五、需法务确认事项'), text.indexOf('六、已忽略项'))
      .replace(/五、需法务确认事项/, '');
    expect(legalSection).toContain('赔偿责任上限');
    expect(legalSection).not.toContain('验收标准明确');
    expect(legalSection).not.toContain('甲方满意后验收');
    expect(legalSection).not.toContain('付款账期上限');
    expect(text).toContain('随审查意见书导出给法务；本期不做平台待办或通知');
    // 已忽略项只进附录
    const ignoredSection = text.slice(text.indexOf('六、已忽略项'), text.indexOf('七、法规依据附录'));
    expect(ignoredSection).toContain('争议管辖地点');
    expect(ignoredSection).toContain('争议由乙方所在地法院管辖');
    const beforeIgnored = text.slice(0, text.indexOf('六、已忽略项'));
    expect(beforeIgnored).not.toContain('争议管辖地点');
    // 法规依据附录（人类可读：法规名+条号+版本+片段）
    const appendix = text.slice(text.indexOf('七、法规依据附录'));
    expect(appendix).toContain('《中华人民共和国民法典》第五百七十七条（v2026.12）');
    expect(appendix).toContain('《中华人民共和国民法典》第五百八十四条（v2026.12）');
    expect(appendix).toContain('片段：');
    expect(appendix).not.toContain('civil-577');
    expect(appendix).not.toContain('civil-584');
    expect(appendix).not.toContain('checksum：');
    expect(appendix).not.toContain('entryId：');
    expect(appendix).not.toContain('a'.repeat(64));
    // 无裸 JSON / base64
    expect(text).not.toMatch(/\{"/);
    expect(text).not.toContain('"content"');
    expect(text).not.toContain('UEsDB');
    expect(text).not.toContain('base64');
    expect(built.warnings).toEqual([]);
    expect(zipNames(built.buffer)).not.toContain('word/comments.xml');
  });

  it('prints 通用内置清单 when builtin and no enterprise template metadata', async () => {
    const result = makeResult({
      configSource: 'builtin',
      configVersion: null,
      configPublishedBy: undefined,
      configPublishedAt: undefined,
      input: {
        contractType: 'other',
        contractTypeSource: 'fallback',
        contractTypeConfidence: 0.2,
        myRole: 'party_b',
        businessLines: [],
        template: null,
        checklistLabel: '通用内置清单',
      },
      templateCheck: makeTemplateCheck({
        template: null,
        templateAccess: 'none',
        comparisonEnabled: true,
        status: 'skipped',
        reason: 'no_template',
        lockedClauseCount: 0,
        fillableFieldCount: 0,
        usesCurrentTemplate: { verdict: 'unknown', threshold: 0.6 },
        locked: { total: 0, passed: 0, changed: 0, missing: 0 },
        fillable: { total: 0, filled: 0, missing: 0 },
      }),
      items: [],
    });
    const built = await buildContractExportDocx('opinion', {
      result,
      decisions: makeDecisionsFile({}),
      snapshot: null,
    });
    const text = visibleText(docXml(built.buffer));
    expect(text).toContain('通用内置清单');
    expect(text).not.toContain('企业配置 v');
    expect(text).toContain('未配置/未启用模板检查（已跳过）');
    expect(text).toContain('未在法规库找到对应依据');
    for (const word of NO_PASS_WORDS) expect(text).not.toContain(word);
  });

  it('template unavailable (forbidden/missing): exact wording, counts only, no template name/version/pass claims', async () => {
    for (const access of ['forbidden', 'missing'] as const) {
      const result = makeResult({
        items: [],
        input: {
          contractType: 'procurement',
          contractTypeSource: 'detected',
          contractTypeConfidence: 0.9,
          myRole: 'party_a',
          businessLines: ['procurement'],
          // 即便结果 input 意外带了受限名字/版本，导出也不得输出
          template: {
            templateId: 'tpl-1',
            templateAccess: access,
            version: '9.9-secret-version',
            documentName: '机密模板名',
          },
          checklistLabel: '企业审查清单',
        },
        templateCheck: makeTemplateCheck({
          template: { templateId: 'tpl-1' },
          templateAccess: access,
          comparisonEnabled: true,
          status: 'unavailable',
          reason: access === 'forbidden' ? 'template_forbidden' : 'template_missing',
          lockedClauseCount: 4,
          fillableFieldCount: 2,
          usesCurrentTemplate: { verdict: 'unknown', threshold: 0.6 },
          locked: { total: 0, passed: 0, changed: 0, missing: 0 },
          fillable: { total: 0, filled: 0, missing: 0 },
        }),
      });
      const built = await buildContractExportDocx('opinion', {
        result,
        decisions: makeDecisionsFile({}),
        snapshot: null,
      });
      const text = visibleText(docXml(built.buffer));
      expect(text).toContain('模板不可用，已退回基础清单审查（未执行模板检查）');
      expect(text).toContain('锁定条款 4 / 可填字段 2');
      expect(text).not.toContain('机密模板名');
      expect(text).not.toContain('9.9-secret-version');
      expect(text).not.toContain('采购合同标准模板');
      expect(text).not.toContain('模板：');
      for (const word of NO_PASS_WORDS) expect(text).not.toContain(word);
      expect(text).not.toContain('通过');
    }
  });

  it('comparison_enabled=false: 模板检查未启用 and no pass conclusion', async () => {
    const result = makeResult({
      items: [],
      templateCheck: makeTemplateCheck({
        comparisonEnabled: false,
        status: 'skipped',
        reason: 'comparison_disabled',
        lockedClauseCount: 0,
        fillableFieldCount: 0,
        locked: { total: 0, passed: 0, changed: 0, missing: 0 },
        fillable: { total: 0, filled: 0, missing: 0 },
      }),
    });
    const built = await buildContractExportDocx('opinion', {
      result,
      decisions: makeDecisionsFile({}),
      snapshot: null,
    });
    const text = visibleText(docXml(built.buffer));
    expect(text).toContain('模板检查未启用');
    expect(text).not.toContain('采购合同标准模板');
    for (const word of NO_PASS_WORDS) expect(text).not.toContain(word);
    expect(text).not.toContain('通过');
  });

  it('no_template with comparisonEnabled=false: prints skipped wording, not 模板检查未启用', async () => {
    const result = makeResult({
      items: [],
      templateCheck: makeTemplateCheck({
        template: null,
        templateAccess: 'none',
        comparisonEnabled: false,
        status: 'skipped',
        reason: 'no_template',
        lockedClauseCount: 0,
        fillableFieldCount: 0,
        locked: { total: 0, passed: 0, changed: 0, missing: 0 },
        fillable: { total: 0, filled: 0, missing: 0 },
      }),
    });
    const built = await buildContractExportDocx('opinion', {
      result,
      decisions: makeDecisionsFile({}),
      snapshot: null,
    });
    const text = visibleText(docXml(built.buffer));
    expect(text).toContain('未配置/未启用模板检查（已跳过）');
    expect(text).not.toContain('模板检查未启用');
    for (const word of NO_PASS_WORDS) expect(text).not.toContain(word);
  });

  it('template skipped for invalid/clauses/rule_missing: 未配置/未启用模板检查（已跳过） no pass', async () => {
    for (const reason of ['template_invalid', 'clauses_invalid', 'rule_missing'] as const) {
      const result = makeResult({
        items: [],
        templateCheck: makeTemplateCheck({
          template: { templateId: 'tpl-1' },
          templateAccess: 'ok',
          comparisonEnabled: true,
          status: 'skipped',
          reason,
          lockedClauseCount: 0,
          fillableFieldCount: 0,
          locked: { total: 0, passed: 0, changed: 0, missing: 0 },
          fillable: { total: 0, filled: 0, missing: 0 },
        }),
      });
      const built = await buildContractExportDocx('opinion', {
        result,
        decisions: makeDecisionsFile({}),
        snapshot: null,
      });
      const text = visibleText(docXml(built.buffer));
      expect(text).toContain('未配置/未启用模板检查（已跳过）');
      for (const word of NO_PASS_WORDS) expect(text).not.toContain(word);
      expect(text).not.toContain('通过');
    }
  });
});

describe('contract export docx — revised（真实修订+批注）与 clean（接受全部修改）', () => {
  async function buildTableCase() {
    const structure = await loadFixtureStructure('01-table-merged.docx');
    const paraQuote = '交货日期为 2027 年 5 月 20 日，验收日期为 2027 年 5 月 10 日。';
    const paraFinal = '交货日期为 2027 年 5 月 20 日，验收日期为 2027 年 5 月 15 日。';
    const cellQuote = '服务器主机';
    const cellFinal = '服务器主机（含机柜，让步版）';
    const legalQuote = '金额（元）';
    const totalQuote = '合计';
    const items = [
      makeReviewItem({
        reviewPointId: 'rule:delivery-date#cp1',
        ruleId: 'delivery-date',
        category: 'delivery',
        severity: 'high',
        negotiationTier: 'must_hold',
        quote: paraQuote,
        anchor: findQuoteAnchor(structure, paraQuote),
        rationale: '验收日期应晚于交货日期至少 5 日',
        proposedText: paraFinal,
        legalBasisStatus: 'not_found',
        legalBasisRefs: [],
        evidence: [{ kind: 'rule', ruleId: 'delivery-date', title: '交付与验收日期顺序' }],
      }),
      makeReviewItem({
        reviewPointId: 'rule:equipment#cp1',
        ruleId: 'equipment',
        category: 'scope',
        severity: 'medium',
        negotiationTier: 'priority',
        quote: cellQuote,
        anchor: findQuoteAnchor(structure, cellQuote),
        rationale: '设备名称需明确包含配套机柜',
        proposedText: '服务器主机及配套机柜',
        fallbackTexts: [{ tier: 'concede', text: cellFinal }],
        legalBasisStatus: 'not_found',
        legalBasisRefs: [],
        evidence: [{ kind: 'rule', ruleId: 'equipment', title: '设备范围明确' }],
      }),
      makeReviewItem({
        reviewPointId: 'rule:low-priority#cp1',
        ruleId: 'low-priority',
        category: 'scope',
        severity: 'low',
        negotiationTier: 'priority',
        quote: '设备名称',
        anchor: findQuoteAnchor(structure, '设备名称'),
        rationale: '低风险仅需确认，不得混入需法务批注',
        proposedText: '设备名称（可选）',
        legalBasisStatus: 'not_found',
        legalBasisRefs: [],
        needsConfirm: true,
        legalConfirmDefault: false,
        evidence: [{ kind: 'rule', ruleId: 'low-priority', title: '低风险确认项' }],
      }),
      makeReviewItem({
        reviewPointId: 'rule:legal-amount#cp1',
        ruleId: 'legal-amount',
        category: 'payment',
        severity: 'medium',
        negotiationTier: 'legal_confirm',
        quote: legalQuote,
        anchor: findQuoteAnchor(structure, legalQuote),
        rationale: '金额口径需法务确认',
        proposedText: '金额（人民币元）',
        legalBasisStatus: 'found',
        legalBasisRefs: [
          {
            entryId: 'civil-584',
            checksum: 'e'.repeat(64),
            lawName: '中华人民共和国民法典',
            articleNo: '第五百八十四条',
            version: '2026.12',
            quote: '损失赔偿额应当相当于因违约所造成的损失。',
          },
        ],
        legalConfirmDefault: true,
        needsConfirm: false,
        evidence: [{ kind: 'rule', ruleId: 'legal-amount', title: '金额条款需法务确认' }],
      }),
      makeReviewItem({
        reviewPointId: 'rule:ignored#cp1',
        ruleId: 'ignored',
        category: 'scope',
        severity: 'low',
        negotiationTier: 'priority',
        quote: '配套机柜',
        anchor: findQuoteAnchor(structure, '配套机柜'),
        rationale: '已忽略项不加修订和批注',
        proposedText: '机柜',
        legalBasisStatus: 'not_found',
        legalBasisRefs: [],
        legalConfirmDefault: false,
        needsConfirm: true,
        evidence: [{ kind: 'rule', ruleId: 'ignored', title: '已忽略项' }],
      }),
      makeReviewItem({
        reviewPointId: 'rule:total-legal#cp1',
        ruleId: 'total-legal',
        category: 'payment',
        severity: 'high',
        negotiationTier: 'legal_confirm',
        quote: totalQuote,
        anchor: findQuoteAnchor(structure, totalQuote),
        rationale: '合计金额需法务确认并改为总计',
        proposedText: '总计',
        legalBasisStatus: 'not_found',
        legalBasisRefs: [],
        legalConfirmDefault: true,
        needsConfirm: false,
        evidence: [{ kind: 'rule', ruleId: 'total-legal', title: '合计金额条款' }],
      }),
    ];
    const decisions = makeDecisionsFile({
      'rule:delivery-date#cp1': makeDecision({
        reviewPointId: 'rule:delivery-date#cp1',
        status: 'accepted',
        chosenTier: 'must_hold',
        finalText: paraFinal,
        needsLegal: false,
      }),
      'rule:equipment#cp1': makeDecision({
        reviewPointId: 'rule:equipment#cp1',
        status: 'accepted',
        chosenTier: 'concede',
        finalText: cellFinal,
        needsLegal: false,
      }),
      'rule:low-priority#cp1': makeDecision({
        reviewPointId: 'rule:low-priority#cp1',
        status: 'pending',
        chosenTier: 'priority',
        finalText: '设备名称（可选）',
        needsLegal: false,
      }),
      'rule:legal-amount#cp1': makeDecision({
        reviewPointId: 'rule:legal-amount#cp1',
        status: 'pending',
        chosenTier: 'legal_confirm',
        finalText: '金额（人民币元）',
        needsLegal: true,
      }),
      'rule:ignored#cp1': makeDecision({
        reviewPointId: 'rule:ignored#cp1',
        status: 'ignored',
        chosenTier: 'priority',
        finalText: '机柜',
        needsLegal: true, // 即使标记需法务，ignored 也不加批注
      }),
      'rule:total-legal#cp1': makeDecision({
        reviewPointId: 'rule:total-legal#cp1',
        status: 'accepted',
        chosenTier: 'legal_confirm',
        finalText: '总计',
        needsLegal: true,
      }),
    });
    const result = makeResult({
      items,
      templateCheck: makeTemplateCheck({
        template: { templateId: 'tpl-1' },
        templateAccess: 'forbidden',
        comparisonEnabled: true,
        status: 'unavailable',
        reason: 'template_forbidden',
        lockedClauseCount: 3,
        fillableFieldCount: 2,
      }),
    });
    return { structure, result, decisions, paraQuote, paraFinal, cellFinal };
  }

  it('revised has real w:ins/w:del + comments.xml with rationale/severity/tier and B9 separation', async () => {
    const { structure, result, decisions, paraQuote, paraFinal, cellFinal } = await buildTableCase();
    const built = await buildContractExportDocx('revised', {
      result,
      decisions,
      snapshot: null,
      structure,
      timestamp: '2026-12-24T12:00:00.000Z',
    });
    const names = zipNames(built.buffer);
    expect(names).toContain('word/comments.xml');
    const xml = docXml(built.buffer);
    expect(xml).toContain('<w:ins');
    expect(xml).toContain('<w:del');
    expect(xml).toContain('<w:delText');
    expect(xml).toContain('<w:commentRangeStart');
    expect(xml).toContain('<w:commentRangeEnd');
    expect(xml).toContain('<w:commentReference');
    const contentTypes = zipText(built.buffer, '[Content_Types].xml');
    expect(contentTypes).toContain('/word/comments.xml');
    const rels = zipText(built.buffer, 'word/_rels/document.xml.rels');
    expect(rels).toContain('relationships/comments');
    // 被删旧 quote 在 delText，新 finalText 在 ins
    const delText = extractDelTexts(xml).join('');
    const insText = extractInsTexts(xml).join('');
    expect(delText).toContain(paraQuote);
    expect(insText).toContain(paraFinal);
    expect(delText).toContain('服务器主机');
    expect(insText).toContain(cellFinal);
    expect(delText).toContain('合计');
    expect(insText).toContain('总计');
    // 未采纳项不改原文
    expect(delText).not.toContain('金额（元）');
    expect(delText).not.toContain('配套机柜');
    expect(delText).not.toContain('设备名称');
    // 批注含 rationale/severity/档位
    const commentsXml = zipText(built.buffer, 'word/comments.xml');
    const comments = extractCommentTexts(commentsXml);
    const allComments = comments.join('\n');
    expect(allComments).toContain('验收日期应晚于交货日期至少 5 日');
    expect(allComments).toContain('必改');
    expect(allComments).toContain('必须坚持');
    expect(allComments).toContain('设备名称需明确包含配套机柜');
    expect(allComments).toContain('可让步');
    expect(allComments).toContain('已采纳修改');
    expect(allComments).toContain('金额口径需法务确认');
    expect(allComments).toContain('需法务确认');
    expect(allComments).toContain('合计金额需法务确认并改为总计');
    expect(allComments).not.toContain('低风险仅需确认，不得混入需法务批注');
    expect(allComments).not.toContain('低风险确认项');
    expect(allComments).not.toContain('已忽略项不加修订和批注');
    // low+priority 项没被加需法务批注；legal_confirm 项批注存在
    expect(allComments).not.toContain('设备名称（可选）');
    // 模板不可用不写通过结论
    const visible = visibleText(xml);
    for (const word of NO_PASS_WORDS) expect(visible).not.toContain(word);
    expect(visible).not.toContain('采购合同标准模板');
    // 有 pending 需法务确认项时给出人话提示，且内部标识不进正文/批注
    expect(built.warnings.some((w) => w.includes('需法务确认'))).toBe(true);
    for (const bad of ['rule:delivery-date#cp1', 'rule:equipment#cp1', 'civil-584', 'e'.repeat(64), 'checksum：', 'entryId：']) {
      expect(visible).not.toContain(bad);
      expect(allComments).not.toContain(bad);
    }
  });

  it('clean has no revisions/comments, body equals revised accepted-all text, table rows/cells rebuilt', async () => {
    const { structure, result, decisions, paraQuote, paraFinal } = await buildTableCase();
    const revised = await buildContractExportDocx('revised', {
      result,
      decisions,
      snapshot: null,
      structure,
      timestamp: '2026-12-24T12:00:00.000Z',
    });
    const clean = await buildContractExportDocx('clean', {
      result,
      decisions,
      snapshot: null,
      structure,
      timestamp: '2026-12-24T12:00:00.000Z',
    });
    const cleanNames = zipNames(clean.buffer);
    expect(cleanNames).not.toContain('word/comments.xml');
    expect(cleanNames).not.toContain('word/_rels/comments.xml.rels');
    const cleanXml = docXml(clean.buffer);
    expect(cleanXml).not.toMatch(/<w:ins(?=\s|>)/);
    expect(cleanXml).not.toMatch(/<w:del(?=\s|>)/);
    expect(cleanXml).not.toContain('<w:delText');
    expect(cleanXml).not.toContain('<w:commentReference');
    expect(cleanXml).not.toContain('<w:commentRangeStart');
    expect(zipText(clean.buffer, '[Content_Types].xml')).not.toContain('/word/comments.xml');
    expect(zipText(clean.buffer, 'word/_rels/document.xml.rels')).not.toContain('relationships/comments');

    // 清洁版正文 == 修订版接受全部修订后的正文
    const revisedXml = docXml(revised.buffer);
    expect(acceptAllText(revisedXml)).toBe(visibleText(cleanXml));
    const cleanText = visibleText(cleanXml);
    expect(cleanText).toContain(paraFinal);
    expect(cleanText).not.toContain(paraQuote);
    expect(cleanText).toContain('服务器主机（含机柜，让步版）');
    // 未采纳项保持原文
    expect(cleanText).toContain('金额（元）');
    expect(cleanText).toContain('配套机柜');
    expect(cleanText).toContain('总计');

    // 表格按 DocumentTable 重建：4 行 × 3 列，保留合并与单元格文本，不拍平
    expect(extractGridCols(cleanXml)).toBe(3);
    const tables = extractTables(cleanXml);
    expect(tables).toHaveLength(1);
    expect(tables[0]!.rows).toHaveLength(4);
    expect(tables[0]!.rows[0]).toEqual(['序号', '设备名称', '金额（元）']);
    expect(tables[0]!.rows[1]).toEqual(['1', '服务器主机（含机柜，让步版）', '12,000']);
    // 第 3 行是 vMerge continue + 配套机柜 + 3,000；第 4 行是 gridSpan=2 的合计/总计 + 15,000
    expect(tables[0]!.rows[2]).toEqual(['', '配套机柜', '3,000']);
    expect(tables[0]!.rows[3]).toEqual(['总计', '15,000']);
    expect(cleanXml).toContain('<w:vMerge w:val="restart"');
    expect(cleanXml).toContain('<w:gridSpan w:val="2"');
    expect(cleanXml).toContain('<w:tbl>');
    // 修订版表格也保持 4 行 3 列
    const revisedTables = extractTables(revisedXml);
    expect(revisedTables[0]!.rows).toHaveLength(4);
    expect(extractGridCols(revisedXml)).toBe(3);
  });

  it('unlocated accepted items are not auto-applied and appear in appendix + warnings', async () => {
    const structure = makePlainStructure('第一条 合同标的\n\n第二条 交付与验收');
    const item = makeReviewItem({
      reviewPointId: 'rule:missing-quote#cp1',
      ruleId: 'missing-quote',
      quote: '不存在的引用文本',
      anchor: { charStart: 0, charEnd: 5 },
      rationale: '原文无法定位',
      proposedText: '建议的新文本',
      legalBasisStatus: 'not_found',
      legalBasisRefs: [],
      evidence: [{ kind: 'rule', ruleId: 'missing-quote', title: '无法定位的建议' }],
    });
    const decisions = makeDecisionsFile({
      'rule:missing-quote#cp1': makeDecision({
        reviewPointId: 'rule:missing-quote#cp1',
        status: 'accepted',
        chosenTier: 'must_hold',
        finalText: '建议的新文本',
        needsLegal: false,
      }),
    });
    const result = makeResult({ items: [item] });
    const revised = await buildContractExportDocx('revised', {
      result,
      decisions,
      snapshot: null,
      structure,
      timestamp: '2026-12-24T12:00:00.000Z',
    });
    expect(revised.warnings).toHaveLength(1);
    expect(revised.warnings[0]).toContain('未自动应用');
    expect(revised.unappliedCount).toBe(1);
    const revisedXml = docXml(revised.buffer);
    expect(revisedXml).not.toContain('<w:del');
    expect(visibleText(revisedXml)).toContain('未自动应用的建议');
    expect(visibleText(revisedXml)).toContain('建议的新文本');
    const clean = await buildContractExportDocx('clean', {
      result,
      decisions,
      snapshot: null,
      structure,
      timestamp: '2026-12-24T12:00:00.000Z',
    });
    expect(acceptAllText(revisedXml)).toBe(visibleText(docXml(clean.buffer)));
    expect(zipNames(revised.buffer)).not.toContain('word/comments.xml');
    expect(zipNames(clean.buffer)).not.toContain('word/comments.xml');
  });

  it('user edited finalText and fallback concession text are authoritative sources', async () => {
    const structure = makePlainStructure('第一条 付款\n甲方应在验收后 60 日内付款。');
    const quote = '验收后 60 日内付款';
    const item = makeReviewItem({
      reviewPointId: 'rule:pay-term#cp1',
      ruleId: 'pay-term',
      quote,
      anchor: findQuoteAnchor(structure, quote),
      rationale: '账期过长',
      proposedText: '验收后 30 日内付款',
      fallbackTexts: [{ tier: 'concede', text: '验收后 45 日内付款' }],
      legalBasisStatus: 'not_found',
      legalBasisRefs: [],
      evidence: [{ kind: 'rule', ruleId: 'pay-term', title: '账期上限' }],
    });
    const result = makeResult({ items: [item] });
    const edited = makeDecisionsFile({
      'rule:pay-term#cp1': makeDecision({
        reviewPointId: 'rule:pay-term#cp1',
        status: 'accepted',
        chosenTier: 'priority',
        finalText: '验收合格后 20 日内付款（用户编辑）',
        edited: true,
        needsLegal: false,
      }),
    });
    const cleanEdited = await buildContractExportDocx('clean', { result, decisions: edited, structure });
    expect(visibleText(docXml(cleanEdited.buffer))).toContain('验收合格后 20 日内付款（用户编辑）');
    const revisedEdited = await buildContractExportDocx('revised', { result, decisions: edited, structure });
    expect(extractInsTexts(docXml(revisedEdited.buffer)).join('')).toContain('验收合格后 20 日内付款（用户编辑）');
    expect(extractCommentTexts(zipText(revisedEdited.buffer, 'word/comments.xml')).join('')).toContain('用户编辑');

    const fallback = makeDecisionsFile({
      'rule:pay-term#cp1': makeDecision({
        reviewPointId: 'rule:pay-term#cp1',
        status: 'accepted',
        chosenTier: 'concede',
        finalText: '验收后 45 日内付款',
        edited: false,
        needsLegal: false,
      }),
    });
    const cleanFallback = await buildContractExportDocx('clean', { result, decisions: fallback, structure });
    expect(visibleText(docXml(cleanFallback.buffer))).toContain('验收后 45 日内付款');
    const revisedFallback = await buildContractExportDocx('revised', { result, decisions: fallback, structure });
    expect(extractCommentTexts(zipText(revisedFallback.buffer, 'word/comments.xml')).join('')).toContain('可让步');
  });
});

describe('contract export docx — unlocated findings presentation', () => {
  it('renders explicit 原文未定位 text/warnings instead of empty 原文引用/原文 and keeps export plan unapplied', async () => {
    const structure = makePlainStructure('第一条 合同标的\n\n第二条 交付与验收\n\n甲方（盖章）：某公司\n授权代表（签字）：程望舒');
    const item = makeReviewItem({
      reviewPointId: 'rule:missing-clause#cp1',
      ruleId: 'missing-clause',
      quote: '',
      unlocated: true,
      anchor: { charStart: 0, charEnd: 0, verified: false },
      rationale: '缺失条款主题未定位',
      needsConfirm: true,
      escalation: { required: true, reason: '原文未定位' },
      proposedText: '补充缺失条款。',
      legalBasisStatus: 'not_found',
      legalBasisRefs: [],
      evidence: [
        { kind: 'rule', ruleId: 'missing-clause', title: '缺失条款' },
        { kind: 'contract', quote: '', anchor: { charStart: 0, charEnd: 0, verified: false } },
      ],
    });
    const decisions = makeDecisionsFile({
      'rule:missing-clause#cp1': makeDecision({
        reviewPointId: 'rule:missing-clause#cp1',
        status: 'accepted',
        chosenTier: 'must_hold',
        finalText: '补充缺失条款。',
        needsLegal: false,
      }),
    });
    const result = makeResult({ items: [item] });
    for (const kind of ['opinion', 'revised', 'clean'] as const) {
      const built = await buildContractExportDocx(kind, {
        result,
        decisions,
        snapshot: null,
        ...(kind === 'opinion' ? {} : { structure }),
        timestamp: '2026-12-24T12:00:00.000Z',
      });
      const text = visibleText(docXml(built.buffer));
      expect(text).toContain('原文未定位');
      expect(text).not.toMatch(/原文引用：\s*(（|$)/m);
      expect(text).not.toMatch(/原文：\s*(；|$)/m);
      expect(built.warnings.some((warning) => warning.includes('原文未定位'))).toBe(true);
      // 未定位建议不得被应用到签名行：修订/清洁版仍保留原签名行（建议只进文末未自动应用列表）。
      if (kind !== 'opinion') {
        expect(text).toContain('授权代表（签字）：程望舒');
      }
    }
  });
});

describe('contract export docx — 审查日期按本地日期（B3 跨日）', () => {
  it('UTC 跨日时间不在意见书里落到前一天', async () => {
    const iso = '2026-12-31T16:30:00.000Z';
    const result = makeResult({
      items: DEFAULT_OPINION_ITEMS,
      templateCheck: makeTemplateCheck(),
      generatedAt: iso,
    });
    const built = await buildContractExportDocx('opinion', {
      result,
      decisions: DEFAULT_OPINION_DECISIONS,
      snapshot: null,
      timestamp: iso,
    });
    const text = visibleText(docXml(built.buffer));
    const d = new Date(iso);
    const pad = (n: number) => String(n).padStart(2, '0');
    const localDate = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    expect(text).toContain(localDate);
    if (new Date().getTimezoneOffset() === -480) {
      expect(localDate).toBe('2027-01-01');
      expect(text).not.toContain('2026-12-31');
    }
  });
});
