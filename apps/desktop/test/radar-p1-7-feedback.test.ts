import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sparkiiDark, sparkiiLight } from '../../../packages/theme/src/sparkii.js';

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(here, '..');

function filesUnder(root: string, suffix: RegExp): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(full, suffix));
    else if (suffix.test(entry.name)) out.push(full);
  }
  return out;
}

function relative(file: string): string {
  return file.slice(desktopRoot.length + 1).replace(/\\/g, '/');
}

describe('P1-7 §9.2 feedback channels: no native dialogs, shared feedback only, readable light/dark', () => {
  it('radar surface + main radar files never call alert/confirm/showMessageBox and P1 surface does not render RadarToast', () => {
    const surfaceDir = resolve(desktopRoot, 'agents/tender-radar/surface');
    const mainDir = resolve(desktopRoot, 'electron/main');
    const files = [
      ...filesUnder(surfaceDir, /\.(?:ts|tsx)$/),
      ...filesUnder(mainDir, /^(?:radar-|tender-radar-|external-service-registration).*\.ts$/),
    ];
    const forbidden = [
      /\bdialog\s*\.\s*showMessageBox\s*\(/,
      /\bwindow\s*\.\s*alert\s*\(/,
      /\bwindow\s*\.\s*confirm\s*\(/,
      /\bwindow\s*\.\s*prompt\s*\(/,
      /(?<![\w.$])alert\s*\(/,
      /(?<![\w.$])confirm\s*\(/,
    ];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const pattern of forbidden) {
        expect(source, `${relative(file)} matches ${pattern}`).not.toMatch(pattern);
      }
    }
    const index = readFileSync(resolve(surfaceDir, 'index.tsx'), 'utf8');
    expect(index).toContain('NoticeToast');
    expect(index).toContain("from '../../../shared/feedback/index.js'");
    // No P1 surface file may render the private RadarToast (definition file kept only for legacy tests)
    // and no P1 surface TS/TSX may keep the old state-banner / error-text channels.
    for (const file of filesUnder(surfaceDir, /\.(?:ts|tsx)$/)) {
      const source = readFileSync(file, 'utf8');
      const name = relative(file);
      if (!name.endsWith('/surface/components/radar-toast.tsx')) {
        expect(source, `${name} renders/imports RadarToast`).not.toMatch(/RadarToast/);
      }
      expect(source, `${name} uses old state-banner channel`).not.toMatch(/state-banner/);
      expect(source, `${name} uses old error-text channel`).not.toMatch(/error-text/);
    }
  });

  it('error/status tones use --fb-* tokens with AA contrast in both light and dark themes', () => {
    const parse = (value: string): [number, number, number] => {
      const hex = value.replace('#', '');
      const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
      return [0, 2, 4].map((index) => parseInt(full.slice(index, index + 2), 16)) as [number, number, number];
    };
    const luminance = ([r, g, b]: [number, number, number]): number => {
      const channel = (raw: number) => {
        const value = raw / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const contrast = (foreground: string, background: string): number => {
      const first = luminance(parse(foreground));
      const second = luminance(parse(background));
      return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
    };
    for (const [name, theme] of [['light', sparkiiLight], ['dark', sparkiiDark]] as const) {
      const { surface, surfaceSubtle, text, textSecondary, risk, ok } = theme.color;
      for (const [label, fg, bg, minimum] of [
        ['error text/surface', risk, surface, 4.5],
        ['error text/decision card', risk, surfaceSubtle, 4.5],
        ['body text/surface', text, surface, 4.5],
        ['detail text/decision card', textSecondary, surfaceSubtle, 4.5],
        ['ok text/surface', ok, surface, 4.5],
      ] as const) {
        expect(contrast(fg, bg), `${name} ${label} (${fg} on ${bg})`).toBeGreaterThanOrEqual(minimum);
      }
    }
    const feedbackCss = readFileSync(resolve(desktopRoot, 'shared/feedback/feedback.css'), 'utf8');
    expect(feedbackCss).toContain('--fb-risk: var(--bw-risk, var(--red,');
    const radarCss = readFileSync(resolve(desktopRoot, 'agents/tender-radar/surface/radar.css'), 'utf8');
    const p1Css = radarCss.slice(radarCss.indexOf('P1-2 read path'));
    expect(p1Css).not.toMatch(/#[0-9a-fA-F]{3,6}\b/);
    expect(p1Css).not.toMatch(/\brgba?\(/);
  });
});
