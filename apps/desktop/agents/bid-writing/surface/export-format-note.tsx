/**
 * 导出提示里的「本次导出格式」一行 + 逐条对照。
 *
 * 数据来自主进程（`sparkii:compileDocx` 回来的 `format`）：界面**不重算**格式，
 * 否则迟早出现「界面说宋体、文件里是仿宋」。列表页与工作台共用这一份渲染，
 * 两处文案不会漂移。
 */
import type { CompileFormatSummary } from '../../../shared/docx-format-summary.js';

export default function ExportFormatNote({ format }: { format?: CompileFormatSummary }) {
  if (!format) return null;
  const unresolved = new Set(format.unresolved);
  const hasDetails = format.bindings.length > 0 || format.unresolved.length > 0;
  return (
    <div className="bw-export-format" data-testid="export-format">
      <span>{format.line}</span>
      {hasDetails && (
        <details className="bw-export-format-details" data-testid="export-format-details">
          <summary>逐条对照</summary>
          <ul>
            {format.bindings.map((binding, index) => {
              const missed = unresolved.has(binding.text);
              const target = missed
                ? '未识别：本次没应用到文件里，需人工核对'
                : binding.settings.length > 0
                  ? binding.settings.join('；')
                  : '与默认格式一致，本次未改动';
              return (
                <li key={`${index}-${binding.text.slice(0, 12)}`}>
                  <span className="bw-export-format-req">{binding.text}</span>
                  <span className={missed ? 'bw-export-format-dst bw-export-format-dst-missed' : 'bw-export-format-dst'}>
                    {target}
                  </span>
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </div>
  );
}
