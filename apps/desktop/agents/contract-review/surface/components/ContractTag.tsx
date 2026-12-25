import type { HTMLAttributes, ReactNode } from 'react';

/** 合同审核语义标签的统一色调；颜色全部映射到 packages/theme 的语义 token。 */
export type ContractTagTone = 'neutral' | 'risk' | 'warn' | 'accent' | 'ok';

export interface ContractTagProps extends Omit<HTMLAttributes<HTMLSpanElement>, 'children'> {
  tone?: ContractTagTone;
  /** 摘要栏计数标签：传入数字时数字以等宽加粗渲染，外形与其它标签共用同一套胶囊样式。 */
  count?: number;
  children: ReactNode;
}

/**
 * 合同审核结果页 / 列表 / 详情共用的唯一标签组件。
 * 圆角、边框、padding、字号、换行、数字对齐均由 `.cr-tag` 一套样式负责，
 * 这里只负责拼语义色调与可选的计数数字，避免各页面各写一份内联分支。
 */
export function ContractTag({ tone = 'neutral', count, children, className, ...rest }: ContractTagProps) {
  const classes = ['cr-tag'];
  if (tone !== 'neutral') classes.push(`cr-tag--${tone}`);
  if (count !== undefined) classes.push('cr-tag--count');
  if (className) classes.push(className);
  return (
    <span className={classes.join(' ')} {...rest}>
      {count !== undefined ? <b className="cr-tag-num">{count}</b> : null}
      {count !== undefined ? ' ' : null}
      {children}
    </span>
  );
}

export type ReviewSeverity = 'high' | 'medium' | 'low';

export function severityTone(severity: ReviewSeverity): ContractTagTone {
  return severity === 'high' ? 'risk' : severity === 'medium' ? 'warn' : 'accent';
}

export function severityLabel(severity: ReviewSeverity): string {
  return severity === 'high' ? '必改' : severity === 'medium' ? '建议争取' : '需确认';
}

/** 结果列表与详情里的 severity 徽标；两处共用同一份色调/文案映射。 */
export function SeverityTag({ severity, ...rest }: { severity: ReviewSeverity } & Omit<ContractTagProps, 'tone' | 'children' | 'count'>) {
  return (
    <ContractTag tone={severityTone(severity)} {...rest}>
      {severityLabel(severity)}
    </ContractTag>
  );
}
