/**
 * 正文引用的**唯一正则表**（设计 §5 第 5 行 / 附录 A）。
 *
 * 屏幕（阅读态）与导出（docx）必须用同一份写法认引用：两边各写一遍正则，就会出现
 * 「屏幕上解析了、导出没解析」或者「带空格的写法只有一边认」。这里只放纯函数与
 * 常量，不读盘、不认识资产状态（B1）。
 */

/** 正文引用占位符：`{{fig:fig-1733.png}}` / `{{tab:设备清单}}`（允许两侧空格）。 */
export const REF_PLACEHOLDER = /\{\{\s*(fig|tab)\s*:\s*([^}]+?)\s*\}\}/g;

/** 图片块：`![alt](ref)` 独占一行。 */
export const IMAGE_BLOCK_LINE = /^!\[([^\]]*)\]\(([^)]+)\)$/;

/** 正文里出现过的图片引用（用于收集要嵌入的字节）。 */
export const IMAGE_REF = /!\[[^\]]*\]\(([^)]+)\)/g;

/** 正文里已经写死的字面编号：`图 1-2` / `表 3-1`（也容全角横线与减号）。 */
export const LITERAL_LABEL = /([图表])\s*(\d+)\s*[-－—]\s*(\d+)/g;

/** 表题行：`表：设备清单` / `表: 设备清单`，独占一行，紧贴在表格块上方。 */
export const TABLE_CAPTION_LINE = /^表\s*[：:]\s*(.*)$/;

/**
 * 表下注（规范 C7）：`[^表 8-1] 数据来源：input/requirements.json 第 3 条`。
 * 只把**紧跟表格块下方**的那一行当表下注（位置定语义）；`[^…]` 是锚（不印）。
 */
export const TABLE_NOTE_LINE = /^\[\^[^\]\n]*\]\s*(.*)$/;

/**
 * 图片引用 → 引用键：取 basename、去扩展名（`figures/fig-1733.png` → `fig-1733`）。
 * 正文里的 `{{fig:...}}` 两种写法（带不带扩展名）都能对上。
 */
export function figureKey(ref: string): string {
  const base = String(ref ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  return base.replace(/\.[A-Za-z0-9]{1,5}$/, '').trim();
}

/** 一段正文里出现的全部 `{{fig:}}` / `{{tab:}}` 名字（保序、去重）。 */
export function referenceNamesOf(text: string, kind?: 'fig' | 'tab'): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const match of String(text ?? '').matchAll(REF_PLACEHOLDER)) {
    if (kind && match[1] !== kind) continue;
    const name = match[2].trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}
