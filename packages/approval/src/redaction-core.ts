import * as crypto from 'node:crypto';

export interface RedactionPattern {
  hash: string;
  length: number;
}

export interface RedactionSnapshot {
  patterns: RedactionPattern[];
  characters: Set<string>;
  physicalNewline: boolean;
  marker: string;
}

export interface RegisterResult {
  snapshot: RedactionSnapshot;
  patternsChanged: boolean;
  charactersChanged: boolean;
  physicalNewlineChanged: boolean;
}

export const DEFAULT_MARKERS = ['[已删除]', '[REDACTED]', '[removed]'] as const;

const sha256Fast = (crypto as unknown as {
  hash?: (algorithm: string, data: string, encoding: 'hex' | 'base64') => string;
}).hash;

export function fingerprintText(value: string): string {
  if (typeof sha256Fast === 'function') return sha256Fast('sha256', value, 'hex');
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function patternKey(pattern: RedactionPattern): string {
  return `${pattern.length}:${pattern.hash}`;
}

export function redactionVariants(value: string): string[] {
  const variants = [value, JSON.stringify(value).slice(1, -1)];
  if (/[\r\n]/.test(value)) {
    for (const fragment of value.split(/\r\n|\r|\n/).filter(Boolean)) {
      variants.push(fragment, JSON.stringify(fragment).slice(1, -1));
    }
  }
  return variants;
}

const characterMembershipCache = new WeakMap<ReadonlySet<string>, Map<string, boolean>>();
const asciiMembershipCache = new WeakMap<ReadonlySet<string>, Int8Array>();
// 所有 JSON 转义变体（\" \\ \/ \b \f \n \r \t \uXXXX）可能引入的字符；不得因字符集预筛漏掉转义形态。
const JSON_ESCAPE_ALPHABET = new Set<string>([
  ...Array.from('"\\/bfnrtu'),
  ...Array.from('0123456789abcdefABCDEF'),
]);

function isRegisteredCharacter(characters: ReadonlySet<string>, value: string): boolean {
  if (JSON_ESCAPE_ALPHABET.has(value)) return true;
  let cache = characterMembershipCache.get(characters);
  if (!cache) {
    cache = new Map<string, boolean>();
    characterMembershipCache.set(characters, cache);
  }
  const cached = cache.get(value);
  if (cached !== undefined) return cached;
  const allowed = characters.has(fingerprintText(value));
  cache.set(value, allowed);
  return allowed;
}

export function findMatches(
  text: string,
  patterns: readonly RedactionPattern[],
  characters?: ReadonlySet<string>,
): Array<{ start: number; length: number }> {
  if (!text || patterns.length === 0) return [];
  const byLength = new Map<number, Set<string>>();
  for (const pattern of patterns) {
    const hashes = byLength.get(pattern.length) ?? new Set<string>();
    hashes.add(pattern.hash);
    byLength.set(pattern.length, hashes);
  }
  const lengths = [...byLength.keys()].filter((length) => length <= text.length).sort((a, b) => b - a);
  const matches: Array<{ start: number; length: number }> = [];
  let runs: Array<{ start: number; end: number }> | null = null;
  if (characters && characters.size > 0) {
    const allowed = new Uint8Array(text.length);
    let asciiCache = asciiMembershipCache.get(characters);
    if (!asciiCache) {
      asciiCache = new Int8Array(128).fill(-1);
      asciiMembershipCache.set(characters, asciiCache);
    }
    for (let index = 0; index < text.length;) {
      const codeUnit = text.charCodeAt(index);
      if (codeUnit < 128) {
        let hit = asciiCache[codeUnit]!;
        if (hit < 0) {
          hit = isRegisteredCharacter(characters, String.fromCharCode(codeUnit)) ? 1 : 0;
          asciiCache[codeUnit] = hit;
        }
        if (hit === 1) allowed[index] = 1;
        index += 1;
        continue;
      }
      const codePoint = text.codePointAt(index)!;
      const width = codePoint > 0xffff ? 2 : 1;
      const unit = text.slice(index, index + width);
      if (isRegisteredCharacter(characters, unit)) {
        for (let offset = 0; offset < width; offset += 1) allowed[index + offset] = 1;
      }
      index += width;
    }
    runs = [];
    let runStart = -1;
    for (let index = 0; index <= text.length; index += 1) {
      const isAllowed = index < text.length && allowed[index] === 1;
      if (isAllowed && runStart < 0) runStart = index;
      if (!isAllowed && runStart >= 0) {
        runs.push({ start: runStart, end: index });
        runStart = -1;
      }
    }
  }
  for (const length of lengths) {
    const hashes = byLength.get(length)!;
    if (runs) {
      for (const run of runs) {
        if (run.end - run.start < length) continue;
        for (let start = run.start; start + length <= run.end; start += 1) {
          if (hashes.has(fingerprintText(text.slice(start, start + length)))) matches.push({ start, length });
        }
      }
    } else {
      for (let start = 0; start + length <= text.length; start += 1) {
        if (hashes.has(fingerprintText(text.slice(start, start + length)))) matches.push({ start, length });
      }
    }
  }
  return matches.sort((a, b) => b.length - a.length || a.start - b.start);
}

export function solveMarker(
  patterns: readonly RedactionPattern[],
  characters: ReadonlySet<string>,
  candidates: readonly string[] = DEFAULT_MARKERS,
): string {
  const safe = (candidate: string): boolean => candidate.length > 0
    && Array.from(candidate).every((character) => !characters.has(fingerprintText(character)))
    && findMatches(candidate, patterns).length === 0;
  const named = candidates.find(safe);
  if (named) return named;
  for (let codePoint = 0x25a0; codePoint <= 0x10ffff; codePoint += 1) {
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue;
    const candidate = String.fromCodePoint(codePoint).repeat(3);
    if (safe(candidate)) return candidate;
  }
  throw new Error('无法生成安全的隐私脱敏标记');
}

export function sortPatterns(patterns: readonly RedactionPattern[]): RedactionPattern[] {
  return [...new Map(patterns.map((pattern) => [patternKey(pattern), pattern])).values()]
    .sort((a, b) => b.length - a.length || a.hash.localeCompare(b.hash));
}

export function snapshotFromParts(
  patterns: readonly RedactionPattern[],
  characters: Iterable<string>,
  physicalNewline = false,
  options: { candidates?: readonly string[]; markerError?: string } = {},
): RedactionSnapshot {
  if (!Array.isArray(patterns)) throw new Error('隐私脱敏登记数据损坏');
  for (const pattern of patterns) {
    if (!pattern || typeof pattern.hash !== 'string' || !/^[0-9a-f]{64}$/.test(pattern.hash)
      || !Number.isSafeInteger(pattern.length) || pattern.length <= 0) {
      throw new Error('隐私脱敏登记数据损坏');
    }
  }
  const characterSet = new Set<string>();
  for (const character of characters) {
    if (typeof character !== 'string' || !/^[0-9a-f]{64}$/.test(character)) {
      throw new Error('隐私脱敏登记数据损坏');
    }
    characterSet.add(character);
  }
  if (typeof physicalNewline !== 'boolean') throw new Error('隐私脱敏登记数据损坏');
  const sortedPatterns = sortPatterns(patterns);
  let marker: string;
  try {
    marker = solveMarker(sortedPatterns, characterSet, options.candidates ?? DEFAULT_MARKERS);
  } catch (error) {
    if (options.markerError) throw new Error(options.markerError);
    throw error;
  }
  return { patterns: sortedPatterns, characters: characterSet, physicalNewline, marker };
}

export function mergeSnapshotParts(
  left: { patterns: readonly RedactionPattern[]; characters: Iterable<string>; physicalNewline: boolean },
  right: { patterns: readonly RedactionPattern[]; characters: Iterable<string>; physicalNewline: boolean },
): { patterns: RedactionPattern[]; characters: Set<string>; physicalNewline: boolean } {
  return {
    patterns: sortPatterns([...left.patterns, ...right.patterns]),
    characters: new Set<string>([...left.characters, ...right.characters]),
    physicalNewline: left.physicalNewline || right.physicalNewline,
  };
}

export function registerTexts(snapshot: RedactionSnapshot, texts: readonly string[]): RegisterResult {
  const values = [...new Set(texts.filter((text) => typeof text === 'string' && text.length > 0))];
  if (!values.length) {
    return { snapshot, patternsChanged: false, charactersChanged: false, physicalNewlineChanged: false };
  }
  const existingPatterns = new Map(snapshot.patterns.map((pattern) => [patternKey(pattern), pattern]));
  const existingCharacters = new Set(snapshot.characters);
  let patternsChanged = false;
  let charactersChanged = false;
  let nextPhysicalNewline = snapshot.physicalNewline;
  for (const value of values) {
    for (const character of Array.from(value)) {
      const hash = fingerprintText(character);
      if (!existingCharacters.has(hash)) {
        existingCharacters.add(hash);
        charactersChanged = true;
      }
    }
    if (/[\r\n]/.test(value)) {
      if (!nextPhysicalNewline) {
        nextPhysicalNewline = true;
      }
    }
    for (const variant of redactionVariants(value)) {
      if (!variant) continue;
      const pattern = { hash: fingerprintText(variant), length: variant.length };
      const key = patternKey(pattern);
      if (!existingPatterns.has(key)) {
        existingPatterns.set(key, pattern);
        patternsChanged = true;
      }
    }
  }
  const physicalNewlineChanged = nextPhysicalNewline !== snapshot.physicalNewline;
  if (!patternsChanged && !charactersChanged && !physicalNewlineChanged) {
    return { snapshot, patternsChanged: false, charactersChanged: false, physicalNewlineChanged: false };
  }
  const nextPatterns = sortPatterns([...existingPatterns.values()]);
  const nextCharacters = new Set(existingCharacters);
  return {
    snapshot: {
      patterns: nextPatterns,
      characters: nextCharacters,
      physicalNewline: nextPhysicalNewline,
      marker: solveMarker(nextPatterns, nextCharacters),
    },
    patternsChanged,
    charactersChanged,
    physicalNewlineChanged,
  };
}

export function containsWithSnapshot(snapshot: RedactionSnapshot, text: string): boolean {
  return findMatches(text, snapshot.patterns, snapshot.characters).length > 0;
}

export function containsAcrossRecordsWithSnapshot(snapshot: RedactionSnapshot, text: string): boolean {
  return findMatches(text, snapshot.patterns, snapshot.characters).some(({ start, length }) => {
    const value = text.slice(start, start + length);
    return /[\r\n]/.test(value) && /[^\r\n]/.test(value);
  });
}

export function redactWithSnapshot(
  snapshot: RedactionSnapshot,
  text: string,
  marker = snapshot.marker,
  errorMessage = '隐私脱敏输出仍包含登记模式',
): string {
  if (!text || !snapshot.patterns.length) return text;
  const selected: Array<{ start: number; length: number }> = [];
  for (const match of findMatches(text, snapshot.patterns, snapshot.characters)) {
    if (selected.some((other) => match.start < other.start + other.length && other.start < match.start + match.length)) continue;
    selected.push(match);
  }
  selected.sort((a, b) => a.start - b.start);
  let output = '';
  let cursor = 0;
  for (const match of selected) {
    output += text.slice(cursor, match.start) + marker;
    cursor = match.start + match.length;
  }
  output += text.slice(cursor);
  if (findMatches(output, snapshot.patterns, snapshot.characters).length > 0) throw new Error(errorMessage);
  return output;
}

export function registryFingerprintParts(
  patterns: readonly RedactionPattern[],
  characters: Iterable<string>,
  physicalNewline: boolean,
): string {
  const canonical = JSON.stringify({
    patterns: sortPatterns(patterns).map((pattern) => ({ hash: pattern.hash, length: pattern.length })),
    characters: [...new Set(characters)].sort(),
    physicalNewline: Boolean(physicalNewline),
  });
  return fingerprintText(canonical);
}

export function registryFingerprint(snapshot: RedactionSnapshot): string {
  return registryFingerprintParts(snapshot.patterns, snapshot.characters, snapshot.physicalNewline);
}
