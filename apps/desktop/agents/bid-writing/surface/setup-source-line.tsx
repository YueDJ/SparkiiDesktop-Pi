import { formatImportedAt, type ProjectFile } from './project-store.js';

/**
 * 立项卡顶部的**固定来源说明行**（设计师补充 B1 / 方案 §5.3）。
 *
 * 它是一条**静态内容**，不是提示渠道（DESIGN.md 明确写进硬规则）：恒定出现、
 * 不自动消失、不弹 toast——所以「刚导入」与「上周导入」的差别由绝对时间说清，
 * 而不是靠一个会自己变旧的徽标。
 *
 * 数据来源只有一个：
 *  - 时间 = `project.json.source.importedAt`（与 `input/来源-招标雷达.md` 里的
 *    「导入时间」是同一个值，交接单写入时取一次）；
 *  - 资料份数 = 准备阶段真实的参考资料条数；**0 份不写括号**（空附件不是失败，
 *    方案 §6-C6：不能出现「（资料 0 份）」）。
 *
 * 手动新建 / 历史项目没有 `source`，这一行整个不出现（不是显示「来源：未知」）。
 */
export function SetupSourceLine({ project, materialCount }: { project: ProjectFile; materialCount: number }) {
  if (project.source?.kind !== 'tender-radar') return null;
  const when = formatImportedAt(project.source.importedAt);
  const count = Number.isFinite(materialCount) && materialCount > 0 ? `（资料 ${materialCount} 份）` : '';
  return (
    <div className="bw-setup-source" data-testid="bw-setup-source">
      <span className="bw-setup-source-time">{when ? `来源：招标雷达 · ${when} 导入` : '来源：招标雷达'}</span>
      <span className="bw-setup-source-note">{`已从招标雷达导入：${project.name}${count}。确认信息后开始写作。`}</span>
    </div>
  );
}
