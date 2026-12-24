import { buildImportedFallbackView } from '../imported-fallback.js';

/** §8.3：雷达详情 404/403 时按本地 source.snapshot 中性降级展示，并可打开本机标书项目。 */
export function ImportedProjectFallback({
  projectName,
  snapshot,
  importedAt,
  error,
  onOpen,
}: {
  projectName?: string;
  snapshot?: unknown;
  importedAt?: number;
  error?: string | null;
  onOpen(): void;
}) {
  const view = buildImportedFallbackView({ projectName, snapshot, importedAt });
  return (
    <div className="detail-view" data-testid="imported-project-fallback">
      <article className="report-pane">
        <div className="report-wrap">
          <header className="detail-header">
            <div className="detail-title-row"><h1 data-testid="imported-fallback-title">{view.title}</h1></div>
            <p className="detail-meta" data-testid="imported-fallback-line">{view.line}</p>
          </header>
          <section className="next-card" data-testid="imported-fallback-actions">
            <div className="next-body">
              <button type="button" className="btn primary" data-testid="imported-fallback-open" onClick={onOpen}>
                打开标书项目（本机）
              </button>
              {error ? <p className="muted" data-testid="imported-fallback-reason">{error}</p> : null}
            </div>
          </section>
        </div>
      </article>
    </div>
  );
}
