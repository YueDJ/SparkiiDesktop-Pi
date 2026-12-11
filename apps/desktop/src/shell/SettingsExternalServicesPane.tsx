import { useEffect, useState } from 'react';
import {
  Button,
  SelectMenu,
  SettingsPageHeader,
  SettingsRow,
  SettingsSaveBar,
  SettingsSection,
  TextField,
  useErrors,
} from '@sparkii/ui';
import type { SparkiiApi } from '../../electron/preload/api-types.js';

export type ExternalServicesPaneApi = {
  connectorGetConfig?: SparkiiApi['connectorGetConfig'];
  connectorSaveConfig?: SparkiiApi['connectorSaveConfig'];
  connectorDeleteCredential?: SparkiiApi['connectorDeleteCredential'];
};

const SERVICE = 'tender-radar';

type ServiceForm = { mode: 'mock' | 'live'; baseUrl: string; timeoutMs: string };
const DEFAULT_FORM: ServiceForm = { mode: 'mock', baseUrl: '', timeoutMs: '30000' };

function timeoutIssue(text: string): string | null {
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1000 || value > 120000) return '超时必须是 1000–120000 之间的整数（ms）';
  return null;
}

const SAVE_ERROR_TEXT: Record<string, string> = {
  INVALID_BASE_URL: '服务地址格式不对：应为 http(s)://主机[:端口]，不能带路径、参数或账号密码',
  INVALID_CONFIG: '配置未通过校验，请检查模式、地址与超时设置',
  INVALID_CREDENTIAL: '凭据格式不合法：不能为空，也不能包含换行符',
  MISSING_CREDENTIAL: 'Live 模式需要填写租户兑换凭据',
  NOT_CONFIGURED: '缺少租户兑换凭据，无法换取用户令牌',
  USER_ASSERTION_UNAVAILABLE: '当前没有可用的登录用户身份，无法换取用户令牌',
  USER_TOKEN_EXCHANGE_FAILED: '租户兑换失败：服务端拒绝了兑换请求，或返回的令牌无效、有效期不足',
  ROLE_DENIED: '保存被拒绝：该账号没有 admin 角色，或账号与当前登录用户不一致',
  CREDENTIAL_ORIGIN_MISMATCH: '已保存的凭据绑定在另一个服务地址，更换地址后需要重新填写凭据',
  DPAPI_UNAVAILABLE: '系统凭据加密不可用，无法安全保存凭据',
  CREDENTIAL_CORRUPT: '本地保存的凭据已损坏，请重新填写',
  CONFIG_CORRUPT: '本地连接配置文件已损坏，请重新保存',
  CONFIG_CHANGED: '保存过程中配置被其他操作改动，请重试',
  REDIRECT_DENIED: '服务地址返回了重定向，请直接填写最终地址',
  CONNECTOR_IO: '连不上服务地址：网络不通、连接超时，或 TLS 证书不受信任',
  ABORTED: '连接服务地址超时，请检查地址与网络',
  UNKNOWN_SERVICE: '未知的外部服务',
};

function saveErrorText(error: { code?: string; message?: string }): string {
  const known = error.code ? SAVE_ERROR_TEXT[error.code] : undefined;
  if (known) return known;
  return error.message && error.message !== 'external service configuration denied'
    ? error.message
    : '保存失败，请稍后重试';
}

export function SettingsExternalServicesPane({ api, onDirtyChange }: {
  api?: ExternalServicesPaneApi;
  onDirtyChange?(dirty: boolean): void;
}) {
  const { reportError } = useErrors();
  const [form, setForm] = useState<ServiceForm>(DEFAULT_FORM);
  const [token, setToken] = useState('');
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const load = async () => {
    if (!api?.connectorGetConfig) { setLoaded(true); return; }
    try {
      const config = await api.connectorGetConfig(SERVICE);
      if (config.ok) {
        setConfigured(config.configured);
        setForm({ mode: config.mode, baseUrl: config.baseUrl ?? '', timeoutMs: String(config.timeoutMs ?? 30000) });
      } else {
        setConfigured(false);
        setError(config.error.message);
      }
    } catch (e) {
      reportError(e instanceof Error ? e.message : String(e), { source: '系统设置' });
    } finally {
      setLoaded(true);
    }
  };

  useEffect(() => {
    void load();
  }, [api]);

  const patch = (next: Partial<ServiceForm>) => {
    setForm((prev) => ({ ...prev, ...next }));
    setDirty(true);
    setError('');
    setInfo('');
  };

  const save = async () => {
    if (!api?.connectorSaveConfig) { setError('IPC 未连接，无法保存'); return; }
    const issue = timeoutIssue(form.timeoutMs);
    if (issue) { setError(issue); return; }
    setSaving(true);
    setError('');
    setInfo('');
    try {
      const result = await api.connectorSaveConfig(SERVICE, {
        mode: form.mode,
        ...(form.baseUrl.trim() ? { baseUrl: form.baseUrl.trim() } : {}),
        timeoutMs: Number(form.timeoutMs),
        ...(token ? { token } : {}),
      });
      if (!result.ok) {
        const text = saveErrorText(result.error);
        setError(text);
        reportError(text, { source: '系统设置' });
        return;
      }
      setConfigured(result.configured);
      setForm({ mode: result.mode, baseUrl: result.baseUrl ?? '', timeoutMs: String(result.timeoutMs ?? Number(form.timeoutMs)) });
      setToken('');
      setDirty(false);
      setInfo('连接配置已保存');
    } catch (e) {
      setError('保存失败，请稍后重试');
      reportError(e instanceof Error ? e.message : String(e), { source: '系统设置' });
    } finally {
      setSaving(false);
    }
  };

  const clearCredential = async () => {
    if (!api?.connectorDeleteCredential) return;
    if (!window.confirm('清除「招标雷达」已保存的凭据？')) return;
    setClearing(true);
    setError('');
    setInfo('');
    try {
      const result = await api.connectorDeleteCredential(SERVICE);
      if (!result.ok) {
        setError(result.error.message);
        reportError(result.error.message, { source: '系统设置' });
        return;
      }
      setInfo('凭据已清除');
    } catch (e) {
      setError('清除失败，请稍后重试');
      reportError(e instanceof Error ? e.message : String(e), { source: '系统设置' });
    } finally {
      setClearing(false);
    }
  };

  const issue = timeoutIssue(form.timeoutMs);
  const status = !loaded ? '正在加载…'
    : configured === null ? '状态未知'
    : !configured ? '未配置'
    : form.mode === 'mock' ? 'Mock 模式（演示数据）' : 'Live 已配置';

  return (
    <>
      <SettingsPageHeader title="外部服务" />
      <SettingsSection title="招标雷达" description="连接由主进程托管，凭据保存后不会回读。">
        <SettingsRow label="连接状态">
          <span className="ui-kv" data-testid="radar-conn-status">{status}</span>
        </SettingsRow>
        <SettingsRow label="模式">
          <SelectMenu
            data-testid="radar-mode-select"
            aria-label="模式"
            value={form.mode}
            options={[
              { value: 'mock', label: 'Mock（演示数据）' },
              { value: 'live', label: 'Live（真实服务）' },
            ]}
            onChange={(next) => patch({ mode: next as ServiceForm['mode'] })}
          />
        </SettingsRow>
        <SettingsRow label="服务地址">
          <TextField
            data-testid="radar-base-url-input"
            value={form.baseUrl}
            onChange={(e) => patch({ baseUrl: e.target.value })}
            placeholder="http(s)://"
            spellCheck={false}
          />
        </SettingsRow>
        <SettingsRow label="租户兑换凭据">
          <TextField
            data-testid="radar-token-input"
            type="password"
            autoComplete="off"
            value={token}
            onChange={(e) => { setToken(e.target.value); setDirty(true); setError(''); setInfo(''); }}
            placeholder="留空保持现有凭据"
          />
        </SettingsRow>
        <SettingsRow label="超时（ms）">
          <TextField
            data-testid="radar-timeout-input"
            className="settings-number"
            type="number"
            min={1000}
            max={120000}
            value={form.timeoutMs}
            onChange={(e) => patch({ timeoutMs: e.target.value })}
          />
        </SettingsRow>
        {issue && <div className="settings-invalid settings-hint">{issue}</div>}
        <div className="settings-actions">
          <Button
            variant="danger"
            onClick={() => void clearCredential()}
            disabled={!loaded || clearing || !api?.connectorDeleteCredential}
          >
            {clearing ? '清除中…' : '清除凭据'}
          </Button>
        </div>
        {!api?.connectorGetConfig && <div className="ui-muted settings-hint">连接器接口不可用</div>}
      </SettingsSection>
      <SettingsSaveBar
        dirty={dirty}
        saving={saving}
        status={info}
        error={error}
        onSave={() => void save()}
      />
    </>
  );
}