/**
 * 测试用的 docx XML 小工具：定位**正文表格**。
 *
 * 为什么需要它：封面的五个「待填字段」占位框是**单元格表格**（虚线框；段落边框会被
 * Word/WPS 合并成一个大框，见 `docx-compile-service.ts` 的 coverPlaceholder）。
 * 所以 `document.match(/<w:tbl>.../)` 拿到的是**封面占位框**，不是正文里那张表。
 * 下面两个函数按「表格里有没有这段文字」挑，测试不必关心表格在文档里的位置。
 */

/** 文档里所有 `<w:tbl>` 块（非贪婪、按出现顺序）。 */
export function tables(xml: string): string[] {
  return [...xml.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>/g)].map((match) => match[0]);
}

/** 含 `needle` 的那张表（找不到时返回空串，让断言自己报错）。 */
export function tableWith(xml: string, needle: string): string {
  return tables(xml).find((table) => table.includes(needle)) ?? '';
}

/** 含 `needle` 的那张表的起始下标（断言「题在表上/下」用）。 */
export function tableIndexWith(xml: string, needle: string): number {
  const table = tableWith(xml, needle);
  return table ? xml.indexOf(table) : -1;
}
