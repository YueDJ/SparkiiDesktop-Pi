import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ChatComposer, type ChatComposerProps } from '@sparkii/ui';

afterEach(cleanup);

function composerProps(over: Partial<ChatComposerProps> = {}): ChatComposerProps {
  return {
    busy: false,
    workspacePath: 'C:/ws',
    onChooseWorkspace: vi.fn(),
    onOpenWorkspace: vi.fn(),
    modelProps: {
      model: null,
      defaultModel: null,
      models: [],
      thinkingLevel: null,
      thinkingLevels: [],
      onModelChange: vi.fn(),
      onThinkingLevelChange: vi.fn(),
    },
    onSend: vi.fn(),
    onStop: vi.fn(),
    ...over,
  };
}

describe('ChatComposer toolbar', () => {
  it('uses the shared icon-button layout for upload', () => {
    render(<ChatComposer {...composerProps()} />);
    const upload = screen.getByRole('button', { name: '上传文件' });
    expect(upload.classList.contains('ui-btn')).toBe(true);
    expect(upload.classList.contains('ui-icon-btn')).toBe(true);
  });

  // 工具栏左侧的顺序是一份契约（`packages/ui` 的 ChatComposer 渲染顺序）：
  // 先上下文占用圆环，再上传，再工作区，最后是插件插槽（toolbarExtra）。
  // 断言整串序列而不是“第一个是谁”：以后再加控件时，新位置会在这里显式落一笔，
  // 而不是让旧断言在某个下标上默默变红。
  const leftSlotOrder = (left: Element | null): string[] => {
    const selfOrChild = (node: Element, selector: string) =>
      node.matches(selector) || Boolean(node.querySelector(selector));
    return [...(left?.children ?? [])].map((child) => {
      if (child.classList.contains('ui-composer-context')) return 'context';
      if (selfOrChild(child, '[data-testid="composer-workspace"]')) return 'workspace';
      if (selfOrChild(child, '[aria-label="上传文件"]')) return 'upload';
      if (selfOrChild(child, '[data-testid="extra"]')) return 'toolbarExtra';
      return `unknown:${child.className || child.tagName}`;
    });
  };

  it('orders the toolbar slots: context ring → upload → workspace → toolbarExtra', () => {
    render(<ChatComposer {...composerProps()} toolbarExtra={<span data-testid="extra">库</span>} />);
    const left = document.querySelector('.ui-composer-toolbar-left');
    expect(leftSlotOrder(left)).toEqual(['context', 'upload', 'workspace', 'toolbarExtra']);
  });

  it('hides workspace when hideWorkspace is set', () => {
    render(<ChatComposer {...composerProps()} hideWorkspace />);
    expect(screen.queryByTestId('composer-workspace')).toBeNull();
  });

  it('disables the workspace button until a path is present', () => {
    const onChooseWorkspace = vi.fn();
    render(<ChatComposer {...composerProps({ workspacePath: null, onChooseWorkspace })} />);
    const button = screen.getByTestId('composer-workspace') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(onChooseWorkspace).not.toHaveBeenCalled();
  });

  it('窄列（320px）里模型选择器收成缩写，但 title / aria-label 保留完整信息', () => {
    render(<ChatComposer {...composerProps({
      modelProps: {
        model: 'kimi/kimi-for-coding',
        defaultModel: 'deepseek/deepseek-v4-flash',
        models: [],
        thinkingLevel: 'high',
        thinkingLevels: [],
        onModelChange: vi.fn(),
        onThinkingLevelChange: vi.fn(),
      },
    })} />);
    const trigger = screen.getByTestId('model-effort-trigger');
    expect(trigger.getAttribute('title')).toBe('模型：kimi/kimi-for-coding · 思考强度：高');
    expect(trigger.getAttribute('aria-label')).toBe('模型：kimi/kimi-for-coding · 思考强度：高');
    // “收成缩写”是容器查询干的（看 composer 自己的宽度，不是视口）：
    // 真机 320px 对话列里工具条只有 284px，模型名 212px 会把发送按钮挤到第二行。
    const css = readFileSync(join(__dirname, '..', '..', '..', 'packages', 'ui', 'src', 'styles.css'), 'utf8');
    expect(css).toMatch(/\.ui-composer-card \{ container-type: inline-size/);
    expect(css).toMatch(/@container composer \(max-width: 400px\)/);
    expect(css).toMatch(/\.ui-model-effort-model \{ max-width: 7ch; \}/);
    expect(css).toMatch(/\.ui-composer-ws-name \{ display: none; \}/);
    // 窄列里不允许靠“折行”收场：整组换行会让高度从 42 变 74（真机实测）。
    const narrowStart = css.indexOf('@container composer');
    const narrow = css.slice(narrowStart, css.indexOf('\n}', narrowStart));
    expect(narrow).not.toMatch(/flex-wrap:\s*wrap/);
  });
});
