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
    expect(resolveSourceIdentity('platform-session.settings').component).toBe('platform-session');
    expect(resolveSourceIdentity('运行中心').component).toBe('ui');
    expect(resolveSourceIdentity('合同审核').component).toBe('ui');
    for (const displayName of ['标书写作智能体', '机密项目智能体 A']) {
      const mapped = resolveSourceIdentity(displayName);
      expect(mapped.component).toBe('unknown');
      expect(mapped.errorCode).toMatch(/^UNKNOWN_[0-9A-F]{8}$/);
      expect(mapped.errorCode).not.toContain(displayName);
    }
    // 动态显示名不进入 identity hash：换显示名但同 component/errorCode/message 身份一致。
    const a = resolveSourceIdentity('显示名一');
    const b = resolveSourceIdentity('显示名二');
    expect(problemIdentity({ component: a.component, errorCode: 'SAME_CODE', message: '同一故障' }).fingerprint)
      .toBe(problemIdentity({ component: b.component, errorCode: 'SAME_CODE', message: '同一故障' }).fingerprint);
  });
});
