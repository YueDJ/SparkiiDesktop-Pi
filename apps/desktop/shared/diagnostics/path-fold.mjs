// Shared path / filename folding for diagnostics projections (main/worker/verify).
// Dependency-free (no node imports) so renderer/main/scripts share one rule set.

const EXTENSIONS = 'docx?|xlsx?|pptx?|pdf|txt|md|markdown|jsonl?|ya?ml|csv|zip|rar|7z|png|jpe?g|gif|webp|bmp|svg|exe|msi|dll|log|xml|html?|tsx?|jsx?|mjs|cjs|py|java|go|rs|sql|db|sqlite|tmp|bak';
const FILENAME_RE = new RegExp(`(^|[\\s(（:：=\\[【"'\\\`「『])((?:[^\\s"'\\\`<>|，。；：（）()\\[\\]【】/\\\\]+\\.(?:${EXTENSIONS})))(?=$|[\\s,.;:!?，。；：！？）)\\]】」』])`, 'gi');

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function pathVariants(root) {
  const raw = String(root ?? '').trim();
  if (!raw) return [];
  const slashed = raw.replace(/\\/g, '/');
  return [...new Set([
    raw,
    slashed,
    slashed.replace(/\//g, '\\\\'),
    slashed.replace(/\//g, '\\'),
  ])].filter(Boolean).sort((a, b) => b.length - a.length);
}

function knownPathEntries(options) {
  const entries = [];
  const add = (path, token) => {
    if (typeof path === 'string' && path.trim()) entries.push({ path: path.trim(), token });
  };
  add(options.dataDir, '<DATA>');
  add(options.piAgentDir, '<DATA>');
  add(options.logsDir, '<DATA>');
  add(options.homeDir, '<USER>');
  for (const workdir of options.workdirs ?? []) add(workdir, '<WORKDIR>');
  for (const item of options.knownPaths ?? []) {
    if (typeof item === 'string') add(item, '<PATH>');
    else if (item && typeof item.path === 'string') add(item.path, item.token ?? '<PATH>');
  }
  // Longest root first so nested paths keep the most specific token.
  entries.sort((a, b) => b.path.length - a.path.length);
  return entries;
}

export function foldSensitiveText(input, options = {}) {
  let text = String(input ?? '');
  if (!text) return text;
  const domain = options.domain ?? 'data';
  const keepFileNames = options.keepFileNames === true && domain === 'sessions';

  for (const entry of knownPathEntries(options)) {
    const variants = pathVariants(entry.path);
    if (!variants.length) continue;
    const body = variants.map((value) => escapeRegex(value)).join('|');
    const re = new RegExp(`(?:${body})(?:[\\\\/][^\\s"'\`<>|，。；：）)\\]}]*)?`, 'gi');
    text = text.replace(re, entry.token);
  }

  // Extended / file URL / drive / UNC / POSIX absolute paths.
  text = text.replace(/\bfile:\/\/\/?[^\s"'\`<>，。；：）)\]}]*/gi, '<PATH>');
  text = text.replace(/(?:\\\\\?\\|\\\\)?[A-Za-z]:(?:[\\/][^\s"'\`<>|，。；：）)\]}]*)+/g, '<PATH>');
  text = text.replace(/(?:\\\\|\/\/)[^\s"'\`<>|，。；：）)\]}]+(?:[\\/][^\s"'\`<>|，。；：）)\]}]*)*/g, '<PATH>');
  text = text.replace(/(^|[\s(（:：=\[])(\/(?:Users|home|root|tmp|var|opt|etc|mnt|Volumes|private|data)\/[^\s"'\`<>|，。；：）)\]}]*)/g, '$1<PATH>');
  text = text.replace(/(^|[\s(（:：=\[])(\/(?:[A-Za-z0-9_.-]+\/)+[^\s"'\`<>，。；：）)\]}]*)/g, '$1<PATH>');

  if (!keepFileNames) {
    for (const name of [...(options.knownFileNames ?? [])].filter((value) => typeof value === 'string' && value.trim()).sort((a, b) => b.length - a.length)) {
      text = text.replace(new RegExp(escapeRegex(name), 'g'), '<FILE>');
    }
    text = text.replace(FILENAME_RE, (_match, prefix) => `${prefix}<FILE>`);
  }
  return text;
}

export function foldSensitiveObject(value, options = {}) {
  if (typeof value === 'string') return foldSensitiveText(value, options);
  if (Array.isArray(value)) return value.map((item) => foldSensitiveObject(item, options));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, foldSensitiveObject(item, options)]));
  }
  return value;
}

export function hasRawPathShape(text) {
  const value = String(text ?? '');
  return /\b[A-Za-z]:[\\/]/.test(value)
    || /\\\\[A-Za-z0-9_.-]+\\/.test(value)
    || /\bfile:\/\/\//i.test(value)
    || /(?:^|[\s(（:：=\[])\/(?:Users|home|root|tmp|var|opt|etc|mnt|Volumes|private|data)\//.test(value);
}
