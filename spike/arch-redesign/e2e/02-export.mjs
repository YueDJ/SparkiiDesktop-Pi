/**
 * 真机复现 2/3 — 用**产品同一条路径**把复制出来的项目导成 docx。
 *
 *   node spike/arch-redesign/e2e/02-export.mjs <projectDir> <out.docx>
 *
 * `buildExportChapters()`（surface/export-sections.ts）→ `compileDocx()`
 * （electron/main/security/docx-compile-service.ts）。只有 Electron 外壳
 * （workspaceRead / 占位图渲染 / 受控写盘）换成直接读盘；正文与编译器都是导出时真跑的那份。
 * 与之前 visual-batch 那几批的 render-export.ts 同口径，只是改成用 Node 22 的 type stripping 跑，
 * 不再需要 esbuild 打包。
 */
import { register } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../../..');
register(pathToFileURL(join(ROOT, 'spike/arch-redesign/tsloader.mjs')).href);

const SURFACE = pathToFileURL(join(ROOT, 'apps/desktop/agents/bid-writing/surface/')).href;
const ELECTRON = pathToFileURL(join(ROOT, 'apps/desktop/electron/main/security/')).href;
const SHARED = pathToFileURL(join(ROOT, 'apps/desktop/shared/')).href;
const { buildExportChapters } = await import(`${SURFACE}export-sections.ts`);
const { compileDocx } = await import(`${ELECTRON}docx-compile-service.ts`);
const { resolveCompileProfile } = await import(`${ELECTRON}docx-compile-profile.ts`);
const { parsePendingRef, pendingFigureRef } = await import(`${SHARED}figures/figure-placeholder.ts`);
const { figureKindOfSpecType } = await import(`${SHARED}figure-size.ts`);

const [projectDir, outPath] = process.argv.slice(2);
if (!projectDir || !outPath) {
  console.error('usage: node 02-export.mjs <projectDir> <out.docx>');
  process.exit(2);
}

const project = JSON.parse(readFileSync(join(projectDir, 'project.json'), 'utf8'));
const manuscriptDir = join(projectDir, 'output', 'manuscript');
const read = async (file) => {
  const full = join(manuscriptDir, file);
  return existsSync(full) ? readFileSync(full, 'utf8') : '';
};

/** 素材占位 `pending:名称?建议` → 本次导出的真实占位图（与主进程 preparePendingFigures 同口径）。 */
const rewritePending = (markdown) =>
  markdown.replace(/\]\((pending:[^)\n]+)\)/g, (whole, ref) => {
    const parsed = parsePendingRef(ref);
    if (!parsed) return whole;
    const rel = pendingFigureRef(parsed.name);
    return existsSync(join(projectDir, 'output', rel)) ? `](${rel})` : whole;
  });

const built = await buildExportChapters(project.chapters ?? [], read);
const sections = built.chapters.map((section) => ({ ...section, markdown: rewritePending(section.markdown) }));

/** 图类型：`output/figures/<name>.json` 里就是 spec 的 `type`；占位图靠 `pending-` 前缀认。 */
function kindOf(ref) {
  const base = ref.split('/').pop().replace(/\.png$/i, '');
  if (base.startsWith('pending-')) return 'pending';
  const sourcePath = join(projectDir, 'output', 'figures', `${base}.json`);
  if (!existsSync(sourcePath)) return 'unknown';
  try {
    return figureKindOfSpecType(JSON.parse(readFileSync(sourcePath, 'utf8')).type);
  } catch {
    return 'unknown';
  }
}

const images = [];
for (const section of sections) {
  for (const match of section.markdown.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
    const ref = match[1].trim();
    if (images.some((image) => image.ref === ref)) continue;
    const rel = ref.replace(/^\.\//, '').replace(/\\/g, '/');
    const candidate = rel.startsWith('figures/') ? join(projectDir, 'output', rel) : join(manuscriptDir, rel);
    if (existsSync(candidate)) images.push({ ref, data: readFileSync(candidate), kind: kindOf(ref) });
  }
}

const started = Date.now();
const profile = await resolveCompileProfile(async (rel) => {
  const full = join(projectDir, rel);
  return existsSync(full) ? readFileSync(full, 'utf8') : undefined;
});
const compiled = await compileDocx(sections, images, String(project.name ?? '投标文件'), profile.profile);
if (!compiled.ok || !compiled.docx) {
  console.error('compile failed:', compiled.error);
  process.exit(1);
}
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, compiled.docx);

const summary = {
  project: project.name,
  sections: sections.map((section) => ({ title: section.title, number: section.number ?? null, chars: section.markdown.length })),
  images: images.map((image) => `${image.ref} [${image.kind}]`),
  warnings: [...built.warnings, ...profile.warnings, ...compiled.warnings],
  ms: Date.now() - started,
  docxBytes: compiled.docx.length,
};
writeFileSync(outPath.replace(/\.docx$/, '.summary.json'), JSON.stringify(summary, null, 2), 'utf8');
console.log(JSON.stringify({ sections: summary.sections.length, images: summary.images, warnings: summary.warnings, ms: summary.ms, bytes: summary.docxBytes }, null, 2));
