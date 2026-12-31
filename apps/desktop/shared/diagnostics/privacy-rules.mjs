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
    regex: /\b(api[_-]?key|password|passwd|secret|token|authorization)\s*[:=]\s*[^\s,;]+/gi,
    replace: (match, key, marker) => `${key}=${marker}`,
  },
  {
    id: 'userinfo',
    regex: /[A-Za-z0-9._%+-]+:[^@\s]+@[A-Za-z0-9.-]+/g,
    replace: (match, _key, marker) => marker,
  },
]);

export function scrubCredentialShapes(text, marker = '<REDACTED>') {
  let output = String(text ?? '');
  for (const shape of CREDENTIAL_SHAPES) {
    const re = new RegExp(shape.regex.source, shape.regex.flags);
    output = output.replace(re, (match, key) => shape.replace(match, key, marker));
  }
  return output;
}

const ALREADY_REDACTED_RE = /(?:[:=]\s*)?(?:<REDACTED>|<[A-Z]+>|\[已删除\]|\[REDACTED\]|\[removed\])$/;

export function findCredentialMatches(text) {
  const source = String(text ?? '');
  const hits = [];
  for (const shape of CREDENTIAL_SHAPES) {
    const re = new RegExp(shape.regex.source, shape.regex.flags);
    let match;
    while ((match = re.exec(source))) {
      if (!ALREADY_REDACTED_RE.test(match[0])) hits.push({ shape: shape.id, match: match[0] });
      if (match[0].length === 0) re.lastIndex += 1;
    }
  }
  return hits;
}

const WINDOWS_PATH_RE = /(?:\\\\\?\\|\\\\|file:\/\/\/?)?[A-Za-z]:(?:[\\/][^\s"'`<>|，。；：）)\]}]*)+/g;
const UNC_PATH_RE = /(?:\\\\|\/\/)[^\s"'`<>|]+(?:[\\/][^\s"'`<>|]+)*/g;
const FILE_URL_RE = /\bfile:\/\/[^\s"'`<>]+/gi;
const UNIX_PATH_RE = /(?:^|[\s(（:：=\[])\/(?:Users|home|root|tmp|var|opt|etc|mnt|Volumes|private|data)\/[^\s"'`<>|，。；：）)\]}]*/g;
const FILENAME_EXT_RE = /(?:^|[\s(（:：=\[【"'`「『])((?:[^\s"'`<>|，。；：（）()\[\]【】/\\]+\.(?:docx?|xlsx?|pptx?|pdf|txt|md|markdown|jsonl?|ya?ml|csv|zip|rar|7z|png|jpe?g|gif|webp|bmp|svg|exe|msi|dll|log|xml|html?|tsx?|jsx?|mjs|cjs|py|java|go|rs|sql|db|sqlite|tmp|bak)))(?=$|[\s,.;:!?，。；：！？）)\]】」』])/gi;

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
  for (const pattern of pathPatterns) {
    const re = new RegExp(pattern.source, pattern.flags);
    if (re.test(source)) {
      violations.push({ rule: 'path' });
      break;
    }
  }
  // Any remaining raw path-like prefix should be folded before packaging.
  if (/(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+\\|\/Users\/|\/home\/)/.test(source)) {
    if (!violations.some((item) => item.rule === 'path')) violations.push({ rule: 'path' });
  }
  if (!(domain === 'sessions' && keepFileNames)) {
    const re = new RegExp(FILENAME_EXT_RE.source, FILENAME_EXT_RE.flags);
    if (re.test(source)) violations.push({ rule: 'filename' });
  }
  if (options.expectedTokens) {
    // Optional token domain validation is handled by callers; reserved for verify.
  }
  return violations;
}

export function containsSensitiveData(text, options = {}) {
  return findPrivacyViolations(text, options).length > 0;
}
