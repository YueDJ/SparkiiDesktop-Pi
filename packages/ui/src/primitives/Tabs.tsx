import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

export interface TabItem {
  id: string;
  label: string;
  panel?: ReactNode;
}

export function Tabs({
  tabs,
  active,
  onChange,
  ariaLabel,
  idPrefix,
}: {
  tabs: TabItem[];
  active: string;
  onChange(id: string): void;
  ariaLabel?: string;
  idPrefix?: string;
}) {
  const autoId = useId().replace(/:/g, '');
  const base = idPrefix ?? `ui-tabs-${autoId}`;
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const hasPanels = tabs.some((tab) => tab.panel !== undefined);

  const move = (nextIndex: number) => {
    const count = tabs.length;
    if (count === 0) return;
    const target = tabs[(nextIndex + count) % count];
    if (!target) return;
    if (target.id !== active) onChange(target.id);
    tabRefs.current.get(target.id)?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      move(index + 1);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      move(index - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      move(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      move(tabs.length - 1);
    }
  };

  return (
    <>
      <div className="ui-tabs" role="tablist" aria-label={ariaLabel}>
        {tabs.map((t, index) => {
          const selected = t.id === active;
          return (
            <button
              key={t.id}
              ref={(node) => {
                if (node) tabRefs.current.set(t.id, node);
                else tabRefs.current.delete(t.id);
              }}
              id={`${base}-tab-${t.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={hasPanels ? `${base}-panel-${t.id}` : undefined}
              tabIndex={selected ? 0 : -1}
              className={`ui-tab ${selected ? 'on' : ''}`}
              onClick={() => onChange(t.id)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              {t.label}
            </button>
          );
        })}
      </div>
      {hasPanels && tabs.map((tab) => {
        const selected = tab.id === active;
        return (
          <div
            key={tab.id}
            className="ui-tab-panel"
            role="tabpanel"
            id={`${base}-panel-${tab.id}`}
            aria-labelledby={`${base}-tab-${tab.id}`}
            hidden={!selected}
            tabIndex={selected ? 0 : -1}
          >
            {tab.panel}
          </div>
        );
      })}
    </>
  );
}
