/**
 * 内置 seed 加载：静态 JSON import，全程 fail loud。
 */
import rawSeed from './general-rules.json';
import { adaptSeedDocument } from './adapter.js';
import { validateSeedDocument, type SeedDocument } from './schema.js';
import type { SeedRuleSet } from '../rules/schema.js';

let cachedDocument: SeedDocument | null = null;
let cachedSet: SeedRuleSet | null = null;

export function getSeedDocument(): SeedDocument {
  if (!cachedDocument) {
    cachedDocument = validateSeedDocument(rawSeed);
  }
  return cachedDocument;
}

export function loadSeed(): SeedRuleSet {
  if (!cachedSet) {
    cachedSet = adaptSeedDocument(getSeedDocument());
  }
  return cachedSet;
}

export function getSeedVersion(): string {
  return getSeedDocument().seedVersion;
}
