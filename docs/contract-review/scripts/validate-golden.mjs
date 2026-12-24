// Offline self-check for contract-review golden fixtures v0.
// Usage: node docs/contract-review/scripts/validate-golden.mjs
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const seedPath = resolve(
  repoRoot,
  '../contract-seed-v0/apps/desktop/shared/contract-review/seed/general-rules.json',
);
const seed = JSON.parse(readFileSync(seedPath, 'utf8'));
const seedById = new Map(seed.rules.map((r) => [r.id, r]));
const seedIds = new Set(seedById.keys());

const goldenRoot = resolve(
  repoRoot,
  'apps/desktop/test/fixtures/contract-review/golden',
);
const cases = [
  'golden-bim-01',
  'golden-software-01',
  'golden-procurement-01',
  'golden-subcontract-01',
  'golden-nda-01',
];
const allowedTraps = new Set([
  'amount-case-mismatch',
  'payment-percent-sum',
  'date-order',
  'party-consistency',
  'wording-prohibited',
  'template-lock-changed',
  'template-fillable-missing',
  'template-mismatch',
]);
const expectedTypes = new Set([
  'bim_consulting',
  'software_development',
  'procurement',
  'subcontract',
  'nda',
]);

const errors = [];
const assert = (cond, msg) => {
  if (!cond) errors.push(msg);
};

function unzipEntry(buf, wantedName) {
  let off = 0;
  while (off + 30 <= buf.length) {
    if (buf.readUInt32LE(off) !== 0x04034b50) break;
    const flags = buf.readUInt16LE(off + 6);
    const method = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const dataStart = off + 30 + nameLen + extraLen;
    const compressed = buf.subarray(dataStart, dataStart + compSize);
    if (name === wantedName) {
      if (method === 0) return compressed;
      if (method === 8) return inflateRawSync(compressed);
      throw new Error(`unsupported zip method ${method} (flags ${flags})`);
    }
    off = dataStart + compSize;
  }
  return null;
}

function docxTextAndTables(path) {
  const buf = readFileSync(path);
  const xml = unzipEntry(buf, 'word/document.xml');
  if (!xml) throw new Error(`word/document.xml not found in ${path}`);
  const doc = xml.toString('utf8');
  const text = [...doc.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)]
    .map((m) =>
      m[1]
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>'),
    )
    .join('\n');
  const tables = [...doc.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>/g)].map((m) => {
    const rows = [...m[0].matchAll(/<w:tr>[\s\S]*?<\/w:tr>/g)];
    const cols = rows.length
      ? [...rows[0][0].matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].length
      : 0;
    return { rows: rows.length, cols };
  });
  return { text, tables };
}

function normalize(s) {
  return s
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .replace(/\p{P}/gu, '')
    .toLowerCase();
}

function applicableRules(type, role) {
  return seed.rules
    .filter((r) => {
      const ct = r._desktop.contract_types;
      const roles = r._desktop.roles;
      if (!(ct.includes('*') || ct.includes(type))) return false;
      return roles.includes('*') || roles.includes(role);
    })
    .map((r) => r.id);
}

const stats = [];
const tableCheck = [];
for (const id of cases) {
  const dir = join(goldenRoot, id);
  const expectedPath = join(dir, 'expected.json');
  const exp = JSON.parse(readFileSync(expectedPath, 'utf8'));
  assert(exp.schemaVersion === 1, `${id}: schemaVersion must be 1`);
  assert(exp.id === id, `${id}: id mismatch ${exp.id}`);
  assert(exp.redacted === true, `${id}: redacted must be true`);
  assert(expectedTypes.has(exp.contractType), `${id}: bad contractType ${exp.contractType}`);
  assert(['party_a', 'party_b'].includes(exp.myRole), `${id}: bad myRole ${exp.myRole}`);
  assert(
    exp.expectedContractType && exp.expectedContractType.value === exp.contractType,
    `${id}: expectedContractType mismatch`,
  );

  const txtPath = join(dir, 'contract.txt');
  const docxPath = join(dir, 'contract.docx');
  let rawText = '';
  if (existsSync(txtPath)) rawText = readFileSync(txtPath, 'utf8');
  else if (existsSync(docxPath)) {
    const extracted = docxTextAndTables(docxPath);
    rawText = extracted.text;
    if (exp.tables?.length) {
      exp.tables.forEach((t) => {
        assert(t.fixture === 'contract.docx', `${id}: table fixture must be contract.docx`);
        assert(extracted.tables[0], `${id}: no table found in docx`);
        if (extracted.tables[0]) {
          tableCheck.push(`${id}: table ${extracted.tables[0].rows}x${extracted.tables[0].cols}`);
          assert(
            extracted.tables[0].rows === t.expectRows,
            `${id}: expectRows ${t.expectRows} != actual ${extracted.tables[0].rows}`,
          );
          assert(
            extracted.tables[0].cols === t.expectCols,
            `${id}: expectCols ${t.expectCols} != actual ${extracted.tables[0].cols}`,
          );
        }
      });
    }
  } else {
    errors.push(`${id}: missing contract.txt/docx`);
    continue;
  }
  const normText = normalize(rawText);
  const chineseCount = (rawText.match(/[\u4e00-\u9fff]/g) || []).length;
  const clauseHeadings = [...rawText.matchAll(/^第(\d+)条/gm)].map((m) => `第${m[1]}条`);
  assert(clauseHeadings.length >= 10, `${id}: too few numbered clauses (${clauseHeadings.length})`);
  assert(
    chineseCount >= 1500 && chineseCount <= 3200,
    `${id}: Chinese char count ${chineseCount} outside 1500-3200`,
  );

  const seenRuleIds = [];
  for (const f of exp.requiredFindings) {
    const rule = seedById.get(f.ruleId);
    assert(rule, `${id}: unknown ruleId ${f.ruleId}`);
    if (!rule) continue;
    seenRuleIds.push(f.ruleId);
    assert(
      f.severity === rule.severity,
      `${id}/${f.ruleId}: severity ${f.severity} != seed ${rule.severity}`,
    );
    if (f.tier) {
      assert(
        f.tier === rule.default_tier,
        `${id}/${f.ruleId}: tier ${f.tier} != seed default_tier ${rule.default_tier}`,
      );
    }
    assert(!f.legalBasis, `${id}/${f.ruleId}: must not fabricate legalBasis`);
    assert(
      f.legalBasisPending === true,
      `${id}/${f.ruleId}: legalBasisPending must be true`,
    );
    assert(
      rawText.includes(f.quote),
      `${id}/${f.ruleId}: quote not literal substring: ${f.quote}`,
    );
    assert(
      normText.includes(normalize(f.quote)),
      `${id}/${f.ruleId}: quote not normalized substring: ${f.quote}`,
    );
    assert(
      clauseHeadings.includes(f.clauseNo),
      `${id}/${f.ruleId}: clauseNo ${f.clauseNo} not found in contract`,
    );
    const ct = rule._desktop.contract_types;
    assert(
      ct.includes('*') || ct.includes(exp.contractType),
      `${id}/${f.ruleId}: rule not applicable to contractType`,
    );
    const roles = rule._desktop.roles;
    assert(
      roles.includes('*') || roles.includes(exp.myRole),
      `${id}/${f.ruleId}: rule filtered out for myRole ${exp.myRole}`,
    );
  }
  assert(exp.requiredFindings.length >= 3 && exp.requiredFindings.length <= 6, `${id}: requiredFindings count must be 3-6`);
  assert(
    exp.requiredFindings.every((f) => seedIds.has(f.ruleId)),
    `${id}: requiredFindings contains unknown ruleId`,
  );

  assert(exp.expectedElements && typeof exp.expectedElements === 'object', `${id}: missing expectedElements`);
  assert('amount' in exp.expectedElements, `${id}: expectedElements.amount missing`);
  assert(Array.isArray(exp.expectedElements.paymentNodes), `${id}: expectedElements.paymentNodes missing`);

  assert(Array.isArray(exp.traps) && exp.traps.length >= 1, `${id}: traps missing`);
  for (const t of exp.traps) {
    assert(allowedTraps.has(t), `${id}: trap ${t} not in spec §6.2 names`);
  }

  assert(Array.isArray(exp.forbiddenCitations), `${id}: forbiddenCitations missing`);
  assert(
    exp.forbiddenCitations.some((c) => c.lawName === '中华人民共和国合同法'),
    `${id}: forbiddenCitations must include 合同法`,
  );

  const expectedA = applicableRules(exp.contractType, 'party_a');
  const expectedB = applicableRules(exp.contractType, 'party_b');
  assert(expectedA.length >= 5, `${id}: party_a applicable rules < 5`);
  assert(expectedB.length >= 5, `${id}: party_b applicable rules < 5`);
  assert(
    JSON.stringify(exp.stanceExpectations?.party_a) === JSON.stringify(expectedA),
    `${id}: stanceExpectations.party_a mismatch (len ${exp.stanceExpectations?.party_a?.length} vs ${expectedA.length})`,
  );
  assert(
    JSON.stringify(exp.stanceExpectations?.party_b) === JSON.stringify(expectedB),
    `${id}: stanceExpectations.party_b mismatch (len ${exp.stanceExpectations?.party_b?.length} vs ${expectedB.length})`,
  );
  assert(
    expectedB.includes('pay-004') && !expectedA.includes('pay-004') &&
      expectedB.includes('ip-002') && !expectedA.includes('ip-002') &&
      expectedB.includes('scope-003') && !expectedA.includes('scope-003') &&
      expectedB.includes('scope-004') && !expectedA.includes('scope-004'),
    `${id}: party_b-only rules difference not reflected`,
  );

  if (exp.templateFixture) {
    const tplPath = join(dir, exp.templateFixture);
    assert(existsSync(tplPath), `${id}: templateFixture file missing`);
    if (existsSync(tplPath)) {
      const tpl = JSON.parse(readFileSync(tplPath, 'utf8'));
      assert(typeof tpl.template_id === 'string' && tpl.template_id, `${id}: template_id missing`);
      assert(['ok', 'forbidden', 'missing'].includes(tpl.template_access), `${id}: bad template_access`);
      assert(typeof tpl.version === 'string' && tpl.version, `${id}: template version missing`);
      assert(typeof tpl.comparison_enabled === 'boolean', `${id}: comparison_enabled missing`);
      if (tpl.template_access === 'ok') {
        assert(Array.isArray(tpl.clauses) && tpl.clauses.length >= 3, `${id}: ok template clauses missing`);
        assert(Array.isArray(tpl.locked_clauses), `${id}: locked_clauses missing`);
        assert(Array.isArray(tpl.fillable_fields), `${id}: fillable_fields missing`);
        assert(typeof tpl.dataset_id === 'string', `${id}: dataset_id missing`);
        assert(typeof tpl.document_id === 'string', `${id}: document_id missing`);
        assert(typeof tpl.document_name === 'string', `${id}: document_name missing`);
        for (const c of tpl.clauses) {
          for (const k of ['clause_no', 'text', 'locked', 'fillable', 'fillable_fields']) {
            assert(k in c, `${id}: template clause missing ${k}`);
          }
        }
      } else {
        assert(
          !('clauses' in tpl) && !('locked_clauses' in tpl) && !('fillable_fields' in tpl),
          `${id}: restricted template must not expose arrays`,
        );
        assert(
          !('document_name' in tpl) && !('dataset_id' in tpl) && !('document_id' in tpl),
          `${id}: restricted template must not expose document metadata`,
        );
        assert(
          typeof tpl.locked_clause_count === 'number' &&
            typeof tpl.fillable_field_count === 'number',
          `${id}: restricted template counts missing`,
        );
      }
    }
  }

  stats.push({
    id,
    contractType: exp.contractType,
    myRole: exp.myRole,
    chineseChars: chineseCount,
    findings: exp.requiredFindings.length,
    rules: [...new Set(seenRuleIds)].join(','),
    traps: exp.traps.join(','),
    applicable: `${expectedA.length}/${expectedB.length}`,
    template: exp.templateFixture ? 'yes' : 'no',
    file: existsSync(docxPath) ? 'contract.docx' : 'contract.txt',
  });
}

console.log('=== golden fixture self-check ===');
for (const s of stats) {
  console.log(
    `${s.id} | ${s.file} | ${s.contractType} | ${s.myRole} | zh=${s.chineseChars} | findings=${s.findings} | traps=${s.traps} | rules=${s.rules} | applicable(a/b)=${s.applicable} | template=${s.template}`,
  );
}
if (tableCheck.length) console.log('tables:', tableCheck.join('; '));
if (errors.length) {
  console.error(`\nFAILED (${errors.length}):`);
  for (const e of errors) console.error(' -', e);
  process.exit(1);
}
console.log(`\nOK: ${cases.length} cases, ${seedIds.size} seed rules, all checks passed.`);
