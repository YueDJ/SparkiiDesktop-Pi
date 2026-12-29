/**
 * 发送反馈：把"发不出去"翻译成用户能动手的一句话。
 *
 * 为什么需要它：Pi 的 `prompt` 命令是"先回成功再说"的（pi-sdk-runtime 里
 * `void session.prompt(...).catch(...)`），模型/凭据校验失败不会让 IPC 拒绝，
 * 而是在事后以 `prompt_error` 事件回来（`prompt_error` 带 promptId）。聊天区如果
 * 不认识这个事件，用户就只看到自己的话消失、界面毫无反应。
 *
 * 这里只做两件事：判断"现在有没有可用模型"，以及把失败原因翻译成
 * 「为什么没发生 + 下一步做什么」。已知原因一律用中文说清去处；未知原因只保留
 * 一句原因，并去掉 UUID 与 "unhandled" 这类会让人以为软件坏了的内部词。
 */

export type SendNoticePane = 'llm' | 'knowledge';

export interface SendNoticeOptions {
  /** 平台托管态隐藏了「设置 → 知识与数据」：知识库问题应指向平台管理员/平台侧。 */
  platformManaged?: boolean;
}

export interface SendNotice {
  /** 一句话：为什么没发出 + 下一步做什么。 */
  reason: string;
  /** 主进程回传的问题编号（可复制定位）。 */
  problemCode?: string;
  /** 一键打开设置时落在哪个 pane；没有去处时不带动作。 */
  pane?: SendNoticePane;
  actionLabel?: string;
}

export const MODEL_NOTICE: SendNotice = {
  reason: '还没有配置可用的模型，这条消息没有发出。去「设置 → 大模型连接」填 API Key 并选好默认模型。',
  pane: 'llm',
  actionLabel: '打开设置',
};

/** 用户去设置补好模型又回到对话时，别让旧提示继续说"没配置"。 */
export const RETRY_NOTICE: SendNotice = {
  reason: '模型已经配置好了，在输入框重新发送即可。',
};

function knowledgeNotice(backend: 'SparkiiRAG' | 'SparkiiOnto', platformManaged = false): SendNotice {
  return {
    reason: platformManaged
      ? `知识库还没配置好（缺 ${backend} 地址与凭据），这条消息没有发出。请联系平台管理员在平台侧完成配置后再发送。`
      : `知识库还没配置好（缺 ${backend} 地址与凭据），这条消息没有发出。去「设置 → 知识与数据」填写后再发送。`,
    pane: 'knowledge',
    actionLabel: '打开设置',
  };
}

function noDatasetNotice(platformManaged = false): SendNotice {
  return {
    reason: platformManaged
      ? '知识库还没有可用的库，这条消息没有发出。请联系平台管理员在平台侧建库或选好库后再发送。'
      : '知识库还没有可用的库，这条消息没有发出。去「设置 → 知识与数据」建库或选好库后再发送。',
    pane: 'knowledge',
    actionLabel: '打开设置',
  };
}

/** 有会话模型或默认模型才算"能发"。两者都空就是设置里还没配。 */
export function hasConfiguredModel(model: string | null | undefined, defaultModel: string | null | undefined): boolean {
  return Boolean(model || defaultModel);
}

/** 去掉会让人以为软件坏了的噪声：UUID、错误码、`unhandled` 这类内部词。 */
export function humanize(raw: string): string {
  return String(raw ?? '')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '')
    .replace(/\bunhandled\b/gi, '没有完成')
    .replace(/\s+/g, ' ')
    .trim();
}

function knowledgeBackendOf(text: string): 'SparkiiOnto' | 'SparkiiRAG' {
  return /sparkiionto|onto/i.test(text) ? 'SparkiiOnto' : 'SparkiiRAG';
}

/**
 * 运行时 `prompt_error` / 抛出的异常 → 一条可操作的提示。
 * 已知的两类（没模型、没 API Key）给出确定的去处，其余保留原因本身。
 */
export function noticeForPromptError(raw: string, options: SendNoticeOptions = {}): SendNotice {
  const message = String(raw ?? '');
  const platformManaged = options.platformManaged === true;
  if (/no model selected|no models available|没(有)?选择模型|未配置模型/i.test(message)) return MODEL_NOTICE;
  if (/no api key|api key found|invalid api key|authentication failed/i.test(message)) {
    return {
      reason: '还没有填好这家模型服务的 API Key，这条消息没有发出。去「设置 → 大模型连接」填好后再发送。',
      pane: 'llm',
      actionLabel: '打开设置',
    };
  }
  if (platformManaged && /知识库|知识与数据|sparkiirag|sparkiionto/i.test(message)) {
    return knowledgeNotice(knowledgeBackendOf(message), true);
  }
  const detail = humanize(message.split('\n')[0] ?? '').slice(0, 120);
  const safeDetail = platformManaged ? detail.replace(/设置\s*→\s*知识与数据/g, '账号与平台') : detail;
  return {
    reason: safeDetail ? `这条消息没有发出：${safeDetail}` : '这条消息没有发出，请稍后重试。',
    pane: 'llm',
    actionLabel: '打开设置',
  };
}

/** `promptSession` 解析成 `ok: false` 时（知识库预检、隐私门等）→ 一条可操作的提示。 */
export function noticeForPromptResult(result: unknown, options: SendNoticeOptions = {}): SendNotice | null {
  if (!result || typeof result !== 'object') return null;
  const rec = result as { ok?: unknown; code?: unknown; error?: unknown; reason?: unknown; message?: unknown };
  if (rec.ok !== false) return null;
  const code = typeof rec.code === 'string' ? rec.code : '';
  const text = [rec.error, rec.reason, rec.message]
    .map((part) => (typeof part === 'string' ? part : ''))
    .filter(Boolean)
    .join(' ');
  if (code === 'CONNECTOR_DENIED' || code === 'CONNECTOR_IO' || /知识库|知识与数据|sparkiirag|sparkiionto/i.test(text)) {
    const platformManaged = options.platformManaged === true;
    const backend = knowledgeBackendOf(text);
    if (/建(库|域)/.test(text)) return noDatasetNotice(platformManaged);
    const notice = knowledgeNotice(backend, platformManaged);
    if (code === 'CONNECTOR_IO') {
      const detail = humanize(text).slice(0, 120);
      return {
        ...notice,
        reason: detail
          ? (platformManaged
            ? `知识库连不上（${detail}），这条消息没有发出。请联系平台管理员检查平台侧地址与凭据后重试。`
            : `知识库连不上（${detail}），这条消息没有发出。去「设置 → 知识与数据」检查地址与凭据后重试。`)
          : notice.reason,
      };
    }
    return notice;
  }
  const rawDetail = humanize(text).slice(0, 120);
  const detail = options.platformManaged === true
    ? rawDetail.replace(/设置\s*→\s*知识与数据/g, '账号与平台')
    : rawDetail;
  return detail
    ? { reason: `这条消息没有发出：${detail}`, pane: 'llm', actionLabel: '打开设置' }
    : { reason: '这条消息没有发出，请稍后重试。', pane: 'llm', actionLabel: '打开设置' };
}
