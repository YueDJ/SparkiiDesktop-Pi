import { useEffect, useId, useRef, useState } from 'react';
import type { PlatformLoginErrorCode, PlatformLoginResult, PlatformStatusView } from '../../electron/preload/api-types.js';
import { LoginWindowFrame } from './LoginWindowFrame.js';

export interface LoginGateProps {
  status: PlatformStatusView;
  /** 应用版本（115 页面显示「当前」，来自 getAppVersion）。 */
  appVersion?: string;
  onSubmit(input: { baseUrl: string; email: string; password: string; remember: boolean }): Promise<PlatformLoginResult>;
  onDismiss(): void;
  /** 版本过低时「前往软件更新」。 */
  onOpenUpdate?(): void;
}

/** 错误码 → 界面文案。服务端 message 永不进界面（契约 §3.1）。 */
const ERROR_COPY: Record<PlatformLoginErrorCode, string> = {
  BAD_CREDENTIALS: '账号或密码不正确',
  ACCOUNT_DISABLED: '账号已被停用',
  CLIENT_ACCESS_DISABLED: '该部署未开放客户端接入',
  FORBIDDEN: '没有登录权限',
  SESSION_EXPIRED: '登录已失效，请重新登录',
  SESSION_REVOKED: '登录已失效，请重新登录',
  RATE_LIMITED: '尝试过于频繁，请 6 秒后重试',
  VERSION_BLOCKED: '',
  AUTH_NOT_ACTIVE: '平台授权未激活，请联系管理员',
  UNSUPPORTED: '',
  NETWORK: '无法连接平台',
  INVALID_URL: '平台地址格式不正确',
  UNKNOWN: '登录失败，请稍后重试',
};

/**
 * 登录门（形态稿 01 / 02 / 03 / 04）：
 *  · 首启：地址可编辑 + 账号 + 密码；
 *  · 回访：地址折叠，账号预填；
 *  · 失败：同一张页，错误行高度固定；
 *  · 版本不匹配 / 平台不支持登录：整页阻断，一句原因 + 一个动作。
 * 底部常驻「先不登录，只用本地 Agent」。
 */
export function LoginGate({ status, appVersion, onSubmit, onDismiss, onOpenUpdate }: LoginGateProps) {
  const addressId = useId();
  const emailId = useId();
  const passwordId = useId();
  const returning = Boolean(status.baseUrl);
  const [editingAddress, setEditingAddress] = useState(!returning);
  const [baseUrl, setBaseUrl] = useState(status.baseUrl ?? '');
  const [email, setEmail] = useState(status.email ?? '');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  // 只在登录门首次挂载时决定是否把焦点放到密码框：回访且已记住账号。
  // 不能把 email 放进 effect 依赖：账号框每输入一个字符都会触发状态更新，
  // 旧写法会重跑 effect 把焦点抢到密码框，导致账号只进得去第一个字符（item 343）。
  const autoFocusPasswordOnMount = useRef(returning && Boolean(email)).current;

  useEffect(() => {
    if (autoFocusPasswordOnMount) passwordRef.current?.focus();
  }, [autoFocusPasswordOnMount]);

  if (status.blocked === 'version') {
    return (
      <LoginWindowFrame>
        <div className="platform-gate" data-testid="platform-gate-blocked">
          <div className="platform-gate-panel platform-gate-panel--blocked">
            <span className="platform-gate-logo" aria-hidden="true">S</span>
            <h1 className="platform-gate-title">暂时无法登录</h1>
            <p className="platform-gate-lead">
              客户端版本低于平台要求
              {status.requiredVersion ? `（需要 ${status.requiredVersion} · 当前 ${appVersion ?? '—'}）` : ''}
              ，处理完才能登录。
            </p>
            <div className="platform-gate-actions">
              <button type="button" className="platform-gate-primary" onClick={onOpenUpdate} disabled={!onOpenUpdate}>
                前往软件更新
              </button>
            </div>
            <p className="platform-gate-blocked-note">
              只影响平台登录 · <button type="button" className="platform-gate-link" onClick={onDismiss}>先不登录，只用本地 Agent</button>
            </p>
          </div>
        </div>
      </LoginWindowFrame>
    );
  }

  if (status.blocked === 'unsupported') {
    return (
      <LoginWindowFrame>
        <div className="platform-gate" data-testid="platform-gate-unsupported">
          <div className="platform-gate-panel platform-gate-panel--blocked">
            <span className="platform-gate-logo" aria-hidden="true">S</span>
            <h1 className="platform-gate-title">暂时无法登录</h1>
            <p className="platform-gate-lead">当前平台版本不支持账号登录，请联系管理员升级平台。</p>
            <p className="platform-gate-blocked-note">
              只影响平台登录 · <button type="button" className="platform-gate-link" onClick={onDismiss}>先不登录，只用本地 Agent</button>
            </p>
          </div>
        </div>
      </LoginWindowFrame>
    );
  }

  // 部署关闭了客户端接入：登录端点同样被挡，重新登录永远不会成功，所以只给本地能力。
  if (status.blocked === 'access') {
    return (
      <LoginWindowFrame>
        <div className="platform-gate" data-testid="platform-gate-access-disabled">
          <div className="platform-gate-panel platform-gate-panel--blocked">
            <span className="platform-gate-logo" aria-hidden="true">S</span>
            <h1 className="platform-gate-title">暂时无法登录</h1>
            <p className="platform-gate-lead">
              该部署未开放客户端接入。云端内容与招标雷达暂不可用，本地 Agent 与已有项目照常。
            </p>
            <p className="platform-gate-blocked-note">
              只影响平台能力 · <button type="button" className="platform-gate-link" onClick={onDismiss}>先不登录，只用本地 Agent</button>
            </p>
          </div>
        </div>
      </LoginWindowFrame>
    );
  }

  const submit = async () => {
    if (busy) return;
    const address = baseUrl.trim();
    if (!address) {
      setError('请输入平台地址');
      return;
    }
    setError('');
    setBusy(true);
    try {
      const result = await onSubmit({ baseUrl: address, email: email.trim(), password, remember });
      if (!result.ok) {
        if (result.code === 'VERSION_BLOCKED') {
          setError('');
          return;
        }
        setError(result.code ? ERROR_COPY[result.code] || ERROR_COPY.UNKNOWN : ERROR_COPY.UNKNOWN);
      }
    } catch {
      setError(ERROR_COPY.NETWORK);
    } finally {
      setBusy(false);
    }
  };

  return (
    <LoginWindowFrame>
      <div className="platform-gate" data-testid="platform-gate">
        <div className="platform-gate-panel">
        <span className="platform-gate-logo" aria-hidden="true">S</span>
        <h1 className="platform-gate-title">登录 SparkiiRAG</h1>
        <p className="platform-gate-lead">
          {returning
            ? '用平台账号登录，知识库与招标雷达配置会自动同步到本机。'
            : '登录后自动下发知识库数据集与招标雷达能力。不登录也能用本地 Agent 和已有项目。'}
        </p>

        {status.revokedAt && (
          <p className="platform-gate-revoked" role="status">该设备先前已被注销，请重新登录。</p>
        )}

        <form
          className="platform-gate-card"
          onSubmit={(event) => { event.preventDefault(); void submit(); }}
        >
          {returning && !editingAddress ? (
            <div className="platform-gate-address-row">
              <span className="platform-gate-dot" aria-hidden="true" />
              <span className="platform-gate-address" title={status.baseUrl}>{status.baseUrl}</span>
              <button type="button" className="platform-gate-link" onClick={() => setEditingAddress(true)}>修改</button>
            </div>
          ) : (
            <div className="platform-gate-field">
              <label htmlFor={addressId}>平台地址</label>
              <input
                id={addressId}
                name="platform-address"
                type="url"
                inputMode="url"
                autoComplete="url"
                spellCheck={false}
                placeholder="https://rag.yourcorp.com"
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                disabled={busy}
              />
              <p className="platform-gate-hint">向 IT 索取，例如 https://rag.yourcorp.com</p>
            </div>
          )}

          <div className="platform-gate-field">
            <label htmlFor={emailId}>账号</label>
            <input
              id={emailId}
              name="username"
              type="text"
              autoComplete="username"
              placeholder="工号或邮箱"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              disabled={busy}
            />
          </div>

          <div className="platform-gate-field">
            <label htmlFor={passwordId}>密码</label>
            <div className="platform-gate-password">
              <input
                id={passwordId}
                ref={passwordRef}
                name="password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                placeholder="请输入密码"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                disabled={busy}
              />
              <button
                type="button"
                className="platform-gate-reveal"
                aria-pressed={showPassword}
                onClick={() => setShowPassword((value) => !value)}
              >
                {showPassword ? '隐藏' : '显示'}
              </button>
            </div>
            {returning && <p className="platform-gate-hint">密码由平台管理员发放，客户端不保存明文。</p>}
          </div>

          {returning && (
            <div className="platform-gate-remember">
              <button
                type="button"
                className="platform-gate-check"
                aria-pressed={remember}
                onClick={() => setRemember((value) => !value)}
              >
                <span className="platform-gate-check-box" aria-hidden="true">{remember ? '✓' : ''}</span>
                记住我
              </button>
              <span className="platform-gate-hint">仅记住账号与地址</span>
            </div>
          )}

          {/* 错误行高度固定预留：出现 / 消失不位移。 */}
          <div className="platform-gate-msgslot" aria-live="polite">
            {error && <p className="platform-gate-error" role="alert">{error}</p>}
          </div>

          <button type="submit" className="platform-gate-primary" disabled={busy}>
            {busy ? '登录中…' : '登录'}
          </button>
        </form>

          <div className="platform-gate-foot">
            <button type="button" className="platform-gate-local" onClick={onDismiss}>
              先不登录，只用本地 Agent
            </button>
            <span className="platform-gate-enter-hint">Enter 登录 ⏎</span>
          </div>
        </div>
      </div>
    </LoginWindowFrame>
  );
}

/** 首屏读取登录状态时的可见加载态：绝不再渲染一个没有任何内容的空白整屏。 */
export function LoginGateLoading() {
  return (
    <LoginWindowFrame>
      <div className="platform-gate" data-testid="platform-gate-loading" aria-busy="true">
        <div className="platform-gate-panel platform-gate-panel--blocked" role="status">
          <span className="platform-gate-logo" aria-hidden="true">S</span>
          <h1 className="platform-gate-title">正在准备 Sparkii</h1>
          <p className="platform-gate-lead">正在读取登录状态与本地配置…</p>
        </div>
      </div>
    </LoginWindowFrame>
  );
}
