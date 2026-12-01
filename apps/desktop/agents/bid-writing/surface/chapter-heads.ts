/**
 * Read-only chapter heads for the whole-manuscript view (全文只读).
 *
 * The manuscript stays plain markdown: "where a chapter starts" lives in
 * project.json (`id` + `title` + optional `blockId`), and several chapters can
 * share one file (5.1–5.10 all live in 05-建设方案.md). These helpers rebuild
 * the boundaries at render time only — nothing here is written back to
 * markdown, snapshotted, merged or exported into the DOCX.
 */

/** 1 for "3", 2 for "3.1", 3 for "3.1.4" — the outline depth of a chapter id. */
export function chapterLevel(chapterId: string): number {
  return Math.max(1, chapterId.split('.').filter(Boolean).length);
}

/** Chapter title without its outline numbering ("5.2 总体架构" → "总体架构"). */
function plainTitle(text: string): string {
  return text
    .trim()
    .replace(/^第\s*[0-9一二三四五六七八九十百]+\s*[章节条]\s*/, '')
    .replace(/^[0-9]+(?:\.[0-9]+)*\s*[.、．]\s*/, '')
    .replace(/^[0-9]+(?:\.[0-9]+)*\s+/, '')
    .replace(/^[一二三四五六七八九十百]+[、.．]\s*/, '')
    .replace(/\s+/g, '');
}

const HEADING = /^(#{1,6})[ \t]+(.*\S)[ \t]*(?:\r?\n|$)/;

/**
 * Drop a heading that only repeats the rendered chapter head ("## 5.2 总体架构"
 * immediately under "5.2 总体架构"), so the full view does not print the same
 * title twice. Everything else — a different heading, a body paragraph — is
 * returned byte-for-byte, and a chapter whose whole body is its title keeps the
 * heading (an empty chapter would read as "no content").
 */
export function stripRepeatedChapterHeading(content: string, title: string): string {
  const wanted = plainTitle(title);
  if (!wanted) return content;
  const leading = content.replace(/^[ \t]*\r?\n/, '');
  const match = leading.match(HEADING);
  if (!match || plainTitle(match[2]) !== wanted) return content;
  const rest = leading.slice(match[0].length).replace(/^[ \t]*\r?\n/, '');
  return rest.trim() ? rest : content;
}
