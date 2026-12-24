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
const RECURSIVE_FORCE_RM =
  /(^|[\s;|&])rm\s+(?:-[^\s|]*\s+)*-{1,2}[A-Za-z]*(?:[rR][A-Za-z]*[fF]|[fF][A-Za-z]*[rR])[A-Za-z]*(\s|$)/;
const DISK_DESTRUCTION =
  /(^|[\s;|&])mkfs(?:\.\w+)?(\s|$)|(^|[\s;|&])format\s+[A-Za-z]:(\s|$)|(^|[\s;|&])dd\s[^\n|;&]*\bof=\/dev\//i;
const GIT_COMMAND = /(^|[\s;|&])git(\s|$)/i;
const GIT_REMOTE_WRITE = /(^|[\s;|&])git\b[^\n]*\bpush\b/;
const HIGH_RISK_COMMAND =
  /\b(reg\s+add\b[^\n]*CurrentVersion[\\/]+Run|schtasks\s+\/create\b|sc\s+create\b|cmdkey\b|vaultcmd\b)|id_rsa|id_ed25519|\.ssh[\\/]|\.aws[\\/]|\.gnupg[\\/]/i;
const ROOT_ARGUMENT = /(?:^|[\s"'`])(?:\/\*?|~\/|~|\$\{?HOME\}?|%USERPROFILE%|[A-Za-z]:[\\/]{0,2})(?=$|[\s"'`;&|])/;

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

const SAFE_FLAGS: Record<string, RegExp> = {
  ls: /^-[lah]+$/,
  wc: /^-[lwc]+$/,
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
    if (rest.length === 0 || rest.some((t) => t.startsWith('-'))) {
      return { safe: false, paths: [], reason: 'cat 仅接受文件路径' };
    }
    return { safe: true, paths: rest };
  }
  if (cmd === 'head' || cmd === 'tail') {
    if (rest.length < 3 || rest[0] !== '-n' || !/^\d+$/.test(rest[1])) {
      return { safe: false, paths: [], reason: `${cmd} 仅允许 -n <N> <file>` };
    }
    const files = rest.slice(2);
    if (files.some((t) => t.startsWith('-'))) {
      return { safe: false, paths: [], reason: `${cmd} 仅允许 -n <N> <file>` };
    }
    return { safe: true, paths: files };
  }
  if (cmd === 'wc') {
    const flags = rest.filter((t) => t.startsWith('-'));
    const paths = rest.filter((t) => !t.startsWith('-'));
    if (flags.length !== 1 || !SAFE_FLAGS.wc.test(flags[0]) || paths.length === 0) {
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
    if (operands.length < 2) return { safe: false, paths: [], reason: 'grep 需要 pattern 与 file' };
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
    if (operands.length < 2) return { safe: false, paths: [], reason: 'rg 需要 pattern 与 path' };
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
  if ((cmd === 'type' || cmd === 'where') && rest.length === 1 && !rest[0].startsWith('-')) {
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

  if (
    DISK_DESTRUCTION.test(command)
    || (RECURSIVE_FORCE_RM.test(command) && ROOT_ARGUMENT.test(command))
  ) {
    return deny('灾难性磁盘或根目录破坏命令');
  }
  if (GIT_REMOTE_WRITE.test(command)) return highRisk('Git 远端写操作需要高危确认');
  if (HIGH_RISK_PROCESS.test(command) || HIGH_RISK_COMMAND.test(command)) {
    return highRisk('高危命令或访问凭据/启动项');
  }
  if (SHELL_METACHAR.test(command)) {
    return ask('包含管道/重定向/复合命令', !GIT_COMMAND.test(command));
  }
  const tokens = tokenize(command);
  if (tokens[0]?.toLowerCase() === 'git' || GIT_COMMAND.test(command)) {
    return ask('P0 不自动放行任何 git 命令', false);
  }
  const shape = isSafeShape(tokens);
  if (!shape.safe) return ask(shape.reason ?? '不在安全白名单', true);

  for (const rawPath of shape.paths) {
    const resolved = isAbsolutePath(rawPath)
      ? rawPath
      : resolvePath(opts.cwd, rawPath);
    const absolute = resolved.replace(/\\/g, '/');
    const inspected = await opts.probe.inspect(absolute);
    if (inspected.isReparsePoint) return highRisk('安全命令访问了 reparse 路径');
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
