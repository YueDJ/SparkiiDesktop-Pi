import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_SHAPES,
  findCredentialMatches,
  findPrivacyViolations,
  scrubCredentialShapes,
} from '../../shared/diagnostics/privacy-rules.mjs';
import { foldSensitiveText } from '../../shared/diagnostics/path-fold.mjs';

describe('shared diagnostics privacy rules / path fold (W1)', () => {
  it('defines the five credential shapes and scrubs positive fixtures without killing sk-learn', () => {
    expect(CREDENTIAL_SHAPES.map((shape) => shape.id)).toEqual([
      'platform-ticket', 'bare-sk', 'bearer', 'assignment', 'userinfo',
    ]);
    const input = [
      'ticket sk-spk-ABCDEF123456',
      'legacy spk_legacy_secret_123',
      'bare sk-12345678 and sk-proj-abcdef123456',
      'word sk-learn should stay',
      'Authorization: Bearer abc.def.ghi',
      'api_key=sk-live-secret password: hunter2',
      'postgres://user:pass@db.example.com/app',
    ].join(' | ');
    const output = scrubCredentialShapes(input, '<REDACTED>');
    expect(output).toContain('word sk-learn should stay');
    expect(output).not.toContain('sk-spk-ABCDEF123456');
    expect(output).not.toContain('spk_legacy_secret_123');
    expect(output).not.toContain('sk-12345678');
    expect(output).not.toContain('sk-proj-abcdef123456');
    expect(output).not.toContain('abc.def.ghi');
    expect(output).not.toContain('sk-live-secret');
    expect(output).not.toContain('hunter2');
    expect(output).not.toContain('pass@db.example.com');
    expect(output).toContain('api_key=<REDACTED>');
    const matches = findCredentialMatches(input);
    expect(new Set(matches.map((item) => item.shape))).toEqual(new Set([
      'platform-ticket', 'bare-sk', 'bearer', 'assignment', 'userinfo',
    ]));
    expect(matches.some((item) => item.match === 'sk-learn')).toBe(false);
  });

  it('static privacy violations detect credentials, paths, filenames with semantic domains', () => {
    expect(findPrivacyViolations('api_key=sk-live-secret', { domain: 'data' }).some((v) => v.rule === 'credential')).toBe(true);
    expect(findPrivacyViolations('C:\\Users\\alice\\Documents\\secret.docx', { domain: 'data' }).some((v) => v.rule === 'path')).toBe(true);
    expect(findPrivacyViolations('secret.docx', { domain: 'data' }).some((v) => v.rule === 'filename')).toBe(true);
    expect(findPrivacyViolations('secret.docx', { domain: 'sessions', keepFileNames: true })).toEqual([]);
    expect(findPrivacyViolations('C:\\Users\\alice\\secret.docx', { domain: 'sessions', keepFileNames: true }).some((v) => v.rule === 'path')).toBe(true);
    expect(findPrivacyViolations('manifest.json', { domain: 'structural' })).toEqual([]);
  });

  it('folds known roots, generic paths, and filenames; keepFileNames only applies to sessions text', () => {
    const opts = {
      dataDir: 'C:\\Users\\alice\\AppData\\Local\\SparkiiDesktop\\data',
      homeDir: 'C:\\Users\\alice',
      workdirs: ['C:\\Users\\alice\\Documents\\Sparkii\\workspaces\\contract-review\\ws1'],
      domain: 'sessions' as const,
    };
    const input = 'data=C:\\Users\\alice\\AppData\\Local\\SparkiiDesktop\\data\\logs\\a.jsonl work=C:\\Users\\alice\\Documents\\Sparkii\\workspaces\\contract-review\\ws1 report 机密标书.docx';
    const folded = foldSensitiveText(input, { ...opts, keepFileNames: false });
    expect(folded).toContain('<DATA>');
    expect(folded).toContain('<WORKDIR>');
    expect(folded).toContain('<FILE>');
    expect(folded).not.toContain('AppData');
    expect(folded).not.toContain('机密标书.docx');
    expect(findPrivacyViolations(folded, { domain: 'data' })).toEqual([]);

    const kept = foldSensitiveText('report 机密标书.docx at C:\\Users\\alice\\Documents\\Sparkii\\workspaces\\contract-review\\ws1\\机密标书.docx', {
      ...opts,
      keepFileNames: true,
    });
    expect(kept).toContain('机密标书.docx');
    expect(kept).toContain('<WORKDIR>');
    expect(kept).not.toContain('C:\\Users');
  });
});
