import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const surfaceDir = join(desktopRoot, 'agents', 'contract-review', 'surface');

function read(rel: string): string {
  return readFileSync(join(surfaceDir, rel), 'utf8');
}

describe('P1-3 LegacySurface lazy loading contract', () => {
  it('only LazyLegacy dynamically imports LegacySurface (no static imports elsewhere)', () => {
    const files = [
      'index.tsx',
      'components/LegacyView.tsx',
      'components/LazyLegacy.tsx',
    ];
    for (const file of files) {
      const src = read(file);
      const staticImport = /import\s+(?:type\s+)?[^;]*?from\s+['"][^'"]*LegacySurface/.test(src)
        || /import\s+['"][^'"]*LegacySurface/.test(src);
      if (file === 'components/LazyLegacy.tsx') {
        expect(read(file)).toContain("import('../LegacySurface.js')");
        expect(staticImport).toBe(false);
      } else {
        expect(staticImport, file).toBe(false);
        expect(src, file).not.toMatch(/from\s*['"][^'"]*LegacySurface/);
      }
    }
    expect(read('index.tsx')).toContain("from './components/LazyLegacy.js'");
    expect(read('components/LegacyView.tsx')).toContain("from './LazyLegacy.js'");
  });

  it('researchSandbox has no production reference/construction; windows-sandbox research module stays', () => {
    const mainDir = join(desktopRoot, 'electron', 'main');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
          if (readFileSync(full, 'utf8').includes('researchSandbox')) offenders.push(full);
        }
      }
    };
    walk(mainDir);
    expect(offenders).toEqual([]);
    expect(existsSync(join(mainDir, 'security', 'windows-sandbox.ts'))).toBe(true);
  });

  it('Vite manifest (when renderer built) keeps LegacySurface in a lazy chunk outside main entry', () => {
    const manifestPath = join(desktopRoot, 'dist', '.vite', 'manifest.json');
    if (!existsSync(manifestPath)) return;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, {
      file: string; isEntry?: boolean; isDynamicEntry?: boolean; imports?: string[]; dynamicImports?: string[];
    }>;
    const legacyKey = Object.keys(manifest).find((key) => key.includes('LegacySurface.tsx'));
    expect(legacyKey, 'LegacySurface manifest key').toBeTruthy();
    const legacy = manifest[legacyKey!]!;
    expect(legacy.isDynamicEntry).toBe(true);
    expect(legacy.file).toMatch(/LegacySurface-.*\.js$/);
    const indexEntry = manifest['index.html']!;
    expect(indexEntry.dynamicImports ?? []).toContain(legacyKey);
    expect(indexEntry.file).not.toBe(legacy.file);
    const legacyFull = join(desktopRoot, 'dist', legacy.file);
    expect(existsSync(legacyFull)).toBe(true);
    expect(statSync(legacyFull).size).toBeGreaterThan(1000);
    const mainText = readFileSync(join(desktopRoot, 'dist', indexEntry.file), 'utf8');
    // LegacySurface's docx report helper must not be inlined into the main entry chunk.
    expect(mainText).not.toContain('captureReportHtml');
  });
});
