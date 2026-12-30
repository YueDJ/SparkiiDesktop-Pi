import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DocumentBlock, DocumentStructure } from '../../../packages/connectors/src/document/types.js';
import type { TemplateAccess, TemplateClause, TemplateModel } from '../shared/contract-review/domain.js';

export const FIXTURES_ROOT = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'contract-review');

export function structureFromText(text: string, parserVersion = 'test-struct-v1'): DocumentStructure {
  const blocks: DocumentBlock[] = [];
  let offset = 0;
  let paragraph = 0;
  for (const line of text.split('\n')) {
    const start = offset;
    const end = start + line.length;
    if (line.trim().length > 0) {
      blocks.push({
        id: `b-${paragraph}`,
        kind: paragraph === 0 ? 'heading' : 'paragraph',
        paragraph,
        charStart: start,
        charEnd: end,
        text: line,
      });
    }
    paragraph++;
    offset = end + 1;
  }
  return {
    parserVersion,
    text,
    blocks,
  };
}

export function readFixtureJson<T = any>(relativePath: string): T {
  return JSON.parse(readFileSync(join(FIXTURES_ROOT, relativePath), 'utf8')) as T;
}

export interface WireTemplate {
  template_id?: string;
  template_access?: string;
  version?: string;
  comparison_enabled?: unknown;
  dataset_id?: string;
  document_id?: string;
  document_name?: string;
  clauses?: Array<{
    clause_no: number;
    text: string;
    locked: boolean;
    fillable: boolean;
    fillable_fields?: string[];
  }>;
  locked_clauses?: Array<{ clause_no: number; title?: string; excerpt?: string }>;
  fillable_fields?: Array<{
    key: string;
    label: string;
    clause_no: number;
    group?: string;
    required?: boolean;
  }>;
  locked_clause_count?: number;
  fillable_field_count?: number;
}

/** 模拟 W1 adapter 的模板模型转换（仅测试用；受限态清空 arrays/name/version）。 */
export function templateModelFromWire(wire: WireTemplate): TemplateModel {
  const access = (wire.template_access === 'forbidden' || wire.template_access === 'missing'
    ? wire.template_access
    : 'ok') as TemplateAccess;
  const comparisonEnabled = typeof wire.comparison_enabled === 'boolean' ? wire.comparison_enabled : null;
  if (access !== 'ok') {
    return {
      templateId: wire.template_id,
      comparisonEnabled,
      templateAccess: access,
      lockedClauseCount: typeof wire.locked_clause_count === 'number' ? wire.locked_clause_count : 0,
      fillableFieldCount: typeof wire.fillable_field_count === 'number' ? wire.fillable_field_count : 0,
      clauses: [],
      lockedClauses: [],
      fillableFields: [],
    };
  }
  const clauses: TemplateClause[] = (wire.clauses ?? []).map((clause) => ({
    clauseNo: clause.clause_no,
    text: clause.text,
    locked: clause.locked,
    fillable: clause.fillable,
    fillableFields: clause.fillable_fields ?? [],
  }));
  const lockedClauses = (wire.locked_clauses ?? []).map((locked) => ({
    clauseNo: locked.clause_no,
    ...(locked.title !== undefined ? { title: locked.title } : {}),
    ...(locked.excerpt !== undefined ? { excerpt: locked.excerpt } : {}),
  }));
  const fillableFields = (wire.fillable_fields ?? []).map((field) => ({
    key: field.key,
    label: field.label,
    clauseNo: field.clause_no,
    ...(field.group !== undefined ? { group: field.group } : {}),
    ...(field.required !== undefined ? { required: field.required } : {}),
  }));
  return {
    templateId: wire.template_id,
    documentName: wire.document_name,
    version: wire.version,
    comparisonEnabled,
    templateAccess: 'ok',
    lockedClauseCount: clauses.filter((clause) => clause.locked).length,
    fillableFieldCount: fillableFields.length,
    clauses,
    lockedClauses,
    fillableFields,
  };
}

export function loadTemplateFixture(name: string): TemplateModel {
  const fixture = readFixtureJson<{ payload: WireTemplate }>(`config/${name}.json`);
  return templateModelFromWire(fixture.payload);
}

export function loadGoldenTemplate(goldenName: string): TemplateModel {
  const wire = readFixtureJson<WireTemplate>(`golden/${goldenName}/template-snapshot.json`);
  return templateModelFromWire(wire);
}

export function loadGoldenExpected(goldenName: string): any {
  return readFixtureJson(`golden/${goldenName}/expected.json`);
}

export function loadGoldenText(goldenName: string): string {
  return readFileSync(join(FIXTURES_ROOT, 'golden', goldenName, 'contract.txt'), 'utf8');
}

export function normalizeGoldenContractType(tag: string): string {
  if (tag === 'bim_consulting') return 'bim';
  if (tag === 'software_development') return 'software';
  return tag;
}
