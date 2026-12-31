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

  it('B1 quoted/book-title/JSON/escaped filename and quoted POSIX path tokenizer closes fail-open boundaries', () => {
    const cases = [
      '请发送 "secret.docx" 给我',
      "请发送 'secret.docx' 给我",
      '请发送 《秘密标书.docx》 给我',
      '请发送 「秘密标书.docx」 给我',
      '请发送 “my report.docx” 给我',
      JSON.stringify({ x: 'secret.docx' }),
      JSON.stringify({ event: 'secret.docx' }),
      JSON.stringify({ x: '"secret.docx"' }),
      JSON.stringify({ x: '"my report.docx"' }),
      '请发送 "C:\\Users\\alice\\秘密标书.docx"',
      '请发送 "/tmp/secret/report.pdf"',
      JSON.stringify({ p: '/Users/alice/secret.docx' }),
    ];
    for (const input of cases) {
      expect(findPrivacyViolations(input, { domain: 'sessions', keepFileNames: false }).length, input).toBeGreaterThan(0);
      const folded = foldSensitiveText(input, { domain: 'sessions', keepFileNames: false });
      expect(folded, input).not.toMatch(/secret\.docx|秘密标书\.docx|my report\.docx|report\.pdf/);
      expect(findPrivacyViolations(folded, { domain: 'sessions', keepFileNames: false }), folded).toEqual([]);
    }
    // keepFileNames=true only preserves basename in sessions text; quoted paths are still folded.
    const kept = foldSensitiveText('请发送 "秘密标书.docx" 给我', { domain: 'sessions', keepFileNames: true });
    expect(kept).toContain('秘密标书.docx');
    expect(findPrivacyViolations('请发送 "秘密标书.docx" 给我', { domain: 'sessions', keepFileNames: true })).toEqual([]);
    const keptPath = foldSensitiveText('请发送 "/tmp/secret/秘密标书.docx"', { domain: 'sessions', keepFileNames: true });
    expect(keptPath).not.toContain('/tmp/secret');
    expect(findPrivacyViolations(keptPath, { domain: 'sessions', keepFileNames: true })).toEqual([]);
  });

  it('B1/r2 userinfo with colon-containing passwords scrubs the whole credential from the scheme/user start', () => {
    const inputs = [
      'postgres://user:abc:def:ghi@db.example.com/app',
      'user:abc:def@host/path',
      'https://alice:p:a:s:s@proxy.example.com/x',
    ];
    for (const input of inputs) {
      const scrubbed = scrubCredentialShapes(input, '<REDACTED>');
      expect(scrubbed, input).toContain('<REDACTED>');
      for (const part of ['abc', 'def', 'ghi', 'p:a:s:s', 'alice:']) expect(scrubbed, input).not.toContain(part);
      expect(findPrivacyViolations(input, { domain: 'data' }).some((v) => v.rule === 'credential'), input).toBe(true);
      expect(findPrivacyViolations(scrubbed, { domain: 'data' }), scrubbed).toEqual([]);
    }
  });

  it('r3 userinfo normal URL/email/mailto/comma boundary cases are not treated as credentials or folded', () => {
    const normal = [
      'https://example.com/path',
      'https://example.com/?email=user@example.com',
      'http://user@example.com/x',
      'https://example.com/a@b.com/x',
      'Email:alice@example.com',
      'mailto:alice@example.com',
      'foo:bar，baz@host.com',
      'foo:bar,contact@host.com',
    ];
    for (const input of normal) {
      expect(scrubCredentialShapes(input, '<REDACTED>'), input).toBe(input);
      expect(findPrivacyViolations(input, { domain: 'data' }), input).toEqual([]);
      expect(foldSensitiveText(input, { domain: 'data' }), input).toBe(input);
    }
  });

  it('r3 JSON quoted-key credentials are scrubbed/fail-closed and already-redacted quoted forms are accepted', () => {
    const raw = [
      ['{"password":"real secret"}', 'real secret'],
      ['{"api_key":"supersecret"}', 'supersecret'],
      ['text: {"password":"real secret"}', 'real secret'],
    ] as const;
    for (const [input, secret] of raw) {
      expect(findPrivacyViolations(input, { domain: 'data' }).some((v) => v.rule === 'credential'), input).toBe(true);
      const scrubbed = scrubCredentialShapes(input, '<REDACTED>');
      expect(scrubbed, input).not.toContain(secret);
      expect(scrubbed, input).toContain('"<REDACTED>"');
      expect(findPrivacyViolations(scrubbed, { domain: 'data' }), scrubbed).toEqual([]);
      expect(() => JSON.parse(scrubbed.replace(/^text: /, '')), scrubbed).not.toThrow();
    }
    for (const safe of ['{"password":"<REDACTED>"}', '{"api_key":"[已删除]"}', 'api_key="<REDACTED>"']) {
      expect(findPrivacyViolations(safe, { domain: 'data' }), safe).toEqual([]);
    }
  });

  it('B2/r2 JSON closing delimiters do not turn already-redacted assignments into credentials; raw secrets still fail closed', () => {
    const safe = [
      'api_key=[已删除]',
      '{"messageTemplate":"错误 \\"<QUOTED>\\" api_key=[已删除]"}',
      '{"messageTemplate":"错误 \\"<QUOTED>\\" api_key=<REDACTED>"}',
      '{"x":"password=[已删除]"}',
      'token=<REDACTED>"}',
    ];
    for (const input of safe) {
      expect(findPrivacyViolations(input, { domain: 'data' }), input).toEqual([]);
    }
    for (const input of ['api_key=supersecret', '{"x":"api_key=supersecret"}', 'password="real secret"', 'token=<REDACTED>real']) {
      expect(findPrivacyViolations(input, { domain: 'data' }).some((v) => v.rule === 'credential'), input).toBe(true);
    }
    expect(scrubCredentialShapes('{"x":"api_key=supersecret"}', '<REDACTED>')).toContain('api_key=<REDACTED>"');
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
