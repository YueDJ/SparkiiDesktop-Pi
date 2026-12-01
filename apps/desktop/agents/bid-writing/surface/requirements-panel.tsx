/**
 * 投标要求矩阵（只读）—— 每条要求一行：编号 / 要求摘要 / 类型 / 分值 / 命中章节 / 状态。
 *
 * 审计 §5-2 的界面部分：要求清单变成文件之后，必须让人**看见**漏项。
 * 这里只负责看与跳转：不提供编辑能力（数据由智能体写 `input/requirements.json`），
 * 点章节标题把正文滚到对应章（`onJumpChapter` 由 surface 接 `focusChapter`）。
 */
import { useMemo, useState } from 'react';
import {
  countRequirements,
  filterRequirements,
  formatMandatory,
  formatPoints,
  KIND_LABEL,
  STATUS_LABEL,
  type RequirementItem,
  type RequirementsRead,
} from './requirements-store.js';

export interface RequirementChapterRef {
  id: string;
  title: string;
}

export interface RequirementsPanelProps {
  read: RequirementsRead;
  chapters: RequirementChapterRef[];
  /** 点「命中章节」→ 正文跳到该章。 */
  onJumpChapter?: (chapterId: string) => void;
  /** 重新读取文件（智能体刚写完清单时用）。 */
  onRefresh?: () => void;
}

/** 摘要截断：整条要求放进 title，「可核对」靠原文而不是被截断的表格格。 */
function summarize(text: string, max = 46): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export default function RequirementsPanel({
  read, chapters, onJumpChapter, onRefresh,
}: RequirementsPanelProps) {
  const [onlyUncovered, setOnlyUncovered] = useState(false);

  const items = read.state === 'ok' ? read.data.items : [];
  const counts = useMemo(() => countRequirements(items), [items]);
  const rows = useMemo(() => filterRequirements(items, onlyUncovered), [items, onlyUncovered]);
  const chapterTitle = useMemo(() => {
    const map = new Map(chapters.map((c) => [c.id, c.title]));
    return (id: string): string | undefined => (id ? map.get(id) : undefined);
  }, [chapters]);

  return (
    <section className="bw-req-panel" aria-label="投标要求清单">
      <div className="bw-req-head">
        <b>投标要求清单</b>
        {read.state === 'ok' && (
          <span className="bw-req-sum">
            共 {counts.total} 条 · 已覆盖 {counts.covered} · 部分 {counts.partial} · 未覆盖 {counts.uncovered}
            {counts.points > 0 ? ` · 已知分值合计 ${counts.points} 分` : ''}
          </span>
        )}
        <span className="bw-req-head-actions">
          {read.state === 'ok' && (
            <label className="bw-req-filter">
              <input
                type="checkbox"
                checked={onlyUncovered}
                onChange={(e) => setOnlyUncovered(e.target.checked)}
              />
              只看未覆盖
            </label>
          )}
          {onRefresh && (
            <button type="button" className="bw-btn bw-btn-small" onClick={onRefresh}>重新读取</button>
          )}
        </span>
      </div>

      {read.state === 'missing' && (
        <div className="bw-req-empty">
          还没生成要求清单，在对话里说“提取招标要求”试试。
          <span className="bw-hint">清单会存成 input/requirements.json，生成后这里按条显示覆盖状态。</span>
        </div>
      )}

      {read.state === 'corrupt' && (
        <div className="bw-req-empty bw-req-corrupt">
          input/requirements.json 无法解析（{read.error}）。原文件已保留，可在工作区里修正，或让智能体重写这份清单。
        </div>
      )}

      {read.state === 'ok' && rows.length === 0 && (
        <div className="bw-req-empty">
          {items.length === 0 ? '清单里还没有条目，可以让智能体重新提取一遍。' : '没有未覆盖的要求。'}
        </div>
      )}

      {read.state === 'ok' && rows.length > 0 && (
        <div className="bw-req-table-wrap">
          <table className="bw-req-table">
            <thead>
              <tr>
                <th scope="col">编号</th>
                <th scope="col">要求摘要</th>
                <th scope="col">类型</th>
                <th scope="col">分值</th>
                <th scope="col">强制性</th>
                <th scope="col">命中章节</th>
                <th scope="col">状态</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => (
                <RequirementRow
                  key={item.id}
                  item={item}
                  chapterTitle={chapterTitle(item.chapterId)}
                  onJumpChapter={onJumpChapter}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function RequirementRow({ item, chapterTitle, onJumpChapter }: {
  item: RequirementItem;
  chapterTitle?: string;
  onJumpChapter?: (chapterId: string) => void;
}) {
  return (
    <tr className={`bw-req-row is-${item.status}`}>
      <td className="bw-req-id">{item.id}</td>
      <td className="bw-req-text" title={item.text}>
        <span>{summarize(item.text)}</span>
        {item.evidence && <span className="bw-req-evidence" title={item.evidence}>证据 · {summarize(item.evidence, 30)}</span>}
      </td>
      <td className="bw-req-kind">{KIND_LABEL[item.kind]}</td>
      <td className={`bw-req-points${item.points === undefined ? ' is-unknown' : ''}`}>
        {formatPoints(item.points)}
      </td>
      <td className={`bw-req-mandatory${item.mandatory === undefined ? ' is-unknown' : ''}`}>
        {formatMandatory(item.mandatory)}
      </td>
      <td className="bw-req-chapter">
        {chapterTitle && item.chapterId
          ? (
            <button
              type="button"
              className="bw-req-jump"
              title={`跳到章节 ${item.chapterId} ${chapterTitle}`}
              onClick={() => onJumpChapter?.(item.chapterId)}
            >{chapterTitle}</button>
          )
          // 大纲被删过章节后，清单里会留下指向不存在章节的 id：显示“章节已删除”，
          // 而不是给一个点了没反应的按钮或抛出异常。要求本身不丢，等人工重新挂章。
          : item.chapterId
            ? (
              <span
                className="bw-hint bw-req-deleted"
                data-testid="requirement-dangling-chapter"
                title={`要求指向的章节 ${item.chapterId} 已不在当前大纲里（原大纲条目被删除或改了 id）`}
              >章节已删除（{item.chapterId}）</span>
            )
            : <span className="bw-hint">未挂章节</span>}
      </td>
      <td className="bw-req-status">
        <span className={`bw-req-badge ${item.status}`}>{STATUS_LABEL[item.status]}</span>
      </td>
    </tr>
  );
}
