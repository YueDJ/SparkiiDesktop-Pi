/**
 * `start.cmd` 的构建出处（build provenance）契约。
 *
 * 真机事故：用户报「招标雷达的发送键还是一块灰」，复核后发现他那份 checkout
 * 落后 origin/main 5 个提交（HEAD e0b56bf），start.cmd 照常 build + launch，
 * 于是 PR #87 的发送键修复根本没进 bundle。界面上看不出自己跑的是哪一版，
 * 所以启动日志必须自报家门：
 *  - 打印分支 + 短哈希；
 *  - 与上游（没有 upstream 时退回 origin/main）比提交数，落后就 [WARN]；
 *  - 只提示、绝不自作主张 `git pull`（那会动用户的工作区）。
 *
 * 另外锁住纯 ASCII：cmd.exe 的控制台代码页不一定是 UTF-8，中文会变乱码，
 * 这条日志就失去「一眼对上版本」的作用。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..', '..');
const script = readFileSync(resolve(repo, 'start.cmd'), 'utf8');
const lines = script.split(/\r?\n/);
/** 不是注释、也不是 echo 文本的命令行。 */
const commands = lines
  .map((line) => line.trim())
  .filter((line) => line.length > 0 && !line.startsWith('rem ') && !line.startsWith('echo'));

describe('start.cmd build provenance', () => {
  it('prints the current branch and short commit hash', () => {
    expect(script).toContain('git rev-parse --abbrev-ref HEAD');
    expect(script).toContain('git rev-parse --short HEAD');
    expect(script).toMatch(/echo \[INFO\] Source: %GIT_BRANCH% @ %GIT_HASH%/);
  });

  it('counts commits behind the upstream, falling back to origin/main', () => {
    expect(script).toContain('git rev-list --count HEAD..@{u}');
    expect(script).toContain('git rev-list --count HEAD..origin/main');
  });

  it('warns loudly when the checkout is behind', () => {
    // 只看命令行里的分支判断 + 提示文本，避免匹配到注释。
    expect(script).toMatch(/if "%GIT_BEHIND%"=="0" goto :provenance_done/);
    expect(script).toMatch(/\[WARN\][^\r\n]*%GIT_BEHIND%[^\r\n]*behind %GIT_TRACKED%/);
    expect(script).toMatch(/\[WARN\] Run "git pull" and start again/);
  });

  it('never pulls on its own, so the user working tree is untouched', () => {
    // `git pull` 只允许出现在 echo 提示里；任何真正执行的 pull 都是回归。
    const pulls = commands.filter((line) => /\bgit\s+pull\b/.test(line));
    expect(pulls).toEqual([]);
  });

  it('runs before install/build/launch, so every startup log carries it', () => {
    const provenance = script.indexOf('===== Build provenance =====');
    const behindCheck = script.indexOf('git rev-list --count HEAD..@{u}');
    const install = script.indexOf('call pnpm install');
    const renderer = script.indexOf('call pnpm build:renderer');
    const noBuildJump = script.indexOf('goto :launch');
    const launch = script.indexOf('call pnpm exec electron');
    expect(provenance).toBeGreaterThan(-1);
    expect(behindCheck).toBeGreaterThan(provenance);
    expect(behindCheck).toBeLessThan(install);
    expect(behindCheck).toBeLessThan(renderer);
    // --no-build 直接跳到 :launch，也必须先经过这里的日志。
    expect(behindCheck).toBeLessThan(noBuildJump);
    expect(behindCheck).toBeLessThan(launch);
  });

  it('stays pure ASCII so cmd.exe never prints mojibake', () => {
    expect(script).toMatch(/^[\x00-\x7F]*$/);
  });
});
