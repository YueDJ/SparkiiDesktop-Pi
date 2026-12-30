/** Process CPU time (ms) excludes OS preemption on oversubscribed parallel CI workers. */
function cpuMs(): number {
  // threadCpuUsage measures only this main thread (excludes OS preemption and background GC threads).
  const usage = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : process.cpuUsage();
  return (usage.user + usage.system) / 1000;
}
import { describe, expect, it } from 'vitest';
import { findSimilarPairIndexes, findSimilarPairIndexesCooperative, trigramGrams, type SimilarRow } from '../electron/main/memory/consolidation.js';
import { trigramSimilarity } from '../electron/main/memory/ops.js';

function row(id: string, text: string, idx: number, over: Partial<SimilarRow> = {}): SimilarRow {
  return { id, scope: 'user', file_ref: 'f', updated_at: idx, text, ...over };
}

function legacyPairIndexes(rows: readonly SimilarRow[], limit = 6): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  const used = new Set<string>();
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = i + 1; j < rows.length; j += 1) {
      const a = rows[i]!;
      const b = rows[j]!;
      if (a.scope !== b.scope || a.file_ref !== b.file_ref) continue;
      if (used.has(a.id) || used.has(b.id)) continue;
      if (trigramSimilarity(a.text, b.text) < 0.85) continue;
      pairs.push([i, j]);
      used.add(a.id);
      used.add(b.id);
      if (pairs.length >= limit) return pairs;
    }
  }
  return pairs;
}

function legacySimilarityFromGrams(ga: Set<string>, gb: Set<string>): number {
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter += 1;
  return inter / Math.max(1, ga.size + gb.size - inter);
}

describe('P1-4 findSimilarPairs grouping + gram prefilter equivalence', () => {
  it('handles whitespace, case, short and empty strings with exact old similarity semantics', () => {
    const fixtures: Array<[string, string, number]> = [
      ['a b c d e f g h i j', 'abcdefghij', 1],
      ['Hello World', 'helloworld', 1],
      ['a   b\tc\n', 'ABC', 1],
      ['中文记忆测试', '中文记忆测试！', 0.8],
      ['short', 'shor', 2 / 3],
      ['', '', 1],
      ['😀😁😂', '😀😁', 0.5],
    ];
    for (const [left, right, expected] of fixtures) {
      expect(trigramSimilarity(left, right), `${left}/${right}`).toBeCloseTo(expected, 10);
      expect(legacySimilarityFromGrams(trigramGrams(left), trigramGrams(right)), `${left}/${right}`).toBeCloseTo(expected, 10);
    }
    const rows = [
      row('a', 'a b c d e f g h i j', 0),
      row('b', 'abcdefghij', 1), // same group, sim=1.0
      row('c', 'A B C D E F G H I J', 2),
      row('d', '中文记忆测试', 3),
      row('e', '😀😁😂', 4),
      row('f', '', 5),
      row('g', '', 6),
      row('h', 'other group', 7, { file_ref: 'other' }),
      row('i', 'a b c d e f g h i j', 8, { file_ref: 'other' }),
    ];
    expect(findSimilarPairIndexes(rows)).toEqual(legacyPairIndexes(rows));
    expect(findSimilarPairIndexes(rows).length).toBeGreaterThan(0);
  });

  it('random property: new candidate filter is a superset of old >=0.85 and final pairs sequence matches', () => {
    let seed = 123456789;
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const alphabet = ['a', 'b', 'c', ' ', 'A', '中', '😀', 'x', 'y'];
    const makeText = () => {
      const len = Math.floor(random() * 14);
      let out = '';
      for (let i = 0; i < len; i += 1) out += alphabet[Math.floor(random() * alphabet.length)]!;
      return out;
    };
    for (let trial = 0; trial < 120; trial += 1) {
      const n = 1 + Math.floor(random() * 18);
      const rows: SimilarRow[] = [];
      for (let i = 0; i < n; i += 1) {
        rows.push(row(`id-${trial}-${i}`, makeText(), i, {
          scope: random() < 0.5 ? 'user' : 'project:p',
          file_ref: random() < 0.7 ? 'f' : 'g',
        }));
      }
      const limit = 1 + Math.floor(random() * 8);
      // Verify every old >=0.85 pair in same group is allowed by the new filter (prefilter superset).
      for (let i = 0; i < rows.length; i += 1) {
        for (let j = i + 1; j < rows.length; j += 1) {
          if (rows[i]!.scope !== rows[j]!.scope || rows[i]!.file_ref !== rows[j]!.file_ref) continue;
          if (trigramSimilarity(rows[i]!.text, rows[j]!.text) < 0.85) continue;
          const ga = trigramGrams(rows[i]!.text);
          const gb = trigramGrams(rows[j]!.text);
          expect(Math.min(ga.size, gb.size) / Math.max(ga.size, gb.size)).toBeGreaterThanOrEqual(0.85);
          expect(legacySimilarityFromGrams(ga, gb)).toBeGreaterThanOrEqual(0.85);
        }
      }
      expect(findSimilarPairIndexes(rows, limit)).toEqual(legacyPairIndexes(rows, limit));
    }
  });

  it('groups by scope+file_ref and merges candidates in original (i,j) order', () => {
    const text = 'configuration configuration configuration';
    const rows = [
      row('a0', text, 0, { file_ref: 'f1' }),
      row('b0', text, 1, { file_ref: 'f2' }),
      row('a1', text, 2, { file_ref: 'f1' }),
      row('b1', text, 3, { file_ref: 'f2' }),
      row('a2', text, 4, { file_ref: 'f1' }),
      row('c0', text, 5, { file_ref: 'f1', scope: 'other' }),
      row('c1', text, 6, { file_ref: 'f1', scope: 'other' }),
    ];
    const result = findSimilarPairIndexes(rows, 10);
    expect(result).toEqual(legacyPairIndexes(rows, 10));
    for (const [i, j] of result) {
      expect(rows[i]!.scope).toBe(rows[j]!.scope);
      expect(rows[i]!.file_ref).toBe(rows[j]!.file_ref);
    }
  });

  it('single-group 10k all-similar rows return legacy first 6 pairs with bounded work/memory', async () => {
    for (const text of ['same memory text repeated', '']) {
      const rows: SimilarRow[] = [];
      for (let i = 0; i < 10_000; i += 1) rows.push(row(`single-${i}`, text, i));
      const started = performance.now();
      const syncPairs = findSimilarPairIndexes(rows, 6);
      const syncElapsed = performance.now() - started;
      expect(syncPairs).toEqual(legacyPairIndexes(rows, 6));
      expect(syncPairs).toEqual([[0, 1], [2, 3], [4, 5], [6, 7], [8, 9], [10, 11]]);
      // The old candidate-collection rewrite would enumerate ~50M pairs here (GB memory/OOM).
      expect(syncElapsed).toBeLessThan(1_000);

      let sliceStart = cpuMs();
      let maxSlice = 0;
      const yieldNow = async () => {
        const now = cpuMs();
        maxSlice = Math.max(maxSlice, now - sliceStart);
        await new Promise<void>((resolve) => setImmediate(resolve));
        sliceStart = cpuMs();
      };
      const cooperativePairs = await findSimilarPairIndexesCooperative(rows, 6, { sliceMs: 6, yieldNow });
      maxSlice = Math.max(maxSlice, cpuMs() - sliceStart);
      expect(cooperativePairs).toEqual(syncPairs);
      expect(maxSlice).toBeLessThan(100);
    }
  });

  it('10k rows across many low-similarity groups yields in slices with max sync slice <100ms and order equivalence', async () => {
    const rows: SimilarRow[] = [];
    for (let g = 0; g < 100; g += 1) {
      for (let i = 0; i < 100; i += 1) {
        const token = `${String(g).padStart(2, '0')}-${String(i).padStart(3, '0')}-${String((g * 37 + i * 91) % 997).padStart(3, '0')}`;
        rows.push(row(`id-${g}-${i}`, token, rows.length, {
          scope: `s-${g % 5}`,
          file_ref: `f-${g}`,
        }));
      }
    }
    let sliceStart = cpuMs();
    let maxSlice = 0;
    let yields = 0;
    const yieldNow = async () => {
      const now = cpuMs();
      maxSlice = Math.max(maxSlice, now - sliceStart);
      yields += 1;
      await new Promise<void>((resolve) => setImmediate(resolve));
      sliceStart = cpuMs();
    };
    const pairs = await findSimilarPairIndexesCooperative(rows, 6, { sliceMs: 4, yieldNow });
    maxSlice = Math.max(maxSlice, cpuMs() - sliceStart);
    expect(yields).toBeGreaterThan(0);
    expect(maxSlice).toBeLessThan(100);
    expect(pairs).toEqual(findSimilarPairIndexes(rows, 6));
    expect(pairs.length).toBeLessThanOrEqual(6);
    const sorted = [...pairs].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    expect(pairs).toEqual(sorted);
    for (const [i, j] of pairs) {
      expect(rows[i]!.scope).toBe(rows[j]!.scope);
      expect(rows[i]!.file_ref).toBe(rows[j]!.file_ref);
    }
  });
});
