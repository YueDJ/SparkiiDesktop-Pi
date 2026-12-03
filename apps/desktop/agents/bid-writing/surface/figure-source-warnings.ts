/**
 * 导出体检里的**数据图来源**检查（P2a）。
 *
 * 为什么在界面侧合并、而不是塞进 `compileDocx()`：
 *  - `docx-compile-service.ts` 的输入只有 markdown + 图片字节，它看不到
 *    `output/figures/*.json` 里的 spec（那是工作区文件，读文件是界面的活）；
 *  - 那个文件此刻有另一条分支在改（P1c），碰它只会制造冲突。
 *
 * 所以取数在这里做：读 `output/figures/*.json` → `normalizeSpec()` → `figureWarnings()`，
 * 结果并与 `compileDocx` 回传的 `warnings` 一起展示——用户看到的仍是**一处**导出体检。
 */
import type { SparkiiApi } from '../../../src/types/sparkii-api.js';
import { normalizeSpec } from './figure-converter.js';
import { figureWarnings } from './figure-html.js';
import { FIGURES_DIR, figureNamesOf } from './figure-batch.js';

export interface FigureWarningApi {
  workspaceList?: SparkiiApi['workspaceList'];
  workspaceRead: SparkiiApi['workspaceRead'];
}

/**
 * 项目里所有图的数据来源体检结果（去重、稳定顺序）。
 *
 * 读不到目录/某个 `.json` 坏掉一律**静默**：那是「批量重渲」的 `NO_SOURCE` /
 * `BAD_SOURCE` 的活，导出体检不该为同一件事报两遍。
 */
export async function figureSourceWarnings(api: FigureWarningApi, sessionId: string): Promise<string[]> {
  const listing = await api.workspaceList?.({ sessionId, path: FIGURES_DIR });
  if (!listing || !listing.ok) return [];
  const warnings: string[] = [];
  for (const name of figureNamesOf(listing.entries ?? [])) {
    const read = await api.workspaceRead({ sessionId, path: `${FIGURES_DIR}/${name}.json` });
    if (!read.ok || typeof read.content !== 'string' || !read.content.trim()) continue;
    try {
      const spec = normalizeSpec(JSON.parse(read.content));
      if (spec) warnings.push(...figureWarnings(spec));
    } catch {
      // 坏源不是导出要报的事（批量重渲会点名），这里不重复。
    }
  }
  return [...new Set(warnings)];
}
