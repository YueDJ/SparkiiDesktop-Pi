#!/usr/bin/env bash
# 变异探针：把实现逐组改回旧行为，确认对应断言会红。改完从备份恢复。
# 用法：bash _mutation-probe.sh [label...]  不带参数就跑全部。
set -u
ROOT="C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/doc-shape-adapt"
cd "$ROOT" || exit 1
VITEST="./node_modules/.bin/vitest run"
BACKUP="scripts/_mut_backup"

# patch <file> <old> <new>  —— 换行无关（CRLF/LF 都能命中）
patch() {
  local file="$1" old="$2" new="$3"
  node -e '
const fs = require("fs");
const [file, oldText, newText] = process.argv.slice(1);
let raw = fs.readFileSync(file, "utf8");
const crlf = raw.includes("\r\n");
let s = raw.replace(/\r\n/g, "\n");
const at = s.indexOf(oldText);
if (at < 0) { console.error("PATTERN NOT FOUND in " + file); process.exit(3); }
s = s.slice(0, at) + newText + s.slice(at + oldText.length);
fs.writeFileSync(file, crlf ? s.replace(/\n/g, "\r\n") : s);
' "$file" "$old" "$new"
}

save() { mkdir -p "$BACKUP"; cp "$1" "$BACKUP/$(basename "$1").orig"; }
restore() { cp "$BACKUP/$(basename "$1").orig" "$1"; }

run() { # run <label> <expected-min-failures> <tests...>
  local label="$1" want="$2"; shift 2
  local out; out=$($VITEST "$@" 2>&1 | grep -E "Tests  " | tail -1)
  echo "### $label => $out （期望至少 $want 条变红）"
}

MODEL=apps/desktop/agents/tender-radar/surface/model.ts
DETAIL=apps/desktop/agents/tender-radar/surface/components/radar-detail.tsx
INDEX=apps/desktop/agents/tender-radar/surface/index.tsx

echo "== M1 形状探测失效：新形状也按 chunk 页号渲染 =="
save $MODEL
patch $MODEL "export function hasStructuredPages(pages: readonly DocumentPage[]): boolean {
  return pages.some((page) => page.source !== undefined);" "export function hasStructuredPages(pages: readonly DocumentPage[]): boolean {
  return false;" || { restore $MODEL; }
run "M1 形状探测" 2 apps/desktop/test/tender-radar-doc-shapes.test.tsx
restore $MODEL

echo "== M2 status 三值退回一句话 =="
save $DETAIL
patch $DETAIL "  const status = document.status;" "  const status = undefined as TenderDocument['status'];" || { restore $DETAIL; }
run "M2 status 文案" 2 apps/desktop/test/tender-radar-doc-shapes.test.tsx
restore $DETAIL

echo "== M3 页级缺口退回 pageCount 减法兜底 =="
save $MODEL
patch $MODEL "export function pagesWithoutTextOf(chunks: readonly DocumentPage[]): number[] {
  const found = new Set<number>();" "export function pagesWithoutTextOf(chunks: readonly DocumentPage[]): number[] {
  const total = chunks.find((chunk) => typeof chunk.pageCount === 'number')?.pageCount;
  if (typeof total === 'number') {
    const seen = new Set(chunks.map((chunk) => chunk.page));
    const gaps: number[] = [];
    for (let page = 1; page <= total; page += 1) if (!seen.has(page)) gaps.push(page);
    if (gaps.length) return gaps;
  }
  const found = new Set<number>();" || { restore $MODEL; }
run "M3 页级缺口" 2 apps/desktop/test/tender-radar-doc-shapes.test.tsx apps/desktop/test/tender-radar-page-gaps.test.tsx
restore $MODEL

echo "== M4 同类中标退回「只有一页」：无 total、无最近一家 =="
save $DETAIL
patch $DETAIL '{casesTotal !== undefined || cases.length ? <div className="case-summary" data-testid="cases-summary">' '{false ? <div className="case-summary" data-testid="cases-summary">' || { restore $DETAIL; }
run "M4 条数与最近一家" 4 apps/desktop/test/tender-radar-case-state.test.tsx
restore $DETAIL

echo "== M5 items=[] 一律说成「没有同类中标」 =="
save $DETAIL
patch $DETAIL '              : casesTotal !== undefined && casesTotal > 0
                ? <div className="empty-state" data-testid="cases-empty-page">' '              : false
                ? <div className="empty-state" data-testid="cases-empty-page">' || { restore $DETAIL; }
run "M5 空页" 1 apps/desktop/test/tender-radar-case-state.test.tsx
restore $DETAIL

echo "== M6 limit=0 退回「未知」 =="
save $MODEL
patch $MODEL "  if (limit === 0) return { state: 'unlimited', ...base };" "  if (limit === 0) return { state: 'unknown' };" || { restore $MODEL; }
run "M6 不限" 2 apps/desktop/test/tender-radar-quota-boundaries.test.tsx
restore $MODEL

echo "== M7 403 也照旧显示一行额度 =="
save $MODEL
patch $MODEL "  if (access === 'forbidden') return { state: 'forbidden' };" "  if (access === 'forbidden') return { state: 'available', used: 0, limit: 3 };" || { restore $MODEL; }
run "M7 403 不显示次数" 2 apps/desktop/test/tender-radar-quota-boundaries.test.tsx
restore $MODEL

echo "== M8 用完也不禁用按钮 =="
save $MODEL
patch $MODEL "export function dailyQuotaBlocked(quota: DailyQuota): boolean {
  return quota.state === 'exhausted';" "export function dailyQuotaBlocked(quota: DailyQuota): boolean {
  return false;" || { restore $MODEL; }
run "M8 用完禁用" 2 apps/desktop/test/tender-radar-quota-boundaries.test.tsx
restore $MODEL

echo "== M9 403 也报一条错误横幅 =="
save $INDEX
patch $INDEX "    if (usageResult.status === 'rejected' && !usageForbidden(usageResult.reason)) setSettingsError" "    if (usageResult.status === 'rejected') setSettingsError" || { restore $INDEX; }
run "M9 403 不报错" 1 apps/desktop/test/tender-radar-quota-boundaries.test.tsx
restore $INDEX

echo "== M10 正文缺失与额度跳过合并成一句（互相顶替） =="
save $MODEL
patch $MODEL "  if (warningCodesOf(analysis).has('skipped_budget')) details.push('本次未读取原文（今日正文抓取额度已用完）');" "" || { restore $MODEL; }
run "M10 两条独立事实" 1 apps/desktop/test/tender-radar-doc-shapes.test.tsx
restore $MODEL

echo "== M11 旧形状把 page=0 印成「第 0 页」（旧行为） =="
save $MODEL
patch $MODEL "    title: number > 0 ? \`第 \${number} 页\` : '公告正文'," "    title: \`第 \${number} 页\`," || { restore $MODEL; }
run "M11 第 0 页" 2 apps/desktop/test/tender-radar-doc-shapes.test.tsx apps/desktop/test/tender-radar-document.test.tsx
restore $MODEL

echo "== 恢复检查（应为空） =="
git status --short | grep -E "_mut_backup" || true
rm -rf "$BACKUP" 2>/dev/null || true
echo done
