import { useEffect, useState } from 'react';
import { Button, SelectMenu } from '@sparkii/ui';
import type { SparkiiApi } from '../types/sparkii-api.js';
import type { KnowledgeSelection } from '../../electron/preload/api-types.js';

const ALL = '__all__';

export interface RagDatasetOption {
  id: string;
  name: string;
}

/**
 * 选库列表的一次加载结果：loading / ok（含空库） / error 三态分开。
 * 失败不能被降级成「空列表」——用户需要知道是平台不可用还是确实没有库。
 */
export type RagDatasetLoadState =
  | { status: 'loading' }
  | { status: 'ok'; datasets: RagDatasetOption[] }
  | { status: 'error'; error: string };

/** 读一次知识库列表；surface 与 picker 共用这一次结果，避免各自加载、各自吞错。 */
export async function loadRagDatasets(api: SparkiiApi): Promise<Exclude<RagDatasetLoadState, { status: 'loading' }>> {
  try {
    if (typeof api.listRagDatasets !== 'function') {
      return { status: 'error', error: '当前版本不支持读取知识库列表' };
    }
    const result = await api.listRagDatasets();
    if (result && result.ok) {
      return { status: 'ok', datasets: result.datasets ?? [] };
    }
    const detail = result && typeof result.error === 'string' ? result.error.trim() : '';
    return { status: 'error', error: detail || '知识库服务未连接' };
  } catch (reason) {
    const detail = reason instanceof Error && reason.message
      ? reason.message
      : (reason ? String(reason) : '');
    return { status: 'error', error: detail || '知识库服务未连接' };
  }
}

export function KnowledgeDatasetPicker(props: {
  api: SparkiiApi;
  value: KnowledgeSelection;
  onChange(next: KnowledgeSelection): void;
  /** 由 surface 传入共享加载态；未传时组件自行读取（独立使用/测试兜底）。 */
  state?: RagDatasetLoadState;
  onRetry?: () => void;
}) {
  const { api, value, onChange, state, onRetry } = props;
  const [fallback, setFallback] = useState<RagDatasetLoadState>({ status: 'loading' });
  const [fallbackReload, setFallbackReload] = useState(0);

  useEffect(() => {
    if (state) return;
    let cancelled = false;
    setFallback({ status: 'loading' });
    void loadRagDatasets(api).then((next) => {
      if (!cancelled) setFallback(next);
    });
    return () => { cancelled = true; };
  }, [api, state, fallbackReload]);

  const resolved = state ?? fallback;
  const retry = () => {
    if (onRetry) onRetry();
    else setFallbackReload((value) => value + 1);
  };

  if (resolved.status === 'loading') {
    return (
      <span data-testid="knowledge-dataset-loading" role="status" style={{ fontSize: 12 }}>
        正在读取知识库…
      </span>
    );
  }

  if (resolved.status === 'error') {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
        <span role="alert" data-testid="knowledge-dataset-error">
          知识库列表读取失败：{resolved.error}
        </span>
        <Button
          variant="secondary"
          size="sm"
          data-testid="knowledge-dataset-retry"
          onClick={retry}
        >
          重试
        </Button>
      </span>
    );
  }

  const { datasets } = resolved;
  const selected = value.mode === 'all' ? ALL : (value.datasetIds[0] ?? '');
  const options = [
    { value: ALL, label: '全部可见库' },
    ...datasets.map((d) => ({ value: d.id, label: d.name })),
  ];

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <SelectMenu
        data-testid="knowledge-dataset-select"
        aria-label="知识库"
        value={selected}
        placeholder="选择知识库"
        options={options}
        placement="top"
        onChange={(next) => {
          onChange(next === ALL ? { mode: 'all' } : { mode: 'ids', datasetIds: [next] });
        }}
      />
      {datasets.length === 0 && (
        <span data-testid="knowledge-dataset-empty" style={{ fontSize: 12 }}>
          暂无可用知识库，请先在设置 → 知识与数据中连接或创建
        </span>
      )}
    </span>
  );
}
