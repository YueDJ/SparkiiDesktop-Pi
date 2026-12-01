import { useState, type ReactNode } from 'react';

/**
 * 极简档下那一行「调用了 N 个工具 · 展开」。
 *
 * 为什么要有：极简档按设计不画已完成的工具卡，可用户仍要能自查智能体到底读没读原文、
 * 做了什么。于是把一次答复里被折叠的工具调用收成一行：默认收起不打扰，点开按当前
 * 详略规则显示这些卡片。
 *
 * 样式只用既有令牌与既有按钮档位（`ui-btn--sm --ghost`），不新造视觉；
 * 卡片之间的间距用行内 token 变量，避免为它再添一份 css。
 */
export function ToolCallSummary({ count, children }: { count: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  if (count <= 0) return null;
  return (
    <div data-testid="tool-call-summary" data-open={open ? 'true' : 'false'}>
      <button
        type="button"
        className="ui-btn ui-btn--sm ui-btn--ghost"
        data-testid="tool-call-summary-toggle"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        调用了 {count} 个工具 · {open ? '收起' : '展开'}
      </button>
      {open ? (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--spacing-sm)',
            marginTop: 'var(--spacing-xs)',
          }}
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}
