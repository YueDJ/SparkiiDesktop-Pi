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
  'apps/desktop/shared/contract-review/seed/general-rules.json',
);
const lawPath = resolve(
  repoRoot,
  'apps/desktop/shared/contract-review/law/library.json',
);
const configRoot = resolve(
  repoRoot,
  'apps/desktop/test/fixtures/contract-review/config',
);

const errors = [];
const assert = (cond, msg) => {
  if (!cond) errors.push(msg);
};

function parseJsonFile(path, label) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    errors.push(`${label}: invalid JSON (${err.message})`);
    return null;
  }
}

const seed = parseJsonFile(seedPath, 'seed/general-rules.json');
const law = parseJsonFile(lawPath, 'law/library.json');
if (!seed || !law) {
  console.error(`FAILED (${errors.length}):`);
  for (const e of errors) console.error(' -', e);
  process.exit(1);
}

const seedRules = seed.rules;
const seedById = new Map(seedRules.map((r) => [r.id, r]));
const seedIds = new Set(seedById.keys());
assert(seedRules.length === 45, `seed must have 45 rules (got ${seedRules.length})`);
assert(seedIds.size === seedRules.length, 'seed rule ids must be unique');

const lawById = new Map(law.entries.map((e) => [e.entry_id, e]));
const lawByKey = new Map(
  law.entries.map((e) => [`${e.law_name}|${e.article_no}`, e]),
);

// W0 freeze §4 #2: golden/domain uses the internal ContractType closed set while
// the seed JSON carries the legacy labels for two business-line types.
const INTERNAL_TYPE_BY_SEED = new Map([
  ['bim_consulting', 'bim'],
  ['software_development', 'software'],
]);
function internalRuleTypes(rule) {
  const types = Array.isArray(rule.contractTypes) ? rule.contractTypes : [];
  return types.map((t) => (t === '*' ? '*' : INTERNAL_TYPE_BY_SEED.get(t) ?? t));
}
function applicableRules(type, role) {
  return seedRules
    .filter((r) => {
      const ct = internalRuleTypes(r);
      const roles = Array.isArray(r.roles) ? r.roles : [];
      if (!(ct.includes('*') || ct.includes(type))) return false;
      return roles.includes('*') || roles.includes(role);
    })
    .map((r) => r.id);
}

// First library-matching legal_basis_ref in seed checkpoint order after dedup.
function expectedLegalBasis(rule) {
  const seen = new Set();
  for (const cp of rule._desktop?.checkpoints ?? []) {
    for (const ref of cp.legal_basis_refs ?? []) {
      const key = `${ref.law_name}|${ref.article_no}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = lawByKey.get(key);
      if (entry) {
        return {
          entryId: entry.entry_id,
          checksum: entry.checksum,
          lawName: entry.law_name,
          articleNo: entry.article_no,
          version: law.version,
        };
      }
    }
  }
  return null;
}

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
// Spec §3.3.1 / §4.3.1 B12 internal ContractType closed set.
const expectedTypes = new Set([
  'bim',
  'software',
  'procurement',
  'subcontract',
  'nda',
  'service',
  'sales',
  'lease',
  'other',
]);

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

function validateTemplateShape(id, tpl, allowedAccess) {
  assert(tpl && typeof tpl === 'object', `${id}: template fixture must be object`);
  if (!tpl || typeof tpl !== 'object') return;
  assert(typeof tpl.template_id === 'string' && tpl.template_id, `${id}: template_id missing`);
  assert(
    allowedAccess.includes(tpl.template_access),
    `${id}: bad template_access ${tpl.template_access}`,
  );
  assert(typeof tpl.version === 'string' && tpl.version, `${id}: template version missing`);
  assert(
    typeof tpl.comparison_enabled === 'boolean',
    `${id}: comparison_enabled missing`,
  );

  if (tpl.template_access === 'ok') {
    assert(Array.isArray(tpl.clauses) && tpl.clauses.length >= 3, `${id}: ok template clauses missing`);
    if (Array.isArray(tpl.clauses)) {
      for (const c of tpl.clauses) {
        for (const k of ['clause_no', 'text', 'locked', 'fillable', 'fillable_fields']) {
          assert(k in c, `${id}: template clause missing ${k}`);
        }
      }
    }
    assert(Array.isArray(tpl.locked_clauses), `${id}: locked_clauses missing`);
    assert(Array.isArray(tpl.fillable_fields), `${id}: fillable_fields missing`);
    assert(typeof tpl.dataset_id === 'string', `${id}: dataset_id missing`);
    assert(typeof tpl.document_id === 'string', `${id}: document_id missing`);
    assert(typeof tpl.document_name === 'string', `${id}: document_name missing`);
  } else {
    // Restricted ACL shape: no arrays or document metadata may leak.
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

const stats = [];
const tableCheck = [];
const goldenTemplateAccesses = new Set();
for (const id of cases) {
  const dir = join(goldenRoot, id);
  const expectedPath = join(dir, 'expected.json');
  if (!existsSync(expectedPath)) {
    errors.push(`${id}: missing expected.json`);
    continue;
  }
  const exp = parseJsonFile(expectedPath, `${id}/expected.json`);
  if (!exp) continue;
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
  let legalBasisFilled = 0;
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
        f.tier === rule.defaultTier,
        `${id}/${f.ruleId}: tier ${f.tier} != seed defaultTier ${rule.defaultTier}`,
      );
    }

    const expectedBasis = expectedLegalBasis(rule);
    if (f.legalBasis) {
      legalBasisFilled++;
      const b = f.legalBasis;
      for (const k of ['entryId', 'checksum', 'lawName', 'articleNo', 'version']) {
        assert(typeof b[k] === 'string' && b[k], `${id}/${f.ruleId}: legalBasis.${k} missing`);
      }
      const entry = lawById.get(b.entryId);
      assert(entry, `${id}/${f.ruleId}: legalBasis entryId ${b.entryId} not in law library`);
      if (entry) {
        assert(
          b.checksum === entry.checksum,
          `${id}/${f.ruleId}: legalBasis checksum ${b.checksum} != law ${entry.checksum}`,
        );
        assert(
          b.lawName === entry.law_name,
          `${id}/${f.ruleId}: legalBasis lawName ${b.lawName} != law ${entry.law_name}`,
        );
        assert(
          b.articleNo === entry.article_no,
          `${id}/${f.ruleId}: legalBasis articleNo ${b.articleNo} != law ${entry.article_no}`,
        );
      }
      assert(
        b.version === law.version,
        `${id}/${f.ruleId}: legalBasis version ${b.version} != law version ${law.version}`,
      );
      assert(
        !('legalBasisPending' in f),
        `${id}/${f.ruleId}: legalBasis must not coexist with legalBasisPending`,
      );
      if (expectedBasis) {
        assert(
          JSON.stringify(b) === JSON.stringify(expectedBasis),
          `${id}/${f.ruleId}: legalBasis does not match first seed legal_basis_ref`,
        );
      } else {
        errors.push(`${id}/${f.ruleId}: legalBasis filled without library-matching seed ref`);
      }
    } else {
      assert(
        f.legalBasisPending === true,
        `${id}/${f.ruleId}: missing legalBasis must keep legalBasisPending: true`,
      );
      assert(
        !expectedBasis,
        `${id}/${f.ruleId}: seed has library-matching legal_basis_refs but legalBasis missing`,
      );
    }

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
    const ct = internalRuleTypes(rule);
    assert(
      ct.includes('*') || ct.includes(exp.contractType),
      `${id}/${f.ruleId}: rule not applicable to contractType`,
    );
    const roles = Array.isArray(rule.roles) ? rule.roles : [];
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
      const tpl = parseJsonFile(tplPath, `${id}/${exp.templateFixture}`);
      if (tpl) {
        validateTemplateShape(`${id}/${exp.templateFixture}`, tpl, ['ok', 'forbidden', 'missing']);
        goldenTemplateAccesses.add(tpl.template_access);
      }
    }
  }

  stats.push({
    id,
    contractType: exp.contractType,
    myRole: exp.myRole,
    chineseChars: chineseCount,
    findings: exp.requiredFindings.length,
    legalBasisFilled,
    rules: [...new Set(seenRuleIds)].join(','),
    traps: exp.traps.join(','),
    applicable: `${expectedA.length}/${expectedB.length}`,
    template: exp.templateFixture ? 'yes' : 'no',
    file: existsSync(docxPath) ? 'contract.docx' : 'contract.txt',
  });
}

// Validate config template-wire fixtures and require ok/forbidden/missing/disabled coverage.
const configTemplateModes = new Set();
const templateFiles = readdirSync(configRoot)
  .filter((name) => /^template-.*\.json$/.test(name))
  .sort();
for (const name of templateFiles) {
  const wrapped = parseJsonFile(join(configRoot, name), `config/${name}`);
  if (!wrapped) continue;
  assert(wrapped.kind === 'template-wire', `config/${name}: kind must be template-wire`);
  const payload = wrapped.payload;
  assert(payload && typeof payload === 'object', `config/${name}: payload missing`);
  if (!payload) continue;

  const invalidMissingComparison = name === 'template-invalid-missing-comparison-enabled.json';
  const invalidMissingVersion = name === 'template-invalid-missing-version.json';
  const invalidMissingClauses = name === 'template-ok-clauses-missing.json';
  if (invalidMissingComparison) {
    assert(!('comparison_enabled' in payload), `config/${name}: must omit comparison_enabled`);
    continue;
  }
  if (invalidMissingVersion) {
    assert(!('version' in payload), `config/${name}: must omit version`);
    continue;
  }
  if (invalidMissingClauses) {
    assert(!('clauses' in payload), `config/${name}: must omit clauses`);
    continue;
  }

  assert(
    ['ok', 'forbidden', 'missing'].includes(payload.template_access),
    `config/${name}: bad template_access ${payload.template_access}`,
  );
  assert(
    typeof payload.comparison_enabled === 'boolean',
    `config/${name}: comparison_enabled missing`,
  );
  if (payload.template_access === 'ok') {
    assert(typeof payload.template_id === 'string' && payload.template_id, `config/${name}: template_id missing`);
    assert(typeof payload.version === 'string' && payload.version, `config/${name}: version missing`);
    assert(
      typeof payload.dataset_id === 'string' &&
        typeof payload.document_id === 'string' &&
        typeof payload.document_name === 'string',
      `config/${name}: ok template document metadata missing`,
    );
    assert(Array.isArray(payload.clauses) && payload.clauses.length > 0, `config/${name}: ok clauses missing`);
    assert(Array.isArray(payload.locked_clauses), `config/${name}: locked_clauses missing`);
    assert(Array.isArray(payload.fillable_fields), `config/${name}: fillable_fields missing`);
    if (payload.comparison_enabled === false) configTemplateModes.add('disabled');
    else configTemplateModes.add('ok');
  } else {
    assert(
      !('clauses' in payload) && !('locked_clauses' in payload) && !('fillable_fields' in payload),
      `config/${name}: restricted template must not expose arrays`,
    );
    assert(
      !('document_name' in payload) && !('dataset_id' in payload) && !('document_id' in payload),
      `config/${name}: restricted template must not expose document metadata`,
    );
    if ('locked_clause_count' in payload) {
      assert(typeof payload.locked_clause_count === 'number', `config/${name}: locked_clause_count type`);
    }
    if ('fillable_field_count' in payload) {
      assert(typeof payload.fillable_field_count === 'number', `config/${name}: fillable_field_count type`);
    }
    configTemplateModes.add(payload.template_access);
  }
}
for (const mode of ['ok', 'forbidden', 'missing', 'disabled']) {
  assert(
    configTemplateModes.has(mode),
    `config template fixtures must cover ${mode} (missing)`,
  );
}

console.log('=== golden fixture self-check ===');
for (const s of stats) {
  console.log(
    `${s.id} | ${s.file} | ${s.contractType} | ${s.myRole} | zh=${s.chineseChars} | findings=${s.findings} (legalBasis=${s.legalBasisFilled}) | traps=${s.traps} | rules=${s.rules} | applicable(a/b)=${s.applicable} | template=${s.template}`,
  );
}
if (tableCheck.length) console.log('tables:', tableCheck.join('; '));
console.log(
  `templates: golden=[${[...goldenTemplateAccesses].sort().join(', ')}] config=[${[...configTemplateModes].sort().join(', ')}]`,
);
if (errors.length) {
  console.error(`\nFAILED (${errors.length}):`);
  for (const e of errors) console.error(' -', e);
  process.exit(1);
}
console.log(
  `\nOK: ${cases.length} cases, ${seedIds.size} seed rules, ${law.entries.length} law entries, all checks passed.`,
);
