import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import type {
  ActionApprovalClass,
  SecurityRisk,
  ShellSafetyTier,
  WorkspacePathProbe,
} from '@sparkii/approval';
import { isAbsolutePath, pathKeyOf, resolvePath } from '@sparkii/approval';

export interface ShellCommandClassification {
  tier: ShellSafetyTier;
  approvalClass: ActionApprovalClass;
  risk: SecurityRisk;
  hardDenyRule?: string;
  reason: string;
  sessionEligible: boolean;
  commandSha256: string;
  commandLength: number;
}

export interface ShellClassificationOptions {
  cwd: string;
  probe: WorkspacePathProbe;
  inspectPath(absolutePath: string): Promise<{ safeRead: boolean; highRisk: boolean; hardDeny: boolean }>;
}

interface ShellToken {
  /** Deobfuscated token value (quotes removed, escapes resolved, ANSI-C decoded). */
  value: string;
  /** Raw inner token preserving backslash sequences for Windows path normalization. */
  raw: string;
  /** True when the token contains shell expansion that cannot be statically resolved. */
  dynamic: boolean;
}

interface ParsedShellCommand {
  segments: ShellToken[][];
  uncertain: boolean;
  hasMetaConstruct: boolean;
  deobfuscated: string;
}

const SHELL_METACHAR = /[|&;><`$()\r\n]/;
const HIGH_RISK_PROCESS =
  /\brm\s+-rf\b|\bgit\s+reset\s+--hard\b|\bdrop\s+(table|database)\b|\bmkfs\b|\bformat\s+/i;
const DISK_DESTRUCTION =
  /(^|[\s;|&])mkfs(?:\.\w+)?(\s|$)|(^|[\s;|&])format\s+[A-Za-z]:(\s|$)|(^|[\s;|&])dd\s[^\n|;&]*\bof=\/dev\//i;
const HIGH_RISK_COMMAND =
  /\b(reg(?:\.exe)?\s+add\b[^\n]*CurrentVersion[\\/]+Run|schtasks(?:\.exe)?\s+\/create\b|sc(?:\.exe)?\s+create\b|cmdkey(?:\.exe)?\b|vaultcmd(?:\.exe)?\b)|id_rsa|id_ed25519|\.ssh[\\/]|\.aws[\\/]|\.gnupg[\\/]/i;
const RAW_GIT_PUSH =
  /(?:^|[^A-Za-z0-9_])git(?:\.exe|\.cmd)?\b[^\n;&|]*\bpush\b/i;
const RAW_GIT_RESET_HARD =
  /(?:^|[^A-Za-z0-9_])git(?:\.exe|\.cmd)?\b[^\n;&|]*\breset\b[^\n;&|]*--hard\b/i;
const GLOBAL_GIT_WORD =
  /(?:^|[\s;|&"'()`<>\\/])git(?:\.exe|\.cmd)?(?=$|[\s;|&"'()`<>\\/])/i;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_INTERPRETERS = new Set(['bash', 'sh', 'zsh', 'dash', 'cmd', 'powershell', 'pwsh']);
const DYNAMIC_SHELL_COMMANDS = new Set([
  'eval', 'trap', 'alias', 'unalias', 'shopt', 'function', 'source', '.',
  'builtin', 'enable', 'set', 'unset', 'export', 'declare', 'typeset',
  'readonly', 'local', 'let',
]);
const WRAPPER_COMMANDS = new Set([
  'env', 'command', 'exec', 'nohup', 'busybox', 'sudo', 'doas', 'su',
  'timeout', 'nice', 'ionice', 'npx', 'time', 'watch', 'setsid', 'stdbuf',
  'xargs', 'strace', 'ltrace', 'script', 'proxychains', 'proxychains4',
  'chroot', 'taskset', 'parallel', 'unbuffer', 'flock', 'setpriv', 'nsenter',
  'unshare', 'runuser', 'firejail', 'bwrap', 'torsocks', 'tsocks', 'caffeinate',
  'winpty', 'start', 'chrt', 'setarch', 'linux32', 'linux64', 'ssh',
  'dbus-run-session', 'xvfb-run', 'sg',
]);
const COMMAND_LIKE_TOKENS = new Set([
  'pwd', 'ls', 'dir', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find',
  'node', 'npm', 'pnpm', 'python', 'type', 'where',
  'git', 'rm', 'del', 'erase', 'rd', 'rmdir', 'remove-item', 'format',
  'mkfs', 'dd', 'reg', 'schtasks', 'sc', 'cmdkey', 'vaultcmd',
  ...SHELL_INTERPRETERS,
  ...DYNAMIC_SHELL_COMMANDS,
  ...WRAPPER_COMMANDS,
]);
const MAX_SHELL_DEPTH = 8;

function lexShellCommand(command: string): ParsedShellCommand {
  const segments: ShellToken[][] = [];
  let segment: ShellToken[] = [];
  let value = '';
  let raw = '';
  let dynamic = false;
  let started = false;
  let uncertain = false;
  let metaConstruct = false;
  let quote: "'" | '"' | 'ansi' | null = null;

  const pushToken = (): void => {
    if (started) segment.push({ value, raw, dynamic });
    value = '';
    raw = '';
    dynamic = false;
    started = false;
  };
  const pushSegment = (): void => {
    pushToken();
    if (segment.length > 0) {
      segments.push(segment);
      segment = [];
    }
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote === "'") {
      if (char === "'") {
        quote = null;
      } else {
        value += char;
        raw += char;
        started = true;
      }
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null;
        continue;
      }
      if (char === '\\') {
        const next = command[index + 1];
        if (next === undefined) {
          uncertain = true;
          value += '\\';
          raw += '\\';
          started = true;
          continue;
        }
        if (next === '\n' || next === '\r') {
          index += 1;
          continue;
        }
        if ('$`"\\'.includes(next)) {
          value += next;
          raw += `\\${next}`;
          started = true;
          index += 1;
          continue;
        }
        value += '\\';
        raw += '\\';
        started = true;
        continue;
      }
      if (char === '$' || char === '`') {
        dynamic = true;
        uncertain = true;
      }
      value += char;
      raw += char;
      started = true;
      continue;
    }
    if (quote === 'ansi') {
      if (char === "'") {
        quote = null;
        continue;
      }
      if (char === '\\') {
        const next = command[index + 1];
        if (next === undefined) {
          uncertain = true;
          value += '\\';
          raw += '\\';
          started = true;
          continue;
        }
        if (next === '\n' || next === '\r') {
          index += 1;
          continue;
        }
        started = true;
        if (next === 'x' || next === 'u' || next === 'U') {
          const length = next === 'x' ? 2 : next === 'u' ? 4 : 8;
          const hex = command.slice(index + 2, index + 2 + length);
          if (hex.length === length && /^[0-9a-f]+$/i.test(hex)) {
            value += String.fromCodePoint(parseInt(hex, 16));
            raw += `\\${next}${hex}`;
            index += length + 1;
            continue;
          }
          uncertain = true;
          value += next;
          raw += `\\${next}`;
          index += 1;
          continue;
        }
        const escapes: Record<string, string> = {
          n: '\n', r: '\r', t: '\t', a: '\x07', b: '\b', e: '\x1b', E: '\x1b',
          f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?',
        };
        if (Object.prototype.hasOwnProperty.call(escapes, next)) {
          value += escapes[next];
          raw += `\\${next}`;
          index += 1;
          continue;
        }
        if (/^[0-7]$/.test(next)) {
          let octal = next;
          let extra = 0;
          while (
            extra < 2
            && index + 2 + extra < command.length
            && /^[0-7]$/.test(command[index + 2 + extra])
          ) {
            octal += command[index + 2 + extra];
            extra += 1;
          }
          value += String.fromCharCode(parseInt(octal, 8));
          raw += `\\${octal}`;
          index += 1 + extra;
          continue;
        }
        uncertain = true;
        value += next;
        raw += `\\${next}`;
        index += 1;
        continue;
      }
      value += char;
      raw += char;
      started = true;
      continue;
    }

    if ('*?[]{}!'.includes(char)) metaConstruct = true;
    if (char === '~' && !started) metaConstruct = true;
    if (char === "'") {
      quote = "'";
      started = true;
      continue;
    }
    if (char === '"') {
      quote = '"';
      started = true;
      continue;
    }
    if (char === '$') {
      const next = command[index + 1];
      if (next === "'") {
        quote = 'ansi';
        started = true;
        index += 1;
        continue;
      }
      if (next === '"') {
        quote = '"';
        started = true;
        index += 1;
        continue;
      }
      dynamic = true;
      uncertain = true;
      value += char;
      raw += char;
      started = true;
      continue;
    }
    if (char === '`') {
      uncertain = true;
      pushSegment();
      continue;
    }
    if (char === '\\') {
      const next = command[index + 1];
      if (next === undefined) {
        value += '\\';
        raw += '\\';
        started = true;
        continue;
      }
      if (next === '\n' || next === '\r') {
        index += 1;
        continue;
      }
      value += next;
      raw += `\\${next}`;
      started = true;
      index += 1;
      continue;
    }
    if (
      char === ';'
      || char === '|'
      || char === '&'
      || char === '('
      || char === ')'
      || char === '\n'
      || char === '\r'
    ) {
      pushSegment();
      continue;
    }
    if (/\s/.test(char) || char === '<' || char === '>') {
      pushToken();
      continue;
    }
    value += char;
    raw += char;
    started = true;
  }
  if (quote !== null) uncertain = true;
  pushSegment();
  if (segments.some((tokens) => tokens.some((token) => token.dynamic))) uncertain = true;
  const deobfuscated = segments
    .map((tokens) => tokens.map((token) => token.value).join(' '))
    .join(' ; ');
  return { segments, uncertain, hasMetaConstruct: metaConstruct, deobfuscated };
}

/** Conservative raw tokenization that ignores quote boundaries for nested payloads. */
function rawCommandSegments(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = '';
  const pushToken = (): void => {
    if (current) {
      tokens.push(current);
      current = '';
    }
  };
  const pushSegment = (): void => {
    pushToken();
    if (tokens.length > 0) {
      segments.push(tokens);
      tokens = [];
    }
  };
  for (const char of command) {
    const isSegmentBreak = char === ';'
      || char === '|'
      || char === '&'
      || char === '('
      || char === ')'
      || char === '`'
      || char === '\n'
      || char === '\r';
    if (isSegmentBreak) {
      pushSegment();
      continue;
    }
    if (/\s/.test(char) || char === '"' || char === "'" || char === '<' || char === '>') {
      pushToken();
      continue;
    }
    current += char;
  }
  pushSegment();
  return segments;
}

function tokenBaseName(token: string): string {
  const cleaned = token.replace(/^["']|["']$/g, '');
  const base = cleaned.split(/[\\/]/).pop() ?? cleaned;
  return base.toLowerCase().replace(/\.(?:exe|cmd)$/i, '');
}

function skipWrapperOptions(tokens: string[], valueFlags: Set<string>): string[] {
  let rest = tokens;
  while (rest.length > 0) {
    const token = rest[0];
    if (token === '--') return rest.slice(1);
    if (!token.startsWith('-')) break;
    const lower = token.toLowerCase();
    rest = rest.slice(1);
    if (valueFlags.has(lower) && rest.length > 0) rest = rest.slice(1);
  }
  return rest;
}

function unwrapCommandTokens(input: string[]): string[] {
  let current = input.slice();
  for (let guard = 0; guard < 12 && current.length > 0; guard += 1) {
    let changed = false;
    while (current.length > 0 && ENV_ASSIGNMENT.test(current[0])) {
      current = current.slice(1);
      changed = true;
    }
    if (current.length === 0) return current;
    const name = tokenBaseName(current[0]);
    if (name === 'env') {
      current = current.slice(1);
      while (current.length > 0) {
        const token = current[0];
        if (token === '--') {
          current = current.slice(1);
          break;
        }
        if (ENV_ASSIGNMENT.test(token)) {
          current = current.slice(1);
          continue;
        }
        if (token.startsWith('-')) {
          const lower = token.toLowerCase();
          current = current.slice(1);
          if ((lower === '-u' || lower === '--unset') && current.length > 0) {
            current = current.slice(1);
          }
          continue;
        }
        break;
      }
      changed = true;
      continue;
    }
    if (name === 'command' || name === 'exec' || name === 'nohup' || name === 'busybox') {
      current = current.slice(1);
      if (name === 'busybox') {
        while (current.length > 0 && current[0].startsWith('-')) current = current.slice(1);
      } else {
        current = skipWrapperOptions(current, new Set());
      }
      changed = true;
      continue;
    }
    if (name === 'sudo' || name === 'doas') {
      current = skipWrapperOptions(
        current.slice(1),
        new Set([
          '-u', '--user', '-g', '--group', '-c', '--close-from',
          '-h', '--host', '-p', '--prompt', '-r', '--role',
          '-t', '--type', '-U', '--other-user',
        ]),
      );
      changed = true;
      continue;
    }
    if (name === 'timeout') {
      let rest = skipWrapperOptions(
        current.slice(1),
        new Set(['-s', '--signal', '-k', '--kill-after']),
      );
      if (rest.length > 0) rest = rest.slice(1);
      current = rest;
      changed = true;
      continue;
    }
    if (name === 'nice' || name === 'ionice') {
      current = skipWrapperOptions(current.slice(1), new Set(['-n', '--adjustment', '-c', '--class', '-p', '--pid']));
      changed = true;
      continue;
    }
    if (name === 'npx') {
      current = skipWrapperOptions(
        current.slice(1),
        new Set(['-p', '--package', '-c', '--call']),
      );
      changed = true;
      continue;
    }
    if (name === 'time') {
      current = skipWrapperOptions(current.slice(1), new Set(['-f', '--format', '-o', '--output']));
      changed = true;
      continue;
    }
    if (name === 'pnpm' || name === 'npm') {
      let execIndex = 1;
      while (execIndex < current.length && current[execIndex].startsWith('-')) execIndex += 1;
      if (execIndex < current.length && current[execIndex].toLowerCase() === 'exec') {
        current = skipWrapperOptions(
          current.slice(execIndex + 1),
          new Set(['-p', '--package', '-c', '--call']),
        );
        changed = true;
        continue;
      }
    }
    if (!changed) break;
  }
  return current;
}

function normalizeCommandTokens(tokens: string[]): string[] {
  const current = unwrapCommandTokens(tokens);
  if (current.length === 0) return current;
  if (/[\\/]/.test(current[0]) && !/\.(?:exe|cmd)$/i.test(current[0])) {
    const exeIndex = current.findIndex(
      (token, index) => index > 0 && /\.(?:exe|cmd)$/i.test(token),
    );
    if (exeIndex > 0) return current.slice(exeIndex);
  }
  return current;
}

function extractShellPayload(tokens: string[]): string | null {
  const commandName = tokenBaseName(tokens[0] ?? '');
  if (!SHELL_INTERPRETERS.has(commandName)) return null;
  const args = tokens.slice(1);
  if (commandName === 'cmd') {
    for (let index = 0; index < args.length; index += 1) {
      const lower = args[index].toLowerCase();
      if (lower === '/c' || lower === '/k') {
        const payload = args.slice(index + 1).join(' ').trim();
        return payload || null;
      }
    }
    return null;
  }
  if (commandName === 'powershell' || commandName === 'pwsh') {
    for (let index = 0; index < args.length; index += 1) {
      const lower = args[index].toLowerCase();
      if (lower === '-c' || lower === '-command') {
        const payload = args.slice(index + 1).join(' ').trim();
        return payload || null;
      }
      if (lower === '-encodedcommand' || lower === '-enc') return null;
    }
    return null;
  }
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    const lower = token.toLowerCase();
    if (lower === '-c' || /^-[a-z]*c[a-z]*$/i.test(token)) {
      const payload = args.slice(index + 1).join(' ').trim();
      return payload || null;
    }
  }
  return null;
}

interface RmArguments {
  recursive: boolean;
  force: boolean;
  operands: string[];
}

function analyzeRmArguments(args: string[]): RmArguments {
  let recursive = false;
  let force = false;
  let flagsEnded = false;
  const operands: string[] = [];
  for (const token of args) {
    if (!flagsEnded && token === '--') {
      flagsEnded = true;
      continue;
    }
    if (!flagsEnded && token.startsWith('-') && token !== '-') {
      const lower = token.toLowerCase();
      if (lower === '--recursive') {
        recursive = true;
        continue;
      }
      if (lower === '--force') {
        force = true;
        continue;
      }
      if (/^-[^-]+$/.test(token)) {
        for (const char of token.slice(1)) {
          if (char === 'r' || char === 'R') recursive = true;
          else if (char === 'f' || char === 'F') force = true;
        }
      }
      continue;
    }
    operands.push(token);
  }
  return { recursive, force, operands };
}

function analyzeRdArguments(args: string[]): { recursive: boolean; force: boolean; operands: string[] } {
  let recursive = false;
  let force = false;
  const operands: string[] = [];
  for (const token of args) {
    const lower = token.toLowerCase();
    if (lower === '/s' || lower === '-s') {
      recursive = true;
      continue;
    }
    if (lower === '/q' || lower === '-q') {
      force = true;
      continue;
    }
    if (/^\/[a-z]+$/i.test(token) || /^-[a-z]+$/i.test(token)) continue;
    operands.push(token);
  }
  return { recursive, force, operands };
}

function analyzeDelArguments(args: string[]): { recursive: boolean; quiet: boolean; operands: string[] } {
  let recursive = false;
  let quiet = false;
  const operands: string[] = [];
  for (const token of args) {
    const lower = token.toLowerCase();
    if (lower === '/s' || lower === '-s') {
      recursive = true;
      continue;
    }
    if (lower === '/q' || lower === '-q') {
      quiet = true;
      continue;
    }
    if (/^\/[a-z]+$/i.test(token) || /^-[a-z]+$/i.test(token)) continue;
    operands.push(token);
  }
  return { recursive, quiet, operands };
}

function analyzePowerShellDeleteArguments(args: string[]): {
  recursive: boolean;
  force: boolean;
  operands: string[];
} {
  let recursive = false;
  let force = false;
  const operands: string[] = [];
  for (const token of args) {
    const lower = token.toLowerCase();
    if (lower === '-recurse' || lower === '-r') {
      recursive = true;
      continue;
    }
    if (lower === '-force' || lower === '-f') {
      force = true;
      continue;
    }
    if (token.startsWith('-')) continue;
    operands.push(token);
  }
  return { recursive, force, operands };
}

function normalizeDriveRootCheck(value: string): boolean {
  if (!/^[a-z]:/i.test(value)) return false;
  const normalized = win32.normalize(value);
  const rest = normalized
    .replace(/^[a-z]:/i, '')
    .replace(/[\\/.]/g, '')
    .replace(/[*?]/g, '');
  return rest === '';
}

function isDriveRootArgument(token: string): boolean {
  const value = token.replace(/^["']|["']$/g, '').trim();
  if (!value) return false;
  if (/^[a-z]:/i.test(value)) {
    try {
      return normalizeDriveRootCheck(value) || /^[a-z]:[\\/]*\*?$/i.test(value);
    } catch {
      return /^[a-z]:[\\/]*\*?$/i.test(value);
    }
  }
  return false;
}

function isRootTarget(token: string): boolean {
  const value = token.replace(/^["']|["']$/g, '').trim();
  if (!value) return false;
  const extended = value.replace(/^\\\\\?\\/i, '');
  if (extended !== value && /^[a-z]:/i.test(extended)) {
    try {
      return normalizeDriveRootCheck(extended);
    } catch {
      return false;
    }
  }
  if (/^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(value)) {
    try {
      const unc = win32.normalize(value.replace(/\//g, '\\'));
      if (/^\\\\[^\\]+\\[^\\]+\\*$/.test(unc)) return true;
    } catch {
      // fall through
    }
  }
  const homeMatch = value.match(/^(~[^\\/]*|\$\{?HOME\}?|%USERPROFILE%)([\\/].*)?$/i);
  if (homeMatch) {
    const suffix = homeMatch[2];
    if (!suffix) return true;
    const normalized = posix.normalize(suffix.replace(/\\/g, '/'));
    const withoutStar = normalized.replace(/\*+$/, '');
    return /^\/+$/.test(withoutStar) || withoutStar === '';
  }
  if (/^[a-z]:/i.test(value)) {
    try {
      return normalizeDriveRootCheck(value) || /^[a-z]:[\\/]*\*?$/i.test(value);
    } catch {
      return /^[a-z]:[\\/]*\*?$/i.test(value);
    }
  }
  if (/^[\\/]/.test(value)) {
    try {
      const normalized = posix.normalize(value.replace(/\\/g, '/'));
      const withoutStar = normalized.replace(/\*+$/, '');
      return /^\/+$/.test(withoutStar);
    } catch {
      return /^[\\/]+\*?$/.test(value);
    }
  }
  return false;
}

interface DangerousAnalysis {
  denyReason?: string;
  highRiskReason?: string;
  hasGit: boolean;
}

function noteDeny(result: DangerousAnalysis, reason: string): void {
  if (!result.denyReason) result.denyReason = reason;
}

function noteHighRisk(result: DangerousAnalysis, reason: string): void {
  if (!result.highRiskReason) result.highRiskReason = reason;
}

function mergeNestedAnalysis(target: DangerousAnalysis, nested: DangerousAnalysis): void {
  if (!target.denyReason && nested.denyReason) target.denyReason = nested.denyReason;
  if (!target.highRiskReason && nested.highRiskReason) target.highRiskReason = nested.highRiskReason;
  if (nested.hasGit) target.hasGit = true;
}

function scanTokenSegments(segments: string[][], result: DangerousAnalysis): void {
  for (const tokens of segments) {
    for (let index = 0; index < tokens.length; index += 1) {
      const name = tokenBaseName(tokens[index]);
      const args = tokens.slice(index + 1);
      const segmentHasRoot = tokens.some(isRootTarget);
      if (name === 'rm') {
        const parsed = analyzeRmArguments(args);
        if (parsed.recursive && parsed.force) {
          if (parsed.operands.some(isRootTarget) || segmentHasRoot) {
            noteDeny(result, '灾难性磁盘或根目录破坏命令');
          } else {
            noteHighRisk(result, '递归强制删除需要高危确认');
          }
        }
      } else if (name === 'rd' || name === 'rmdir') {
        const parsed = analyzeRdArguments(args);
        if (parsed.recursive) {
          if (parsed.operands.some(isRootTarget) || segmentHasRoot) {
            noteDeny(result, '灾难性磁盘或根目录破坏命令');
          } else {
            noteHighRisk(result, '递归删除需要高危确认');
          }
        }
      } else if (name === 'del' || name === 'erase') {
        const parsed = analyzeDelArguments(args);
        if (parsed.recursive && parsed.quiet) {
          if (parsed.operands.some(isRootTarget) || segmentHasRoot) {
            noteDeny(result, '灾难性磁盘或根目录破坏命令');
          } else {
            noteHighRisk(result, '递归删除需要高危确认');
          }
        } else if (parsed.operands.some(isRootTarget) || segmentHasRoot) {
          noteHighRisk(result, '删除盘符根目标需要高危确认');
        }
      } else if (name === 'remove-item') {
        const parsed = analyzePowerShellDeleteArguments(args);
        if (parsed.recursive && parsed.force) {
          if (parsed.operands.some(isRootTarget) || segmentHasRoot) {
            noteDeny(result, '灾难性磁盘或根目录破坏命令');
          } else {
            noteHighRisk(result, '递归删除需要高危确认');
          }
        } else if (parsed.operands.some(isRootTarget) || segmentHasRoot) {
          noteHighRisk(result, '删除盘符根目标需要高危确认');
        }
      } else if (name === 'format') {
        if (args.some(isDriveRootArgument)) noteDeny(result, '灾难性磁盘或根目录破坏命令');
      } else if (name === 'mkfs' || name.startsWith('mkfs.')) {
        noteDeny(result, '灾难性磁盘或根目录破坏命令');
      } else if (name === 'dd') {
        if (args.some((token) => /^of=\/dev\//i.test(token))) {
          noteDeny(result, '灾难性磁盘或根目录破坏命令');
        }
      }
    }
  }
}

function analyzeParsedCommand(
  command: string,
  parsed: ParsedShellCommand,
  depth: number,
  aliases: Map<string, string> = new Map(),
): DangerousAnalysis {
  const result: DangerousAnalysis = { hasGit: false };
  const scanTexts = [command, parsed.deobfuscated];
  if (scanTexts.some((text) => DISK_DESTRUCTION.test(text))) {
    noteDeny(result, '灾难性磁盘或根目录破坏命令');
  }
  if (scanTexts.some((text) => HIGH_RISK_PROCESS.test(text))) {
    noteHighRisk(result, '高危命令或访问凭据/启动项');
  }
  if (scanTexts.some((text) => HIGH_RISK_COMMAND.test(text))) {
    noteHighRisk(result, '高危命令或访问凭据/启动项');
  }
  if (scanTexts.some((text) => RAW_GIT_PUSH.test(text))) {
    noteHighRisk(result, 'Git 远端写操作需要高危确认');
  }
  if (scanTexts.some((text) => RAW_GIT_RESET_HARD.test(text))) {
    noteHighRisk(result, 'Git reset --hard 需要高危确认');
  }
  if (containsGitWord(parsed.deobfuscated)) result.hasGit = true;

  scanTokenSegments(rawCommandSegments(command), result);
  scanTokenSegments(parsed.segments.map((tokens) => tokens.map((token) => token.value)), result);

  if (depth <= 0) return result;

  for (const rawTokens of parsed.segments) {
    const values = rawTokens.map((token) => token.value);
    if (values.length === 0) continue;
    const rawCommandName = tokenBaseName(values[0]);
    const rawArgs = values.slice(1);

    if (rawCommandName === 'alias') {
      for (const token of rawArgs) {
        if (token === '--') continue;
        const match = token.match(/^([A-Za-z_][A-Za-z0-9_-]*)=([\s\S]+)$/);
        if (match) aliases.set(match[1].toLowerCase(), match[2]);
      }
    } else if (rawCommandName === 'unalias') {
      for (const token of rawArgs) {
        if (token.toLowerCase() === '-a') aliases.clear();
        else if (!token.startsWith('-')) aliases.delete(token.toLowerCase());
      }
    } else {
      const aliasValue = aliases.get(rawCommandName);
      if (aliasValue !== undefined) {
        const expanded = `${aliasValue} ${rawArgs.join(' ')}`.trim();
        if (expanded !== values.join(' ')) {
          mergeNestedAnalysis(result, analyzeCommandString(expanded, depth - 1, aliases));
        }
      }
    }

    const segmentSafeShape = isSafeShape(values).safe;
    if (!segmentSafeShape && rawArgs.length > 0) {
      mergeNestedAnalysis(result, analyzeCommandString(rawArgs.join(' '), depth - 1, aliases));
    }

    if (rawCommandName === 'env') {
      const splitIndex = rawArgs.findIndex(
        (token) => token.toLowerCase() === '-s' || token.toLowerCase() === '--split-string',
      );
      if (splitIndex >= 0 && rawArgs[splitIndex + 1]) {
        mergeNestedAnalysis(result, analyzeCommandString(rawArgs[splitIndex + 1], depth - 1, aliases));
      }
    }
    if (rawCommandName === 'script') {
      const commandIndex = rawArgs.findIndex((token) => {
        const lower = token.toLowerCase();
        return lower === '--command' || lower === '-c' || /^-[a-z]*c[a-z]*$/.test(lower);
      });
      if (commandIndex >= 0 && rawArgs[commandIndex + 1]) {
        mergeNestedAnalysis(result, analyzeCommandString(rawArgs[commandIndex + 1], depth - 1, aliases));
      }
    }

    const normalized = normalizeCommandTokens(values);
    if (normalized.length === 0) continue;
    const commandName = tokenBaseName(normalized[0]);
    const args = normalized.slice(1);

    const shellPayload = extractShellPayload(normalized);
    if (shellPayload) {
      mergeNestedAnalysis(result, analyzeCommandString(shellPayload, depth - 1, aliases));
    }

    if (commandName === 'git') {
      result.hasGit = true;
      const lowerArgs = args.map((token) => token.toLowerCase());
      if (lowerArgs.some((token) => token === 'push')) {
        noteHighRisk(result, 'Git 远端写操作需要高危确认');
      } else if (lowerArgs.includes('reset') && lowerArgs.includes('--hard')) {
        noteHighRisk(result, 'Git reset --hard 需要高危确认');
      }
    } else if (commandName === 'rm') {
      const parsedArgs = analyzeRmArguments(args);
      if (parsedArgs.recursive && parsedArgs.force) {
        const root = parsedArgs.operands.some(isRootTarget)
          || rawTokens.some((token) => isRootTarget(token.raw));
        if (root) {
          noteDeny(result, '灾难性磁盘或根目录破坏命令');
        } else {
          noteHighRisk(result, '递归强制删除需要高危确认');
        }
      }
    } else if (commandName === 'rd' || commandName === 'rmdir') {
      const parsedArgs = analyzeRdArguments(args);
      if (parsedArgs.recursive) {
        const root = parsedArgs.operands.some(isRootTarget)
          || rawTokens.some((token) => isRootTarget(token.raw));
        if (root) {
          noteDeny(result, '灾难性磁盘或根目录破坏命令');
        } else {
          noteHighRisk(result, '递归删除需要高危确认');
        }
      }
    } else if (commandName === 'del' || commandName === 'erase') {
      const parsedArgs = analyzeDelArguments(args);
      const root = parsedArgs.operands.some(isRootTarget)
        || rawTokens.some((token) => isRootTarget(token.raw));
      if (parsedArgs.recursive && parsedArgs.quiet) {
        if (root) {
          noteDeny(result, '灾难性磁盘或根目录破坏命令');
        } else {
          noteHighRisk(result, '递归删除需要高危确认');
        }
      } else if (root) {
        noteHighRisk(result, '删除盘符根目标需要高危确认');
      }
    } else if (commandName === 'remove-item') {
      const parsedArgs = analyzePowerShellDeleteArguments(args);
      const root = parsedArgs.operands.some(isRootTarget)
        || rawTokens.some((token) => isRootTarget(token.raw));
      if (parsedArgs.recursive && parsedArgs.force) {
        if (root) {
          noteDeny(result, '灾难性磁盘或根目录破坏命令');
        } else {
          noteHighRisk(result, '递归删除需要高危确认');
        }
      } else if (root) {
        noteHighRisk(result, '删除盘符根目标需要高危确认');
      }
    } else if (commandName === 'format') {
      if (
        args.some(isDriveRootArgument)
        || rawTokens.some((token) => isDriveRootArgument(token.raw))
      ) {
        noteDeny(result, '灾难性磁盘或根目录破坏命令');
      }
    } else if (commandName === 'mkfs' || commandName.startsWith('mkfs.')) {
      noteDeny(result, '灾难性磁盘或根目录破坏命令');
    } else if (commandName === 'dd') {
      if (args.some((token) => /^of=\/dev\//i.test(token))) {
        noteDeny(result, '灾难性磁盘或根目录破坏命令');
      }
    } else if (commandName === 'reg') {
      if (
        args.some((token) => token.toLowerCase() === 'add')
        && /CurrentVersion[\\/]+Run/i.test(normalized.join(' '))
      ) {
        noteHighRisk(result, '高危命令或访问凭据/启动项');
      }
    } else if (commandName === 'schtasks') {
      if (args.some((token) => token.toLowerCase() === '/create')) {
        noteHighRisk(result, '高危命令或访问凭据/启动项');
      }
    } else if (commandName === 'sc') {
      if (args[0]?.toLowerCase() === 'create') {
        noteHighRisk(result, '高危命令或访问凭据/启动项');
      }
    } else if (commandName === 'cmdkey' || commandName === 'vaultcmd') {
      noteHighRisk(result, '高危命令或访问凭据/启动项');
    }
  }
  return result;
}

function analyzeCommandString(
  command: string,
  depth: number,
  aliases: Map<string, string> = new Map(),
): DangerousAnalysis {
  return analyzeParsedCommand(command, lexShellCommand(command), depth, aliases);
}

function detectIndirectExecution(parsed: ParsedShellCommand): boolean {
  if (parsed.uncertain || parsed.hasMetaConstruct) return true;
  for (const rawTokens of parsed.segments) {
    const values = rawTokens.map((token) => token.value);
    if (values.length === 0) continue;
    const first = tokenBaseName(values[0]);
    const normalized = normalizeCommandTokens(values);
    const changed = normalized.length !== values.length
      || normalized.some((value, index) => value !== values[index]);
    if (changed) return true;
    if (WRAPPER_COMMANDS.has(first)) return true;
    if (DYNAMIC_SHELL_COMMANDS.has(first)) return true;
    if (SHELL_INTERPRETERS.has(first)) return true;
    if (
      first === 'find'
      && values.some((value) => ['-exec', '-execdir', '-ok', '-okdir'].includes(value.toLowerCase()))
    ) {
      return true;
    }
    if (!isSafeShape(values).safe) {
      const nestedCommand = values.slice(1).some((value) => {
        if (/^-[^-]/.test(value)) return false;
        if (/[\s\\;&|<>()$`*?[\]{}'"]/.test(value) || /[\\/]/.test(value)) return true;
        const candidate = tokenBaseName(value);
        if (candidate === 'mkfs' || candidate.startsWith('mkfs.')) return true;
        return COMMAND_LIKE_TOKENS.has(candidate);
      });
      if (nestedCommand) return true;
    }
  }
  return false;
}

function containsGitWord(text: string): boolean {
  return GLOBAL_GIT_WORD.test(text);
}

const SAFE_FLAGS: Record<string, RegExp> = {
  ls: /^-[lah]+$/,
  wc: /^-[lwc]$/,
  head: /^-n$/,
  tail: /^-n$/,
  grep: /^-[niFE]+$/,
  rg: /^-[niF]+$/,
};

function isSafeShape(tokens: string[]): { safe: boolean; paths: string[]; reason?: string } {
  const [cmd, ...rest] = tokens;
  if (!cmd) return { safe: false, paths: [], reason: '空命令' };
  if (cmd === 'pwd') {
    return rest.length === 0
      ? { safe: true, paths: [] }
      : { safe: false, paths: [], reason: 'pwd 不接受参数' };
  }
  if (cmd === 'ls' || cmd === 'dir') {
    const paths: string[] = [];
    for (const token of rest) {
      if (token.startsWith('-')) {
        if (cmd === 'dir' || !SAFE_FLAGS.ls.test(token)) {
          return { safe: false, paths: [], reason: `不允许的 ls flag: ${token}` };
        }
      } else paths.push(token);
    }
    return { safe: true, paths };
  }
  if (cmd === 'cat') {
    if (rest.length !== 1 || rest[0].startsWith('-')) {
      return { safe: false, paths: [], reason: 'cat 仅接受单个文件路径' };
    }
    return { safe: true, paths: rest };
  }
  if (cmd === 'head' || cmd === 'tail') {
    if (rest.length !== 3 || rest[0] !== '-n' || !/^\d+$/.test(rest[1]) || rest[2].startsWith('-')) {
      return { safe: false, paths: [], reason: `${cmd} 仅允许 -n <N> <file>` };
    }
    return { safe: true, paths: [rest[2]] };
  }
  if (cmd === 'wc') {
    const flags = rest.filter((t) => t.startsWith('-'));
    const paths = rest.filter((t) => !t.startsWith('-'));
    if (flags.length !== 1 || !SAFE_FLAGS.wc.test(flags[0]) || paths.length !== 1) {
      return { safe: false, paths: [], reason: 'wc 仅允许 -l|-w|-c <file>' };
    }
    return { safe: true, paths };
  }
  if (cmd === 'grep') {
    const operands: string[] = [];
    for (const token of rest) {
      if (token.startsWith('-')) {
        if (!SAFE_FLAGS.grep.test(token)) {
          return { safe: false, paths: [], reason: `不允许的 grep flag: ${token}` };
        }
      } else operands.push(token);
    }
    if (operands.length !== 2) return { safe: false, paths: [], reason: 'grep 需要 pattern 与单个 file' };
    return { safe: true, paths: operands.slice(1) };
  }
  if (cmd === 'rg') {
    const operands: string[] = [];
    for (const token of rest) {
      if (token.startsWith('-')) {
        if (!SAFE_FLAGS.rg.test(token)) {
          return { safe: false, paths: [], reason: `不允许的 rg flag: ${token}` };
        }
      } else operands.push(token);
    }
    if (operands.length !== 2) return { safe: false, paths: [], reason: 'rg 需要 pattern 与单个 path' };
    return { safe: true, paths: operands.slice(1) };
  }
  if (cmd === 'find') {
    const dir = rest[0];
    if (!dir || dir.startsWith('-')) {
      return { safe: false, paths: [], reason: 'find 需以目录开头' };
    }
    const tail = rest.slice(1);
    if (
      tail.length !== 4
      || tail[0] !== '-name'
      || tail[2] !== '-type'
      || !['f', 'd'].includes(tail[3])
    ) {
      return { safe: false, paths: [], reason: 'find 仅允许 <dir> -name <pattern> -type f|d' };
    }
    return { safe: true, paths: [dir] };
  }
  if (
    (cmd === 'node' || cmd === 'npm' || cmd === 'pnpm' || cmd === 'python')
    && rest.length === 1
    && rest[0] === '--version'
  ) {
    return { safe: true, paths: [] };
  }
  if (
    (cmd === 'type' || cmd === 'where')
    && rest.length === 1
    && /^[A-Za-z0-9._-]+$/.test(rest[0])
  ) {
    return { safe: true, paths: [] };
  }
  return { safe: false, paths: [], reason: `命令不在安全白名单: ${cmd}` };
}

export async function classifyShellCommand(
  command: string,
  opts: ShellClassificationOptions,
): Promise<ShellCommandClassification> {
  const commandSha256 = createHash('sha256').update(command, 'utf8').digest('hex');
  const commandLength = Buffer.byteLength(command, 'utf8');
  const base = { commandSha256, commandLength };
  const deny = (reason: string): ShellCommandClassification => ({
    ...base,
    tier: 'deny',
    approvalClass: 'shell',
    risk: 'high-risk',
    hardDenyRule: 'platform.catastrophic-target',
    reason,
    sessionEligible: false,
  });
  const highRisk = (reason: string): ShellCommandClassification => ({
    ...base,
    tier: 'high-risk',
    approvalClass: 'human_required',
    risk: 'high-risk',
    reason,
    sessionEligible: false,
  });
  const ask = (reason: string, sessionEligible: boolean): ShellCommandClassification => ({
    ...base,
    tier: 'ask',
    approvalClass: 'shell',
    risk: 'write',
    reason,
    sessionEligible,
  });
  const allow = (reason: string): ShellCommandClassification => ({
    ...base,
    tier: 'allow',
    approvalClass: 'shell',
    risk: 'read',
    reason,
    sessionEligible: false,
  });

  const parsed = lexShellCommand(command);
  const analysis = analyzeParsedCommand(command, parsed, MAX_SHELL_DEPTH, new Map());
  if (analysis.denyReason) return deny(analysis.denyReason);
  if (analysis.highRiskReason) return highRisk(analysis.highRiskReason);

  const indirect = detectIndirectExecution(parsed);
  const hasMeta = SHELL_METACHAR.test(command);
  const metaConstruct = parsed.hasMetaConstruct;
  const fallbackTokens = parsed.segments.length === 1
    ? parsed.segments[0].map((token) => token.value)
    : [];
  const fallbackShape = isSafeShape(fallbackTokens);

  if (!parsed.uncertain && !metaConstruct && !indirect && !hasMeta && parsed.segments.length === 1 && fallbackShape.safe) {
    for (const rawPath of fallbackShape.paths) {
      if (/^~[^/\\]*(?:[\\/]|$)/.test(rawPath)) {
        return ask('以 ~ 开头的路径参数需要确认', false);
      }
      const resolved = isAbsolutePath(rawPath)
        ? rawPath
        : resolvePath(opts.cwd, rawPath);
      const absolute = resolved.replace(/\\/g, '/');
      const inspected = await opts.probe.inspect(absolute);
      if (inspected.isReparsePoint) return deny('安全命令访问了 reparse 路径');
      if (pathKeyOf(inspected.canonicalPath) === pathKeyOf(opts.cwd)) continue;
      const verdict = await opts.inspectPath(inspected.canonicalPath);
      if (verdict.hardDeny) return deny('安全命令访问硬拒绝目标');
      if (verdict.highRisk) return highRisk('安全命令访问高危/凭据目标');
      if (!verdict.safeRead) return ask('安全命令的路径参数不在工作区或信任目录', true);
    }
    return allow('安全只读命令白名单');
  }

  if (analysis.hasGit || containsGitWord(parsed.deobfuscated)) {
    return ask('P0 不自动放行任何 git 命令', false);
  }
  if (hasMeta || metaConstruct || parsed.uncertain || indirect) {
    return ask('命令包含管道/重定向/元构造或无法静态判定的语法', false);
  }
  return ask(fallbackShape.reason ?? '不在安全白名单', true);
}

export function shellAuditCwdKey(workspaceRoot: string): string {
  return pathKeyOf(workspaceRoot);
}
