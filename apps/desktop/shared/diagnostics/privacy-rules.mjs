// Shared credential-shape rules and static privacy checks (main/Logger/worker/verify).
// Keep this dependency-free (no node imports) so renderer/main/scripts can share it.

export const CREDENTIAL_SHAPES = Object.freeze([
  {
    id: 'platform-ticket',
    regex: /\b(?:sk-spk-|spk_)[A-Za-z0-9_-]+/gi,
    replace: (match, _key, marker) => marker,
  },
  {
    id: 'bare-sk',
    regex: /\bsk-(?!spk-)[A-Za-z0-9_-]{8,128}\b/g,
    replace: (match, _key, marker) => marker,
  },
  {
    id: 'bearer',
    regex: /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
    replace: (match, _key, marker) => marker,
  },
  {
    id: 'assignment',
    // Supports normal key=value/key: value and standard JSON quoted-key values ("password":"...").
    // Quoted values keep internal spaces/colons; unquoted values stop at whitespace/comma/semicolon/JSON closers.
    regex: /(?<![A-Za-z0-9_])(api[_-]?key|password|passwd|secret|token|authorization)"?\s*[:=]\s*(?:"(?:[^"\\\r\n]|\\.){1,512}"|'[^'\r\n]{1,512}'|[^\s,;}"']{1,512})/gi,
    replace: (match, key, marker) => (/^[^:=]*"\s*:/.test(match) ? `${key}":"${marker}"` : `${key}=${marker}`),
  },
  {
    id: 'userinfo',
    // (1) URL form: scheme://user:password@host (bounded; password may contain colons but not separators/quotes/@/slash).
    // (2) Bare user:password@host form with boundary/negative lookahead so normal URLs, mailto:/Email: labels,
    //     query parameters and comma-separated text are NOT treated as credentials.
    regex: /(?:\b[A-Za-z][A-Za-z0-9+.-]{1,15}:\/\/[A-Za-z0-9._%+-]{1,64}:[A-Za-z0-9._~%+\-:=!$&*?|]{1,128}@[A-Za-z0-9.-]{1,128}\b|(?<![A-Za-z0-9._%+:\\/-])(?!(?:mailto|e-?mail|mail|https?|ftp|ssh|git|file|news|tel|urn|contact|smtp|imap)\s*:\s*[^@\s,，;；]+@)[A-Za-z0-9._%+-]{1,64}:[A-Za-z0-9._~%+\-:=!$&*?|]{1,128}@[A-Za-z0-9.-]{1,128}\b)/gi,
    replace: (match, _key, marker) => marker,
  },
]);

export function scrubCredentialShapes(text, marker = '<REDACTED>') {
  let output = String(text ?? '');
  for (const shape of CREDENTIAL_SHAPES) {
    shape.regex.lastIndex = 0;
    output = output.replace(shape.regex, (match, key) => (ALREADY_REDACTED_RE.test(match) ? match : shape.replace(match, key, marker)));
  }
  return output;
}

const ALREADY_REDACTED_RE = /(?:["']?[:=]\s*["']?)(?:<REDACTED>|<[A-Z]+>|\[已删除\]|\[REDACTED\]|\[removed\])(?:\\?["']|[}\])])?$/;

export function findCredentialMatches(text) {
  const source = String(text ?? '');
  const hits = [];
  for (const shape of CREDENTIAL_SHAPES) {
    const re = shape.regex;
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(source))) {
      if (!ALREADY_REDACTED_RE.test(match[0])) hits.push({ shape: shape.id, match: match[0] });
      if (match[0].length === 0) re.lastIndex += 1;
    }
  }
  return hits;
}

export const FILENAME_EXTENSIONS = 'docx?|xlsx?|pptx?|pdf|txt|md|markdown|jsonl?|ya?ml|csv|zip|rar|7z|png|jpe?g|gif|webp|bmp|svg|exe|msi|dll|log|xml|html?|tsx?|jsx?|mjs|cjs|py|java|go|rs|sql|db|sqlite|tmp|bak';

// Prefix/suffix include quotes, escaped JSON quotes, CJK book-title/bracket quotes and
// normal punctuation so both raw text and JSON.stringify'd strings are tokenized.
const FILENAME_PREFIX_CLASS = '[\\s(（:：=\\[【"\'`「『《“]';
const FILENAME_SUFFIX_CLASS = '[\\s,.;:!?，。；：！？）)\\]】」』》”]|\\\\?["\']';
export const FILENAME_EXT_RE = new RegExp(
  `(^|${FILENAME_PREFIX_CLASS})((?:[^\\s"\'\\\`<>|，。；：（）()\\[\\]【】《》「」『』“”/\\\\]+\\.(?:${FILENAME_EXTENSIONS})))(?=$|${FILENAME_SUFFIX_CLASS})`,
  'gi',
);

// Quoted/bracketed names may contain spaces (e.g. "my report.docx", 《secret.docx》).
// Each rule keeps the opening delimiter in group 1 and the filename in group 2 (quotes also
// expose an optional escaped-backslash prefix as group 1 and quote char as group 2/3).
const QUOTE_RULES = [
  {
    source: String.raw`(\\?)(["'\x60])([^"'\x60\r\n]{1,240}?\.(?:${FILENAME_EXTENSIONS}))(?=\\?\2)`,
    flags: 'gi',
    prefixGroups: 2,
  },
  {
    source: `(《)([^》\\r\\n]{1,240}?\\.(?:${FILENAME_EXTENSIONS}))(?=》)`,
    flags: 'g',
    prefixGroups: 1,
  },
  {
    source: `(「)([^」\\r\\n]{1,240}?\\.(?:${FILENAME_EXTENSIONS}))(?=」)`,
    flags: 'g',
    prefixGroups: 1,
  },
  {
    source: `(『)([^』\\r\\n]{1,240}?\\.(?:${FILENAME_EXTENSIONS}))(?=』)`,
    flags: 'g',
    prefixGroups: 1,
  },
  {
    source: `(“)([^”\\r\\n]{1,240}?\\.(?:${FILENAME_EXTENSIONS}))(?=”)`,
    flags: 'g',
    prefixGroups: 1,
  },
  {
    source: `(【)([^】\\r\\n]{1,240}?\\.(?:${FILENAME_EXTENSIONS}))(?=】)`,
    flags: 'g',
    prefixGroups: 1,
  },
];

for (const rule of QUOTE_RULES) rule.regex = new RegExp(rule.source, rule.flags);
export const QUOTED_FILENAME_RES = QUOTE_RULES.map((rule) => rule.regex);

export function replaceQuotedFileNames(text, marker = '<FILE>') {
  let out = String(text ?? '');
  for (const rule of QUOTE_RULES) {
    const re = rule.regex;
    re.lastIndex = 0;
    out = out.replace(re, (...args) => {
      const prefix = args.slice(1, 1 + rule.prefixGroups).join('');
      return `${prefix}${marker}`;
    });
  }
  return out;
}

export function findFileNameViolations(text) {
  const source = String(text ?? '');
  FILENAME_EXT_RE.lastIndex = 0;
  if (FILENAME_EXT_RE.test(source)) return true;
  for (const re of QUOTED_FILENAME_RES) {
    re.lastIndex = 0;
    if (re.test(source)) return true;
  }
  return false;
}

const WINDOWS_PATH_RE = /(?:\\\\\?\\|\\\\|file:\/\/\/?)?(?<![A-Za-z0-9])[A-Za-z]:(?:[\\/][^\s"'`<>|，。；：）)\]}]*)+/g;
const UNC_PATH_RE = /(?:\\\\|(?<!:)\/\/)[^\s"'`<>|]+(?:[\\/][^\s"'`<>|]+)*/g;
const FILE_URL_RE = /\bfile:\/\/[^\s"'`<>]+/gi;
const UNIX_PATH_RE = /(?:^|[\s(（:：=\[【"'`「『《“])\/(?:Users|home|root|tmp|var|opt|etc|mnt|Volumes|private|data)\/[^\s"'`<>|，。；：）)\]}]*/g;

export function findPrivacyViolations(text, options = {}) {
  const source = String(text ?? '');
  const domain = options.domain ?? 'data';
  const keepFileNames = options.keepFileNames === true;
  if (domain === 'structural') return [];
  const violations = [];
  for (const hit of findCredentialMatches(source)) {
    violations.push({ rule: 'credential', id: hit.shape });
  }
  const pathPatterns = [WINDOWS_PATH_RE, UNC_PATH_RE, FILE_URL_RE, UNIX_PATH_RE];
  for (const re of pathPatterns) {
    re.lastIndex = 0;
    if (re.test(source)) {
      violations.push({ rule: 'path' });
      break;
    }
  }
  // Any remaining raw path-like prefix should be folded before packaging.
  if (/(?:(?<![A-Za-z0-9])[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+\\|\/Users\/|\/home\/|\/tmp\/)/.test(source)) {
    if (!violations.some((item) => item.rule === 'path')) violations.push({ rule: 'path' });
  }
  if (!(domain === 'sessions' && keepFileNames) && findFileNameViolations(source)) {
    violations.push({ rule: 'filename' });
  }
  if (options.expectedTokens) {
    // Optional token domain validation is handled by callers; reserved for verify.
  }
  return violations;
}

export function containsSensitiveData(text, options = {}) {
  return findPrivacyViolations(text, options).length > 0;
}
