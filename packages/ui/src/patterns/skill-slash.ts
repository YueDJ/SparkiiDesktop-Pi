const DEST_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME_PREFIX_RE = /^([a-z0-9]+(?:-[a-z0-9]+)*)/;
const MAX_NAME_LENGTH = 64;

/**
 * Longest known skill name that the text starts with and that ends on a token boundary.
 * Skill names are not limited to the destName grammar — the tender-radar skills are snake_case
 * (`explain_score`), which the grammar rejects, so `/explain_score …` used to be truncated to
 * `explain`. Callers pass the skills they actually loaded instead of loosening the shared grammar
 * for every agent.
 */
function matchKnownSkill(afterSlash: string, knownSkills?: readonly string[]): string | null {
  if (!knownSkills?.length) return null;
  let best: string | null = null;
  for (const skill of knownSkills) {
    if (typeof skill !== 'string' || skill.length === 0 || skill.length > MAX_NAME_LENGTH) continue;
    if (!afterSlash.startsWith(skill)) continue;
    const next = afterSlash.charAt(skill.length);
    if (next !== '' && !/^\s$/.test(next)) continue;
    if (best === null || skill.length > best.length) best = skill;
  }
  return best;
}

/** The original grammar: dash-separated lowercase tokens only. */
function matchDestName(afterSlash: string): string | null {
  const nameMatch = NAME_PREFIX_RE.exec(afterSlash);
  if (!nameMatch) return null;
  const name = nameMatch[1];
  if (name.length < 1 || name.length > MAX_NAME_LENGTH || !DEST_NAME_RE.test(name)) return null;
  return name;
}

export function parseLeadingSkillSlash(
  text: string,
  knownSkills?: readonly string[],
): { name: string; rest: string } | null {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('/')) return null;
  const afterSlash = trimmed.slice(1);
  const name = matchKnownSkill(afterSlash, knownSkills) ?? matchDestName(afterSlash);
  if (!name) return null;
  const afterName = afterSlash.slice(name.length);
  if (afterName === '') return { name, rest: '' };
  if (!/^\s/.test(afterName)) return null;
  return { name, rest: afterName.slice(1) };
}
