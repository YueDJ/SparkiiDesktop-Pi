import { useRef, useState } from 'react';
import { Menu, MenuItem } from '../primitives/Menu.js';
import { ChevronDownIcon } from '../icons/index.js';

export interface ModelEffortProps {
  model: string | null;
  defaultModel: string | null;
  models: string[];
  thinkingLevel: string | null;
  thinkingLevels: string[];
  onModelChange(model: string | null): void;
  onThinkingLevelChange(level: string | null): void;
  /** Chat composer sits at the bottom, so the default opens upward. Header toolbars should pass `bottom`. */
  placement?: 'top' | 'bottom';
}

const LEVEL_LABELS: Record<string, string> = {
  off: '关闭',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
};

function levelLabel(level: string): string {
  return LEVEL_LABELS[level] ?? level;
}

type Submenu = 'root' | 'model' | 'thinking';

export function ModelEffortControl(props: ModelEffortProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [sub, setSub] = useState<Submenu>('root');
  const currentModel = props.model ?? props.defaultModel ?? '默认';
  const currentLevel = props.thinkingLevel ? levelLabel(props.thinkingLevel) : '默认';
  // 窄列（标书右栏 320px）里模型名会收成缩写，所以完整信息必须留在 title /
  // aria-label 上：鼠标悬停和读屏都还能拿到它。
  const summary = `模型：${currentModel} · 思考强度：${currentLevel}`;
  const close = () => { setOpen(false); setSub('root'); };

  return (
    <div ref={wrapperRef} className="ui-model-effort">
      <button
        type="button"
        className="ui-model-effort-trigger"
        data-testid="model-effort-trigger"
        title={summary}
        aria-label={summary}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="ui-model-effort-model">{currentModel}</span>
        <span className="ui-model-effort-level">{currentLevel}</span>
        <ChevronDownIcon className="ui-model-effort-caret" />
      </button>
      {open && (
        <Menu open onClose={close} containerRef={wrapperRef} placement={props.placement ?? 'top'}>
          {sub === 'root' ? (
            <>
              <MenuItem label="模型" hint={currentModel} onSelect={() => setSub('model')} />
              <MenuItem label="思考强度" hint={currentLevel} onSelect={() => setSub('thinking')} />
            </>
          ) : sub === 'model' ? (
            <>
              <MenuItem label="返回" trailing="‹" onSelect={() => setSub('root')} />
              <MenuItem
                label="默认（跟随配置）"
                hint={props.defaultModel ?? undefined}
                trailing={props.model === null ? '✓' : ''}
                onSelect={() => { close(); props.onModelChange(null); }}
              />
              {props.models.map((m) => (
                <MenuItem key={m} label={m} trailing={props.model === m ? '✓' : ''} onSelect={() => { close(); props.onModelChange(m); }} />
              ))}
            </>
          ) : (
            <>
              <MenuItem label="返回" trailing="‹" onSelect={() => setSub('root')} />
              <MenuItem
                label="默认（跟随配置）"
                trailing={props.thinkingLevel === null ? '✓' : ''}
                onSelect={() => { close(); props.onThinkingLevelChange(null); }}
              />
              {props.thinkingLevels.map((l) => (
                <MenuItem key={l} label={levelLabel(l)} trailing={props.thinkingLevel === l ? '✓' : ''} onSelect={() => { close(); props.onThinkingLevelChange(l); }} />
              ))}
            </>
          )}
        </Menu>
      )}
    </div>
  );
}
