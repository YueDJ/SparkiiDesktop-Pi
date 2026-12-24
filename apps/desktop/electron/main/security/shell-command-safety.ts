import { createHash } from 'node:crypto';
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

const SHELL_METACHAR = /[|&;><`$()\r\n]/;
const HIGH_RISK_PROCESS =
  /\brm\s+-rf\b|\bgit\s+reset\s+--hard\b|\bdrop\s+(table|database)\b|\bmkfs\b|\bformat\s+/i;
const DISK_DESTRUCTION =
  /(^|[\s;|&])mkfs(?:\.\w+)?(\s|$)|(^|[\s;|&])format\s+[A-Za-z]:(\s|$)|(^|[\s;|&])dd\s[^\n|;&]*\bof=\/dev\//i;
const HIGH_RISK_COMMAND =
  /\b(reg\s+add\b[^\n]*CurrentVersion[\\/]+Run|schtasks\s+\/create\b|sc\s+create\b|cmdkey\b|vaultcmd\b)|id_rsa|id_ed25519|\.ssh[\\/]|\.aws[\\/]|\.gnupg[\\/]/i;
const RAW_GIT_PUSH =
  /(?:^|[^A-Za-z0-9_])git(?:\.exe|\.cmd)?\b[^\n;&|]*\bpush\b/i;
const RAW_GIT_RESET_HARD =
  /(?:^|[^A-Za-z0-9_])git(?:\.exe|\.cmd)?\b[^\n;&|]*\breset\b[^\n;&|]*--hard\b/i;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_INTERPRETERS = new Set(['bash', 'sh', 'zsh', 'dash', 'cmd', 'powershell', 'pwsh']);
const MAX_SHELL_DEPTH = 8;

function tokenize(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (const char of command.trim()) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

/** Split a shell line into compound command segments, honoring quotes. */
function splitCommandSegments(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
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
  for (const char of command.trim()) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (
      char === '\n'
      || char === '\r'
      || char === ';'
      || char === '|'
      || char === '&'
      || char === '('
      || char === ')'
      || char === '`'
    ) {
      pushSegment();
      continue;
    }
    if (/\s/.test(char)) {
      pushToken();
      continue;
    }
    current += char;
  }
  pushSegment();
  return segments;
}

/**
 * Conservative raw tokenization that ignores quote boundaries so nested
 * `bash -c '...'` / `cmd /c "..."` payloads are still scanned for catastrophic
 * commands and raw git push/reset patterns.
 */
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

/** Remove leading env assignments and common wrapper commands. */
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
    if (name === 'sudo') {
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
    if (name === 'nice') {
      current = skipWrapperOptions(current.slice(1), new Set(['-n', '--adjustment']));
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

/**
 * Normalize a segment to its effective command tokens. Also collapses an
 * unquoted Windows executable path containing spaces (for example
 * `C:/Program Files/Git/bin/git.exe status`) into the executable token.
 */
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

function isRootTarget(token: string): boolean {
  const value = token.replace(/^["']|["']$/g, '');
  if (!value) return false;
  if (/^[\\/]+\*?$/.test(value)) return true;
  if (/^~[^\\/]*[\\/]?\*?$/.test(value)) return true;
  if (/^\$\{?HOME\}?[\\/]?\*?$/i.test(value)) return true;
  if (/^%USERPROFILE%[\\/]?\*?$/i.test(value)) return true;
  if (/^[a-z]:[\\/]*\*?$/i.test(value)) return true;
  return false;
}

function isDriveRootArgument(token: string): boolean {
  return /^[a-z]:[\\/]*$/i.test(token.replace(/^["']|["']$/g, ''));
}

interface DangerousAnalysis {
  denyReason?: string;
  highRiskReason?: string;
  hasGit: boolean;
}

function applyRawFallbacks(command: string, result: DangerousAnalysis): void {
  const noteDeny = (reason: string): void => {
    if (!result.denyReason) result.denyReason = reason;
  };
  const noteHighRisk = (reason: string): void => {
    if (!result.highRiskReason) result.highRiskReason = reason;
  };

  if (RAW_GIT_PUSH.test(command)) noteHighRisk('Git 远端写操作需要高危确认');
  if (RAW_GIT_RESET_HARD.test(command)) noteHighRisk('Git reset --hard 需要高危确认');

  for (const tokens of rawCommandSegments(command)) {
    for (let index = 0; index < tokens.length; index += 1) {
      const name = tokenBaseName(tokens[index]);
      const args = tokens.slice(index + 1);
      if (name === 'rm') {
        const parsed = analyzeRmArguments(args);
        if (parsed.recursive && parsed.force && parsed.operands.some(isRootTarget)) {
          noteDeny('灾难性磁盘或根目录破坏命令');
        }
      } else if (name === 'rd' || name === 'rmdir') {
        const parsed = analyzeRdArguments(args);
        if (parsed.recursive && parsed.force && parsed.operands.some(isRootTarget)) {
          noteDeny('灾难性磁盘或根目录破坏命令');
        }
      } else if (name === 'format') {
        if (args.some(isDriveRootArgument)) noteDeny('灾难性磁盘或根目录破坏命令');
      } else if (name === 'mkfs' || name.startsWith('mkfs.')) {
        noteDeny('灾难性磁盘或根目录破坏命令');
      } else if (name === 'dd') {
        if (args.some((token) => /^of=\/dev\//i.test(token))) {
          noteDeny('灾难性磁盘或根目录破坏命令');
        }
      }
    }
  }
}

function mergeNestedAnalysis(target: DangerousAnalysis, nested: DangerousAnalysis): void {
  if (!target.denyReason && nested.denyReason) target.denyReason = nested.denyReason;
  if (!target.highRiskReason && nested.highRiskReason) target.highRiskReason = nested.highRiskReason;
  if (nested.hasGit) target.hasGit = true;
}

function analyzeCommandString(command: string, depth: number): DangerousAnalysis {
  const result: DangerousAnalysis = { hasGit: false };
  const noteDeny = (reason: string): void => {
    if (!result.denyReason) result.denyReason = reason;
  };
  const noteHighRisk = (reason: string): void => {
    if (!result.highRiskReason) result.highRiskReason = reason;
  };

  if (DISK_DESTRUCTION.test(command)) noteDeny('灾难性磁盘或根目录破坏命令');
  if (HIGH_RISK_PROCESS.test(command)) noteHighRisk('高危命令或访问凭据/启动项');
  if (HIGH_RISK_COMMAND.test(command)) noteHighRisk('高危命令或访问凭据/启动项');
  applyRawFallbacks(command, result);

  if (depth <= 0) return result;

  for (const rawTokens of splitCommandSegments(command)) {
    const tokens = normalizeCommandTokens(rawTokens);
    if (tokens.length === 0) continue;
    const commandName = tokenBaseName(tokens[0]);
    const args = tokens.slice(1);

    const shellPayload = extractShellPayload(tokens);
    if (shellPayload) {
      mergeNestedAnalysis(result, analyzeCommandString(shellPayload, depth - 1));
    }

    if (commandName === 'git') {
      result.hasGit = true;
      const lowerArgs = args.map((token) => token.toLowerCase());
      if (lowerArgs.some((token) => token === 'push')) {
        noteHighRisk('Git 远端写操作需要高危确认');
      } else if (lowerArgs.includes('reset') && lowerArgs.includes('--hard')) {
        noteHighRisk('Git reset --hard 需要高危确认');
      }
    } else if (commandName === 'rm') {
      const parsed = analyzeRmArguments(args);
      if (parsed.recursive && parsed.force) {
        if (parsed.operands.some(isRootTarget)) {
          noteDeny('灾难性磁盘或根目录破坏命令');
        } else {
          noteHighRisk('递归强制删除需要高危确认');
        }
      }
    } else if (commandName === 'rd' || commandName === 'rmdir') {
      const parsed = analyzeRdArguments(args);
      if (parsed.recursive && parsed.force) {
        if (parsed.operands.some(isRootTarget)) {
          noteDeny('灾难性磁盘或根目录破坏命令');
        } else {
          noteHighRisk('递归删除需要高危确认');
        }
      }
    } else if (commandName === 'format') {
      if (args.some(isDriveRootArgument)) noteDeny('灾难性磁盘或根目录破坏命令');
    } else if (commandName === 'mkfs' || commandName.startsWith('mkfs.')) {
      noteDeny('灾难性磁盘或根目录破坏命令');
    } else if (commandName === 'dd') {
      if (args.some((token) => /^of=\/dev\//i.test(token))) {
        noteDeny('灾难性磁盘或根目录破坏命令');
      }
    } else if (commandName === 'reg') {
      if (
        args.some((token) => token.toLowerCase() === 'add')
        && /CurrentVersion[\\/]+Run/i.test(tokens.join(' '))
      ) {
        noteHighRisk('高危命令或访问凭据/启动项');
      }
    } else if (commandName === 'schtasks') {
      if (args.some((token) => token.toLowerCase() === '/create')) {
        noteHighRisk('高危命令或访问凭据/启动项');
      }
    } else if (commandName === 'sc') {
      if (args[0]?.toLowerCase() === 'create') {
        noteHighRisk('高危命令或访问凭据/启动项');
      }
    } else if (commandName === 'cmdkey' || commandName === 'vaultcmd') {
      noteHighRisk('高危命令或访问凭据/启动项');
    }
  }
  return result;
}

function analyzeDangerousCommand(command: string): DangerousAnalysis {
  return analyzeCommandString(command, MAX_SHELL_DEPTH);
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
    // `type node` / `where node` 的参数是命令名，不是文件路径，不做工作区路径校验。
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

  const analysis = analyzeDangerousCommand(command);
  if (analysis.denyReason) return deny(analysis.denyReason);
  if (analysis.highRiskReason) return highRisk(analysis.highRiskReason);
  if (SHELL_METACHAR.test(command)) {
    return ask('包含管道/重定向/复合命令', !analysis.hasGit);
  }
  const tokens = tokenize(command);
  if (analysis.hasGit) return ask('P0 不自动放行任何 git 命令', false);
  const shape = isSafeShape(tokens);
  if (!shape.safe) return ask(shape.reason ?? '不在安全白名单', true);

  for (const rawPath of shape.paths) {
    if (/^~[^/\\]*(?:[\\/]|$)/.test(rawPath)) {
      return ask('以 ~ 开头的路径参数需要确认', true);
    }
    const resolved = isAbsolutePath(rawPath)
      ? rawPath
      : resolvePath(opts.cwd, rawPath);
    const absolute = resolved.replace(/\\/g, '/');
    const inspected = await opts.probe.inspect(absolute);
    if (inspected.isReparsePoint) return deny('安全命令访问了 reparse 路径');
    // 白名单命令以工作目录本身作为只读搜索根（如 `find .`）属于工作区范围；
    // 目标根本身不是可写/可删对象，但只读遍历它是安全的。
    if (pathKeyOf(inspected.canonicalPath) === pathKeyOf(opts.cwd)) continue;
    const verdict = await opts.inspectPath(inspected.canonicalPath);
    if (verdict.hardDeny) return deny('安全命令访问硬拒绝目标');
    if (verdict.highRisk) return highRisk('安全命令访问高危/凭据目标');
    if (!verdict.safeRead) return ask('安全命令的路径参数不在工作区或信任目录', true);
  }
  return allow('安全只读命令白名单');
}

export function shellAuditCwdKey(workspaceRoot: string): string {
  return pathKeyOf(workspaceRoot);
}
