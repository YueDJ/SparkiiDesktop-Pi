#!/usr/bin/env bash
# 一条命令重生成全部代表性页图（不写回仓库；默认输出 tmp-real/evidence-rebuild）。
# 依赖：本工作区 tmp-real 的项目副本 + WPS 12 kwpsconvert + 审计 47 页基线目录。
set -euo pipefail
ROOT=${SPARKII_ROOT:-$(pwd)}
DOCX=${SPARKII_DOCX:-$ROOT/tmp-real/workspaces/silver-pebble-3mf/output/final/投标文件.docx}
WPS=${SPARKII_DOCX_CONVERT:-D:/software/wps/WPS Office/12.1.0.29690/office6/kwpsconvert.exe}
BEFORE=${SPARKII_BEFORE_PAGES:-C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/bid-visual-audit/docs/superpowers/reports/2026-12-14-bid-visual-audit/pages}
WORK=${SPARKII_EVIDENCE_OUT:-$ROOT/tmp-real/evidence-rebuild}
mkdir -p "$WORK/pdf" "$WORK/pages" "$WORK/page-pairs" "$WORK/figure-shots"
ROOT_WIN=$(cygpath -m "$ROOT" 2>/dev/null || printf '%s' "$ROOT")
DOCX_WIN=$(cygpath -m "$DOCX" 2>/dev/null || printf '%s' "$DOCX")
REL=${WORK#"$ROOT/"}
"$WPS" word2pdf "$DOCX_WIN" --output "$ROOT_WIN/$REL/pdf/投标文件.pdf"
"$WPS" word2photo "$DOCX_WIN" --output "$ROOT_WIN/$REL/pages/" --dpi 150
PAGE_PAIRS_BEFORE="$BEFORE" PAGE_PAIRS_AFTER="$WORK/pages/投标文件" PAGE_PAIRS_OUT="$WORK/page-pairs" \
  node "$ROOT/apps/desktop/scripts/bid-p1p2/page-pairs.mjs"
(cd "$ROOT/apps/desktop" && FIGURE_QUALITY_SHOTS="$WORK/figure-shots" pnpm exec vitest run test/figure-quality-geometry.test.ts --reporter=dot)
GRAY_BEFORE="$ROOT/docs/superpowers/reports/p1b-figure-quality/after" GRAY_AFTER="$WORK/figure-shots" GRAY_OUT="$WORK" \
  node "$ROOT/apps/desktop/scripts/bid-p1p2/gray-proof.mjs"
echo "page pairs: $WORK/page-pairs ; grayscale: $WORK/grayscale-proof.png"
