// Item 4's hard check: after a real in-app retrieval, no document body may be
// readable anywhere under dataDir (session jsonl, personal store, logs, caches).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { say, sh } from './lib.mjs';

const dataDir = process.argv[2];
if (!dataDir) {
  say('usage: node 07-grep-nocache.mjs <dataDir>');
  process.exit(2);
}

// Fragments taken verbatim from the chunks the platform returned for the query
// the in-app tool executed (see /tmp/ret.json in the run notes).
const FRAGMENTS = [
  '强烈的责任心是执行力的重要保证，只有具备了较强的责任心',
  '关键在于奖惩制度能否公平公正得到有效的执行',
  '从合同价中提取一定比例的专项质量保证金',
  '墩柱钢筋保护层质量控制保证措施',
  '质量保证金',
];

const files = [];
(function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else files.push(p);
  }
})(dataDir);

say(`dataDir=${dataDir}`);
say(`files=${files.length}`);
for (const file of files) {
  const rel = file.slice(dataDir.length + 1);
  const size = statSync(file).size;
  say(`  ${rel} (${size} B)`);
}

for (const fragment of FRAGMENTS) {
  const hits = files.filter((f) => {
    try { return readFileSync(f).includes(fragment); } catch { return false; }
  });
  say(`fragment ${JSON.stringify(fragment)} -> ${hits.length} file(s)`);
  for (const hit of hits) say(`   HIT: ${hit.slice(dataDir.length + 1)}`);
}

// The scrubbed shape must still be there: hits count + documents, bodies gone.
const jsonl = files.filter((f) => f.includes('sessions') && f.endsWith('.jsonl'));
say(`session jsonl files: ${jsonl.length}`);
for (const file of jsonl) {
  const text = readFileSync(file, 'utf8');
  const lines = text.split('\n').filter(Boolean);
  const toolLines = lines.filter((l) => /knowledge_search|knowledge\.search/.test(l));
  say(`  ${file.slice(dataDir.length + 1)}: ${lines.length} lines, ${toolLines.length} knowledge tool lines`);
  for (const line of toolLines.slice(0, 3)) say(`    ${line.slice(0, 400)}`);
  const knowledgeTurn = lines.filter((l) => /knowledge_turn|citations/.test(l));
  for (const line of knowledgeTurn.slice(0, 3)) say(`    turn: ${line.slice(0, 400)}`);
}
const store = files.filter((f) => /personal[\\/]store\.json$/.test(f) || f.endsWith('store.json'));
say(`personal store files: ${store.length}`);
for (const file of store) {
  say(`  ${file.slice(dataDir.length + 1)}: ${readFileSync(file, 'utf8').slice(0, 300)}`);
}
void sh;
