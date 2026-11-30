/**
 * Outgoing-prompt guard for the radar chat panel.
 *
 * Kept as a pure factory so the contract is unit-testable: while a privacy flip is in
 * flight or after a failed revocation, no prompt may be sent even though the composer
 * stays editable (typing must not be frozen by transient state). The session is opened
 * lazily here as well, so "send" always targets a real session.
 */
export interface SendGuardInput {
  isChanging(): boolean;
  isBlocked(): boolean;
  ensureSession(): Promise<string | null>;
  epoch(): number;
}

export type SendGuardResult = { ok: true; sessionId: string } | { ok: false; reason: string };

export function createSendGuard(input: SendGuardInput): () => Promise<SendGuardResult> {
  return async () => {
    if (input.isChanging()) return { ok: false, reason: '隐私设置正在切换，请稍候再发送' };
    if (input.isBlocked()) return { ok: false, reason: '隐私设置未完成，对话已暂停；请先处理隐私设置' };
    const epoch = input.epoch();
    const sessionId = await input.ensureSession();
    if (!sessionId) return { ok: false, reason: '对话会话暂不可用，请稍后重试' };
    if (epoch !== input.epoch()) return { ok: false, reason: '隐私设置已变更，请重新发送' };
    return { ok: true, sessionId };
  };
}
