#!/usr/bin/env bash
# 生成形态稿截图（无头 Chrome）。用法：bash shots.sh
set -euo pipefail
# 可选：只重出指定屏，例如 bash shots.sh kb-connected kb-unavailable
ONLY=("$@")
cd "$(dirname "$0")"
CHROME="/c/Program Files/Google/Chrome/Application/chrome.exe"
OUT="shots"
BASE="file:///C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/kelp/docs/design/2026-12-11-platform-login/index.html"
mkdir -p "$OUT"

SHOTS=(
  "01-login-first:login-first"
  "02-login-return:login-return"
  "03-login-errors:errors"
  "04-blocked-version:blocked-version"
  "05-kb-connected:kb-connected"
)

shoot() { # $1=name $2=screen $3=theme $4=width
  "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 \
    --window-size="$4,900" --virtual-time-budget=1500 \
    --screenshot="$PWD/$OUT/$1__$4-$3.png" \
    "$BASE?shot=$2&theme=$3&width=$4" >/dev/null 2>&1
}

selected() { [ ${#ONLY[@]} -eq 0 ] && return 0
  for x in "${ONLY[@]}"; do [ "$x" = "$1" ] && return 0; done; return 1; }

# 1440：浅色 / 深色各一张
for entry in "${SHOTS[@]}"; do
  name="${entry%%:*}"; screen="${entry##*:}"
  selected "$screen" || continue
  shoot "$name" "$screen" light 1440
  shoot "$name" "$screen" dark 1440
done

# 1024 宽窗口：五屏逐一验证不崩（浅色）
for entry in "${SHOTS[@]}"; do
  name="${entry%%:*}"; screen="${entry##*:}"
  selected "$screen" || continue
  shoot "$name" "$screen" light 1024
done

# 1024 + 深色：抽两张验证暗色下也不崩
for entry in 02-login-return:login-return 05-kb-connected:kb-connected; do
  name="${entry%%:*}"; screen="${entry##*:}"
  selected "$screen" || continue
  shoot "$name" "$screen" dark 1024
done

ls -1 "$OUT" | sort
