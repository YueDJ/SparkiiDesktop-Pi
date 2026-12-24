import { win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { WorkspacePathProbe } from '@sparkii/approval';
import { classifyShellCommand } from '../electron/main/security/shell-command-safety.js';

function normalizeProbePath(value: string): string {
  if (/^[A-Za-z]:[\\/]/.test(value)) {
    return win32.normalize(value.replace(/\//g, '\\')).replace(/\\/g, '/');
  }
  return value;
}

const probe: WorkspacePathProbe = {
  inspect: async (target) => {
    const canonicalPath = normalizeProbePath(target);
    return {
      displayPath: target,
      canonicalPath,
      identity: `object:${canonicalPath.toLowerCase()}`,
      nearestExistingAncestor: canonicalPath,
      isDirectory: false,
      isReparsePoint: false,
      exists: true,
    };
  },
  isSameOrDescendant: async (root, target) => {
    const r = normalizeProbePath(root).toLowerCase();
    const t = normalizeProbePath(target).toLowerCase();
    return t === r || t.startsWith(`${r}/`);
  },
  isSameObject: async (a, b) =>
    normalizeProbePath(a).toLowerCase() === normalizeProbePath(b).toLowerCase(),
};

const opts = {
  cwd: 'C:/ws',
  probe,
  inspectPath: async (absolute: string) => {
    const low = absolute.toLowerCase();
    if (low.includes('.ssh') || low.includes('/.env')) {
      return { safeRead: true, highRisk: true, hardDeny: false };
    }
    if (low.startsWith('c:/windows/')) {
      return { safeRead: true, highRisk: true, hardDeny: false };
    }
    if (low.includes('/.sparkii/')) {
      return { safeRead: false, highRisk: false, hardDeny: true };
    }
    if (low.startsWith('c:/ws/') || low.startsWith('c:/trusted/')) {
      return { safeRead: true, highRisk: false, hardDeny: false };
    }
    return { safeRead: false, highRisk: false, hardDeny: false };
  },
};

describe('classifyShellCommand allow list', () => {
  it.each([
    'pwd',
    'ls',
    'ls -l',
    'ls -la',
    'ls -al',
    'ls -h',
    'ls -lah src',
    'cat README.md',
    'head -n 5 a.txt',
    'tail -n 10 a.txt',
    'wc -l a.txt',
    'wc -w a.txt',
    'grep -n export src/a.ts',
    'grep -i -F needle src/a.ts',
    'rg -n needle src',
    'find . -name "*.ts" -type f',
    'find src -name "*.md" -type d',
    'node --version',
    'npm --version',
    'pnpm --version',
    'python --version',
    'type node',
    'where node',
    'dir src',
    'cat C:/trusted/a.txt',
  ])('allows safe read-only command: %s', async (command) => {
    const result = await classifyShellCommand(command, opts);
    expect(result.tier).toBe('allow');
    expect(result.sessionEligible).toBe(false);
  });

  it('keeps recursive force delete as high-risk and catastrophic delete as hard deny', async () => {
    expect(await classifyShellCommand('rm -rf src', opts)).toMatchObject({
      tier: 'high-risk',
      risk: 'high-risk',
    });
    const catastrophic = ['rm', '-rf', '/'].join(' ');
    expect(await classifyShellCommand(catastrophic, opts)).toMatchObject({
      tier: 'deny',
      hardDenyRule: 'platform.catastrophic-target',
    });
    expect(await classifyShellCommand('git push origin main', opts)).toMatchObject({
      tier: 'high-risk',
    });
  });

  it('classifies all git commands as at least ask and never session-eligible', async () => {
    for (const command of [
      'git status --porcelain=v1',
      'git log --oneline -n 5',
      'git log --output=x.txt',
      'git diff --ext-diff',
      'git -c core.pager=x log',
    ]) {
      const result = await classifyShellCommand(command, opts);
      expect(result.tier).toBe('ask');
      expect(result.sessionEligible).toBe(false);
    }
  });

  it.each([
    'ls --color',
    'ls | cat',
    'echo hi',
    'find . -exec rm {} ;',
    'grep -f C:/Users/me/.ssh/id_rsa src/a.ts',
    'rg --files',
    'cat /etc/passwd',
    'cat ../outside.txt',
    'rm -rf src && ls',
    'wc -lw a.txt',
    'cat a.txt b.txt',
    'cat ~/secret.txt',
    'cat ~root/secret.txt',
    'cat C:/ws/../outside.txt',
    'type C:/ws/.env',
    'where C:/Windows/win.ini',
  ])('never allows dangerous or unknown shape: %s', async (command) => {
    const result = await classifyShellCommand(command, opts);
    expect(result.tier).not.toBe('allow');
  });

  it('detects recursive force rm regardless of flag order and denies root targets', async () => {
    for (const command of [
      'rm -fr src',
      'rm -r -f src',
      'rm -f -r src',
      'rm --recursive --force src',
      'rm -Rf src',
      'rm --recursive -f src',
    ]) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'high-risk',
        risk: 'high-risk',
        sessionEligible: false,
      });
    }
    for (const command of [
      'rm -r -f /',
      'rm -f -r /',
      'rm --recursive -f /',
      'rm -rf /*',
      'rm -fr ~/',
      'rm -rf C:\\',
      'rm -rf C:/',
    ]) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'deny',
        hardDenyRule: 'platform.catastrophic-target',
        sessionEligible: false,
      });
    }
  });

  it('hard-denies format variants and marks git reset --hard high-risk', async () => {
    for (const command of ['format C:\\', 'format /q C:', 'format C:']) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'deny',
        hardDenyRule: 'platform.catastrophic-target',
        sessionEligible: false,
      });
    }
    for (const command of ['git reset HEAD --hard', 'git reset --hard HEAD']) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'high-risk',
        sessionEligible: false,
      });
    }
  });

  it('hard-denies wrapped and nested catastrophic commands', async () => {
    for (const command of [
      "bash -c 'rm -rf /'",
      'sh -c "rm -rf /"',
      "bash -c 'rm -r -f /'",
      "sh -c 'rm --recursive --force /'",
      'command rm -rf /',
      'env rm -rf /',
      'sudo rm -rf /',
      'timeout 5 rm -rf /',
      'busybox rm -rf /',
      'nice -n 5 rm -rf /',
      "bash -c 'sudo rm -r -f /'",
      'cmd /c format /q C:',
      'cmd.exe /c "format /fs:ntfs C:"',
      'bash -c "format /q C:"',
      'env FOO=1 rm -r -f C:\\',
    ]) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'deny',
        hardDenyRule: 'platform.catastrophic-target',
        sessionEligible: false,
      });
    }
  });

  it('hard-denies Windows rd/rmdir recursive silent deletes on roots and marks relative ones high-risk', async () => {
    for (const command of ['rd /s /q C:\\', 'rmdir /s /q C:/', 'cmd /c rd /s /q C:\\']) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'deny',
        hardDenyRule: 'platform.catastrophic-target',
        sessionEligible: false,
      });
    }
    for (const command of ['rd /s /q src', 'rmdir /s /q build']) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'high-risk',
        sessionEligible: false,
      });
    }
  });

  it('does not allow whitelist commands through wrappers or nested shells', async () => {
    for (const command of [
      "bash -c 'ls -l'",
      'env ls -l',
      'command cat README.md',
      'sudo cat README.md',
      'pnpm exec ls -l',
      'npx ls',
      'busybox cat README.md',
      'timeout 5 ls -l',
    ]) {
      const result = await classifyShellCommand(command, opts);
      expect(result.tier, command).not.toBe('allow');
    }
  });

  it('marks wrapped and nested git push/reset high-risk and never session-eligible', async () => {
    for (const command of [
      'env git push origin main',
      'FOO=1 git push origin main',
      'GIT_PAGER=cat git push origin main',
      'command git push origin main',
      "bash -c 'git push origin main'",
      'sh -c "git push origin main"',
      'sudo git push origin main',
      'timeout 5 git push origin main',
      'busybox git push origin main',
      'env git.exe push origin main',
      'pnpm exec git push origin main',
      'npm exec --yes git push origin main',
      "bash -c 'git reset HEAD --hard'",
      'FOO=1 git reset HEAD --hard',
      'sudo git reset --hard HEAD',
    ]) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'high-risk',
        sessionEligible: false,
      });
    }
  });

  it('classifies wrapped and nested git status/log as ask and never session-eligible', async () => {
    for (const command of [
      'env git status',
      'FOO=1 git status',
      'GIT_PAGER=cat git log',
      'pnpm exec git status',
      'npm exec --yes git status',
      "bash -c 'git status'",
      'command git status',
      'sudo git status',
      'npx git status',
      'cmd /c git status',
      "sh -c 'git log --oneline -n 5'",
    ]) {
      const result = await classifyShellCommand(command, opts);
      expect(result.tier, command).toBe('ask');
      expect(result.sessionEligible, command).toBe(false);
    }
  });

  it('does not mistake path arguments named git for git commands', async () => {
    expect(await classifyShellCommand('ls C:/ws/git', opts)).toMatchObject({
      tier: 'allow',
      sessionEligible: false,
    });
    const catGit = await classifyShellCommand('cat /git', opts);
    expect(catGit.tier).toBe('ask');
    expect(catGit.sessionEligible).toBe(true);
  });

  it('treats git.exe and path-form git commands as git and never session-eligible', async () => {
    for (const command of [
      'git.exe status --porcelain=v1',
      'C:/Program Files/Git/bin/git.exe status',
      'git.exe log --oneline -n 5',
    ]) {
      const result = await classifyShellCommand(command, opts);
      expect(result.tier, command).toBe('ask');
      expect(result.sessionEligible, command).toBe(false);
    }
    expect(await classifyShellCommand('C:/Program Files/Git/bin/git.exe push origin main', opts))
      .toMatchObject({ tier: 'high-risk', sessionEligible: false });
    expect(await classifyShellCommand('git.exe reset HEAD --hard', opts))
      .toMatchObject({ tier: 'high-risk', sessionEligible: false });
  });

  it('treats .exe startup-command variants as high-risk', async () => {
    for (const command of [
      'reg.exe add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v x /d y',
      'schtasks.exe /create /tn x /tr y',
      'sc.exe create x binPath= y',
    ]) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'high-risk',
        sessionEligible: false,
      });
    }
  });

  it('marks whitelisted command reading a high-risk path as high-risk', async () => {
    for (const command of [
      'cat C:/Users/me/.ssh/id_rsa',
      'cat C:/ws/.env',
      'cat .env',
      'cat C:/Windows/win.ini',
    ]) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'high-risk',
        sessionEligible: false,
      });
    }
  });

  it('handles backslash-escaped and ANSI-C quoted command names', async () => {
    for (const command of [
      'r\\m -rf /',
      'r\\m -r -f /',
      'mkf\\s /dev/sda',
      'f\\ormat C:',
    ]) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'deny',
        hardDenyRule: 'platform.catastrophic-target',
        sessionEligible: false,
      });
    }
    for (const command of ['g\\it push origin main', 'g\\it reset HEAD --hard']) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'high-risk',
        sessionEligible: false,
      });
    }
    for (const command of ['g\\it status', "$'git' status", "$'g\\it' status"]) {
      const result = await classifyShellCommand(command, opts);
      expect(result.tier, command).toBe('ask');
      expect(result.sessionEligible, command).toBe(false);
    }
  });

  it('never session-remembers git under additional wrappers', async () => {
    for (const command of [
      'time git status',
      'time -p git status',
      'time git log --oneline',
      'watch git status',
      'watch -n 1 git status',
      'setsid git status',
      'stdbuf -o0 git status',
      'xargs git status',
      'find . -exec git status \\;',
      'find . -exec git status +',
      "env -S 'git status'",
      'strace -f git status',
      'script -qc "git status" /dev/null',
      'proxychains git status',
      'ionice git status',
      'chroot / git status',
    ]) {
      const result = await classifyShellCommand(command, opts);
      expect(result.tier, command).toBe('ask');
      expect(result.sessionEligible, command).toBe(false);
    }
    for (const command of [
      'time git push origin main',
      'xargs git push origin main',
      'find . -exec git push origin main \\;',
      "env -S 'git push origin main'",
      'script -qc "git push origin main" /dev/null',
      "env -S 'g\\it push origin main'",
    ]) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'high-risk',
        sessionEligible: false,
      });
    }
  });

  it('never allows or session-remembers commands behind wrapper utilities', async () => {
    for (const command of [
      'time ls',
      'time -p ls',
      'watch -n 1 ls',
      'setsid ls',
      'stdbuf -o0 ls',
      'xargs ls',
      "env -S 'ls'",
      'strace -f ls',
      'script -qc "ls" /dev/null',
      'proxychains ls',
      'ionice ls',
      'chroot / ls',
      'find . -exec ls \\;',
      'frobnicate ls',
      'chrt -f 1 ls',
      'setarch x86_64 ls',
      'ssh host ls',
      "bash -c 'ls -l'",
      'sh -c "ls"',
    ]) {
      const result = await classifyShellCommand(command, opts);
      expect(result.tier, command).not.toBe('allow');
      expect(result.sessionEligible, command).toBe(false);
    }
  });

  it('hard-denies root traversal variants including wrapped forms', async () => {
    for (const command of [
      'rm -rf /..',
      'rm -rf /../',
      'rm -rf /./',
      'rm -rf ~/..',
      'rm -rf C:\\..',
      'rm -rf C:\\..\\',
      'bash -c "rm -rf /.."',
      'rd /s /q C:\\..',
      'cmd /c rd /s /q C:\\..',
    ]) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'deny',
        hardDenyRule: 'platform.catastrophic-target',
        sessionEligible: false,
      });
    }
  });

  it('hard-denies Windows native delete variants on drives and marks relative ones high-risk', async () => {
    for (const command of [
      'del /f /s /q C:\\*',
      'cmd /c del /f /s /q C:\\*',
      'powershell -Command "Remove-Item -Recurse -Force C:/"',
      'Remove-Item -Recurse -Force C:\\',
    ]) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'deny',
        hardDenyRule: 'platform.catastrophic-target',
        sessionEligible: false,
      });
    }
    for (const command of ['del /f /s /q src\\*', 'Remove-Item -Recurse -Force build']) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'high-risk',
        sessionEligible: false,
      });
    }
  });

  it('locks the raw fallback for xargs and find -exec deletes', async () => {
    for (const command of [
      'xargs rm -rf /',
      'find / -exec rm -rf {} \\;',
      'find / -exec rm -rf {} +',
    ]) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'deny',
        hardDenyRule: 'platform.catastrophic-target',
        sessionEligible: false,
      });
    }
  });

  it('recursively analyzes re-parsed payloads for eval, trap, watch, su and unknown wrappers', async () => {
    for (const command of [
      "eval 'r\\m -rf /'",
      "eval 'r\\m -r -f /'",
      "eval 'mkf\\s /dev/sda'",
      "eval 'f\\ormat C:'",
      "trap 'r\\m -rf /' EXIT",
      "watch 'r\\m -rf /'",
      "su root -c 'r\\m -rf /'",
      "unknownwrap 'r\\m -rf /'",
      "unknownwrap 'r\\m' '-rf' '/'",
    ]) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'deny',
        hardDenyRule: 'platform.catastrophic-target',
        sessionEligible: false,
      });
    }
    for (const command of [
      "eval 'g\\it push origin main'",
      "trap 'g\\it push' EXIT",
      "watch 'g\\it push'",
      "su root -c 'g\\it push'",
      "watch 'g\\it reset HEAD --hard'",
      "unknownwrap 'g\\it push'",
    ]) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'high-risk',
        sessionEligible: false,
      });
    }
    for (const command of [
      "eval 'g\\it status'",
      "trap 'g\\it status' EXIT",
      "watch 'g\\it status'",
      "su root -c 'g\\it status'",
      "unknownwrap 'g\\it status'",
    ]) {
      const result = await classifyShellCommand(command, opts);
      expect(result.tier, command).toBe('ask');
      expect(result.sessionEligible, command).toBe(false);
    }
  });

  it('expands and quarantines alias definitions and invocations', async () => {
    for (const command of [
      'alias x=rm; x -rf /',
      'alias x=rm; x -r -f /',
      'shopt -s expand_aliases\nalias x=rm\nx -rf /',
      "alias x='r\\m'; x -rf /",
    ]) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'deny',
        hardDenyRule: 'platform.catastrophic-target',
        sessionEligible: false,
      });
    }
    expect(await classifyShellCommand('alias x=git; x push origin main', opts)).toMatchObject({
      tier: 'high-risk',
      sessionEligible: false,
    });
    for (const command of [
      'alias x=git; x status',
      'alias x=ls; x',
      'unalias x',
      'alias x=rm; unalias x; x -rf /',
    ]) {
      const result = await classifyShellCommand(command, opts);
      expect(result.tier, command).not.toBe('allow');
      expect(result.sessionEligible, command).toBe(false);
    }
  });

  it('quarantines pipeline, redirection, glob, function, subshell and dynamic constructs', async () => {
    for (const command of [
      'echo hi | cat',
      'echo hi > out.txt',
      'ls *',
      'ls ?',
      'echo {a,b}',
      'f() { ls; }; f',
      'function f { ls; }',
      "eval 'ls -l'",
      "trap 'ls' EXIT",
      'alias x=ls; x',
      '(ls)',
      'ls $(pwd)',
      'ls $HOME',
      'ls `pwd`',
    ]) {
      const result = await classifyShellCommand(command, opts);
      expect(result.tier, command).not.toBe('allow');
      expect(result.sessionEligible, command).toBe(false);
    }
  });

  it('hard-denies Windows delete traversal and drive wildcard variants', async () => {
    for (const command of [
      'rd /s C:\\',
      'rmdir /s C:\\',
      'echo y | rd /s C:\\',
      'del /s /q C:\\*.*',
      'Remove-Item -Recurse -Force C:\\*.*',
    ]) {
      expect(await classifyShellCommand(command, opts), command).toMatchObject({
        tier: 'deny',
        hardDenyRule: 'platform.catastrophic-target',
        sessionEligible: false,
      });
    }
  });

  it('never allows or session-remembers commands with dynamic or uncertain syntax', async () => {
    for (const command of [
      'CMD=rm; $CMD -rf /',
      'echo $(ls)',
      'echo `ls`',
      'cat $FILE',
      'cat "$FILE"',
      "cat 'unterminated",
      "echo $'\\q'",
    ]) {
      const result = await classifyShellCommand(command, opts);
      expect(result.tier, command).not.toBe('allow');
      expect(result.sessionEligible, command).toBe(false);
    }
  });

  it('hard-denies whitelisted commands touching reparse points', async () => {
    const reparseOpts = {
      ...opts,
      probe: {
        ...probe,
        inspect: async (target: string) => ({
          ...(await probe.inspect(target)),
          isReparsePoint: target.toLowerCase().endsWith('/link'),
        }),
      },
    };
    expect(await classifyShellCommand('cat C:/ws/link', reparseOpts)).toMatchObject({
      tier: 'deny',
      sessionEligible: false,
    });
  });
});
