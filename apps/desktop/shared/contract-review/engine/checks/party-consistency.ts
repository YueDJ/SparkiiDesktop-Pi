import type { CheckerContext, CheckerOutcome } from '../types.js';
import { extractPartyDeclarations } from '../extract-elements.js';
import { passOutcome } from './helpers.js';

function compactName(name: string): string {
  return name.normalize('NFKC').replace(/\s+/g, '').trim();
}

export function checkPartyConsistency(ctx: CheckerContext): CheckerOutcome {
  const declarations = extractPartyDeclarations(ctx.structure, ctx.clauses);
  const params = ctx.checkPoint.checker?.params ?? {};
  const checkLegalName = params.check_legal_name !== false;
  const aliasBlacklist = params.alias_blacklist !== false && params.aliasBlacklist !== false;
  const aliases = (ctx.company?.aliases ?? [])
    .map((alias) => compactName(alias))
    .filter((alias) => alias.length > 0);
  const legalName = ctx.company?.legalName ? compactName(ctx.company.legalName) : '';

  const findings: CheckerOutcome['findings'] = [];
  const flagged = new Set<string>();

  // 1) 同一角色在首部/签署页名称不一致（全称/简称混用）
  for (const role of ['甲方', '乙方'] as const) {
    const decls = declarations.filter((decl) => decl.role === role);
    if (decls.length < 2) continue;
    const firstName = compactName(decls[0]!.name);
    const distinct = decls.filter((decl) => compactName(decl.name) !== firstName);
    for (const decl of distinct) {
      const key = `${decl.role}|${compactName(decl.name)}|${decl.anchor.charStart}`;
      if (flagged.has(key)) continue;
      flagged.add(key);
      findings.push({
        quote: decl.quote,
        anchor: decl.anchor,
        rationale: `${role}名称在合同不同位置不一致：首部为「${decls[0]!.name}」，${decl.isSignature ? '签署页' : '后文'}为「${decl.name}」，应使用营业执照登记全称。`,
        details: {
          role,
          firstName: decls[0]!.name,
          declaredName: decl.name,
          kind: 'name_mismatch',
        },
      });
    }
  }

  // 2) aliases 黑名单：主体名称中出现公司简称/别名而非全称
  if (aliasBlacklist && aliases.length > 0) {
    for (const decl of declarations) {
      const compact = compactName(decl.name);
      for (const alias of aliases) {
        if (compact === alias && legalName && legalName !== alias) {
          const key = `${decl.role}|${compact}|${decl.anchor.charStart}`;
          if (flagged.has(key)) continue;
          flagged.add(key);
          findings.push({
            quote: decl.quote,
            anchor: decl.anchor,
            rationale: `主体名称使用了公司简称/别名「${decl.name}」，应使用营业执照登记全称「${ctx.company?.legalName ?? alias}」。`,
            details: { role: decl.role, declaredName: decl.name, alias, kind: 'alias_blacklist' },
          });
          break;
        }
        if (compact.includes(alias) && compact !== alias && legalName && compact !== legalName) {
          const key = `${decl.role}|${compact}|${decl.anchor.charStart}`;
          if (flagged.has(key)) continue;
          flagged.add(key);
          findings.push({
            quote: decl.quote,
            anchor: decl.anchor,
            rationale: `主体名称「${decl.name}」包含公司简称/别名「${alias}」，未使用营业执照登记全称「${ctx.company?.legalName}」。`,
            details: { role: decl.role, declaredName: decl.name, alias, kind: 'alias_blacklist' },
          });
          break;
        }
      }
    }
  }

  // 3) 配置了 legalName 时，若我方声明名称既不是全称也不是其别名（明显错写）——只在有别名黑名单命中时报告，
  //    未配置 / 不匹配的第三方名称不当作事实。
  void checkLegalName;

  if (findings.length === 0) {
    return passOutcome(ctx, {
      declarations: declarations.length,
      parties: declarations.map((decl) => ({ role: decl.role, name: decl.name, isSignature: decl.isSignature })),
    });
  }
  const first = findings[0]!;
  return {
    status: 'fail',
    quote: first.quote,
    anchor: first.anchor,
    details: { issues: findings.length, first: first.details },
    findings,
  };
}
