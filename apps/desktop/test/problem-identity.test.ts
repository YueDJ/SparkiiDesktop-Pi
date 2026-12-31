import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ERROR_CODE_RE,
  PROBLEM_CODE_RE,
  normalizeErrorCode,
  normalizeMessageTemplate,
  problemCodeOf,
  problemIdentity,
  resolveProblemCodes,
  resolveSourceIdentity,
} from '../electron/main/problem-identity.js';

const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'problem-identity-golden.json'), 'utf8'));

describe('problem-identity shared golden vectors', () => {
  it('normalizes paths/filenames/markers/credentials/IDs deterministically to stable tokens', () => {
    for (const entry of fixture.messages) {
      expect(normalizeMessageTemplate(entry.message), entry.message).toBe(entry.template);
    }
    // 跨路径/文件名稳定：同一故障换目录/文件名/数字/时间/UUID 后模板相同。
    const a = normalizeMessageTemplate('写入失败：C:/Users/alice/a.docx 于 2026-12-01 10:00:00 会话 01a26f35-3376-75a8-af31-38b8cd62ec4b 第 3 次');
    const b = normalizeMessageTemplate('写入失败：D:/work/b.docx 于 2027-01-02 11:22:33 会话 02a26f35-3376-75a8-af31-38b8cd62ec4b 第 9 次');
    expect(a).toBe(b);
    expect(a).toContain('<PATH>');
    expect(a).toContain('<TIME>');
    expect(a).toContain('<ID>');
    // 模板上限 512 字符
    expect(normalizeMessageTemplate('x'.repeat(2000)).length).toBeLessThanOrEqual(512);
    // 凭据形状稳定映射
    expect(normalizeMessageTemplate('api_key=sk-live-secret Bearer abc.def sk-spk-123')).not.toContain('sk-live-secret');
    expect(normalizeMessageTemplate('api_key=sk-live-secret Bearer abc.def sk-spk-123')).not.toContain('abc.def');
  });

  it('folds unquoted/space/no-extension Chinese filenames, file URLs, key=value and JSON snippets without leaking names', () => {
    const pairs = [
      ['机密标书 解析失败', '另一份机密 解析失败'],
      ['我的 方案.docx 解析失败', '别人的 文档.docx 解析失败'],
      ['file:///C:/Users/alice/机密 标书.docx', 'file:///D:/work/别的 文档.docx'],
      ['path=C:/Users/alice/我的 方案.txt', 'path=D:/work/别的 文档.txt'],
      // 同一故障：文件名含空格 vs 不含空格必须落在同一路径模板/指纹。
      ['写入失败：C:/Users/alice/secret.docx', '写入失败：C:/Users/alice/我的 方案.docx'],
      ['写入失败：C:/Users/alice/secret', '写入失败：C:/Users/alice/我的 方案'],
      ['path=C:/Users/alice/foo.txt', 'path=C:/Users/alice/我的 方案.txt'],
      ['打开 机密标书 出错', '打开 另一份 出错'],
      ['机密标书 未找到', '另一份 未找到'],
      ['打开 机密标书', '打开 另一份'],
      ['读取 \\\\server\\share\\a.txt 失败', '读取 \\\\server\\share\\我的 方案 失败'],
      ['读取 /Users/alice/a.txt 失败', '读取 /Users/alice/我的 方案.txt 失败'],
      ['file=secret.docx 解析失败', 'file=我的 方案.docx 解析失败'],
      ['{"file":"我的 方案.docx","message":"失败"}', '{"file":"别的 文档.docx","message":"失败"}'],
      // 含空格/无扩展名路径 + 尾随叙述/标点：与无空格路径同模板/同指纹，绝不残留文件名片段。
      ['写入失败：C:/Users/alice/secret 于 2026-12-01 10:00:00', '写入失败：C:/Users/alice/我的 方案 于 2026-12-01 10:00:00'],
      ['读取 /Users/alice/a 于 2026-12-01 10:00:00', '读取 /Users/alice/我的 方案 于 2026-12-01 10:00:00'],
      ['读取 \\\\server\\share\\a 于 2026-12-01 10:00:00', '读取 \\\\server\\share\\我的 方案 于 2026-12-01 10:00:00'],
      ['path=C:/Users/alice/foo 于 2026-12-01 10:00:00', 'path=C:/Users/alice/我的 方案 于 2026-12-01 10:00:00'],
      ['写入失败：C:/Users/alice/secret，请检查', '写入失败：C:/Users/alice/我的 方案，请检查'],
      ['写入失败：C:/Users/alice/secret：请检查', '写入失败：C:/Users/alice/我的 方案：请检查'],
      ['写入失败：C:/Users/alice/secret 会话 01a26f35-3376-75a8-af31-38b8cd62ec4b', '写入失败：C:/Users/alice/我的 方案 会话 01a26f35-3376-75a8-af31-38b8cd62ec4b'],
    ];
    for (const [a, b] of pairs) {
      const ta = normalizeMessageTemplate(a);
      const tb = normalizeMessageTemplate(b);
      expect(ta, a).toBe(tb);
      for (const leak of ['机密标书', '另一份', '我的', '方案.docx', '别人的', '文档.docx', '别的', 'alice', 'work', 'secret', 'foo.txt', 'share']) {
        expect(ta, a).not.toContain(leak);
      }
      expect(problemIdentity({ component: 'ui', errorCode: 'AGENT_ERROR', message: a }).fingerprint)
        .toBe(problemIdentity({ component: 'ui', errorCode: 'AGENT_ERROR', message: b }).fingerprint);
    }
    expect(normalizeMessageTemplate('机密标书 解析失败')).toContain('<FILE>');
    expect(normalizeMessageTemplate('打开 机密标书 出错')).toBe('打开 <FILE> 出错');
    expect(normalizeMessageTemplate('机密标书 未找到')).toBe('<FILE> 未找到');
    expect(normalizeMessageTemplate('写入失败：C:/Users/alice/我的 方案 于 2026-12-01 10:00:00')).toBe('写入失败：<PATH> 于 <TIME>');
    expect(normalizeMessageTemplate('写入失败：C:/Users/alice/我的 方案，请检查')).toBe('写入失败：<PATH>，请检查');
    // 幂等：tokenizer 对已折叠模板不再漂移。
    for (const text of [
      '写入失败：C:/Users/alice/我的 方案 于 2026-12-01 10:00:00',
      '路径 C:/Users/alice/我的 方案：请检查',
      'path=C:/Users/alice/我的 方案 于 2026-12-01 10:00:00',
    ]) {
      const once = normalizeMessageTemplate(text);
      expect(normalizeMessageTemplate(once), once).toBe(once);
    }
    expect(normalizeMessageTemplate('file:///C:/Users/alice/机密 标书.docx')).toBe('<URL>');
    expect(normalizeMessageTemplate('{"file":"我的 方案.docx","message":"失败"}')).not.toContain('我的');
  });

  it('locks canonical identity fingerprints and problem codes across builds/versions', () => {
    for (const entry of fixture.identities) {
      const out = problemIdentity({ component: entry.component, errorCode: entry.errorCode, message: entry.message });
      expect(out.canonical).toBe(entry.canonical);
      expect(out.fingerprint).toBe(entry.fingerprint);
      expect(out.problemCode).toBe(entry.problemCode);
      expect(out.problemCode).toMatch(PROBLEM_CODE_RE);
      expect(out.problemCode).toBe(problemCodeOf(out.fingerprint));
      // 栈/函数名/行号不是输入，不会改变身份。
      expect(problemIdentity({ component: entry.component, errorCode: entry.errorCode, message: entry.message }).fingerprint).toBe(entry.fingerprint);
    }
  });

  it('defaults to 12 hex, expands colliding 12-prefix group deterministically to 16, and shrinks after removal', () => {
    const [a, b, c] = fixture.collisionFingerprints as string[];
    expect(problemCodeOf(a)).toHaveLength(14);
    const map = resolveProblemCodes([a, b, c]);
    expect(map.get(a)).toMatch(/^E-[0-9A-F]{16}$/);
    expect(map.get(b)).toMatch(/^E-[0-9A-F]{16}$/);
    expect(map.get(a)).not.toBe(map.get(b));
    expect(map.get(a)!.slice(0, 14)).toBe(map.get(b)!.slice(0, 14));
    expect(map.get(c)).toMatch(/^E-[0-9A-F]{12}$/);
    // 顺序无关
    expect([...resolveProblemCodes([c, b, a])].sort()).toEqual([...map].sort());
    // 碰撞伙伴删除后回到 12 位
    expect(resolveProblemCodes([a, c]).get(a)).toMatch(/^E-[0-9A-F]{12}$/);
    // 16 位仍碰撞也绝不产出 20+ 位非法码
    const f1 = 'a'.repeat(16) + '1'.repeat(48);
    const f2 = 'a'.repeat(16) + '2'.repeat(48);
    const extreme = resolveProblemCodes([f1, f2]);
    for (const code of extreme.values()) {
      expect(code).toMatch(/^E-[0-9A-F]{16}$/);
      expect(PROBLEM_CODE_RE.test(code)).toBe(true);
    }
    // 10 位等其它长度不合法
    expect(PROBLEM_CODE_RE.test('E-1234567890')).toBe(false);
    expect(PROBLEM_CODE_RE.test('E-1234567890AB')).toBe(true);
    expect(PROBLEM_CODE_RE.test('E-1234567890ABCDEF')).toBe(true);
  });

  it('normalizes error codes and maps sources including dynamic display names to bounded components', () => {
    expect(normalizeErrorCode('serialize-error')).toBe('SERIALIZE_ERROR');
    expect(normalizeErrorCode('serialize_error')).toBe('SERIALIZE_ERROR');
    expect(normalizeErrorCode('some weird/code value')).toMatch(ERROR_CODE_RE);
    expect(ERROR_CODE_RE.test(normalizeErrorCode('x'.repeat(500)))).toBe(true);
    expect(resolveSourceIdentity('platform-session.settings')).toMatchObject({ component: 'platform-session', errorCode: 'PLATFORM_SESSION_SETTINGS' });
    expect(resolveSourceIdentity('运行中心').component).toBe('ui');
    expect(resolveSourceIdentity('合同审核').component).toBe('ui');
    // 真实/动态中文显示名：固定 ui/AGENT_ERROR，不进入 hash；换显示名身份一致。
    for (const displayName of ['通用智能体', '标书写作智能体', '合同审核智能体', '企业知识问答', '财务采购审核', '招标雷达', '未来新智能体', 'My Agent', 'Custom Builder']) {
      expect(resolveSourceIdentity(displayName), displayName).toEqual({ component: 'ui', errorCode: 'AGENT_ERROR' });
    }
    const a = resolveSourceIdentity('标书写作智能体');
    const b = resolveSourceIdentity('合同审核智能体');
    const identityA = problemIdentity({ component: a.component, errorCode: a.errorCode, message: '同一故障' });
    const identityB = problemIdentity({ component: b.component, errorCode: b.errorCode, message: '同一故障' });
    expect(identityA.fingerprint).toBe(identityB.fingerprint);
    expect(identityA.problemCode).toBe(identityB.problemCode);
    // 真正未知的 ASCII 来源仍落 unknown + UNKNOWN_<8hex>
    const unknown = resolveSourceIdentity('weird.source');
    expect(unknown.component).toBe('unknown');
    expect(unknown.errorCode).toMatch(/^UNKNOWN_[0-9A-F]{8}$/);
    // golden source mapping 锁定
    for (const entry of fixture.sources) {
      expect(resolveSourceIdentity(entry.source), entry.source).toEqual({ component: entry.component, errorCode: entry.errorCode });
    }
  });
});

describe('C-11 shared credential shapes (bare sk- parity)', () => {
  it('uses the shared five-shape set and keeps sk-learn untouched', () => {
    expect(normalizeMessageTemplate('sk-12345678')).toBe('<REDACTED>');
    expect(normalizeMessageTemplate('sk-proj-abcdef123456')).toBe('<REDACTED>');
    expect(normalizeMessageTemplate('sk-learn stays')).toBe('sk-learn stays');
    expect(normalizeMessageTemplate('token sk-12345678 end')).toBe('token <REDACTED> end');
    expect(normalizeMessageTemplate('Bearer tok_zzz')).toBe('<REDACTED>');
    expect(normalizeMessageTemplate('postgres://user:pass@db.example.com/x')).toContain('<REDACTED>');
    const colonPassword = normalizeMessageTemplate('postgres://user:abc:def:ghi@db.example.com/x');
    expect(colonPassword).toContain('<REDACTED>');
    for (const part of ['abc', 'def', 'ghi']) expect(colonPassword).not.toContain(part);
    expect(normalizeMessageTemplate('api_key=<REDACTED>')).toBe('api_key=<REDACTED>');
    const jsonCred = normalizeMessageTemplate('{"password":"real secret"} {"api_key":"supersecret"}');
    expect(jsonCred).not.toContain('real secret');
    expect(jsonCred).not.toContain('supersecret');
    expect(normalizeMessageTemplate('api_key=supersecret')).toBe('api_key=<REDACTED>');
  });
});
