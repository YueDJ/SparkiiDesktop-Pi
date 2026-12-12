#!/usr/bin/env bash
# merge-preflight.sh —— 合并前预检：先证明"我看到的"是"最新的"。
#
# 为什么有它：本地 origin/<branch> 可能是旧的；一旦它落后，"能否 fast-forward"
# 这个判断本身就基于错基线——ff 成功只代表合进了"我以为的 main"。
# 这个脚本不改任何东西，只把"本地以为的"和"远端真实的"摆在一起对比。
#
# 只读、无副作用：不 fetch、不 merge、不 push、不改任何 ref；
# 连 index 都不刷新（git --no-optional-locks），所以可以安全地指向别人的检出。
#
# 三个检查，逐条打印：
#   1) 本地 origin/<branch> 与远端真实 sha（gh api .../commits/<branch>）对比
#      —— 不一致就是 STALE；
#   2) 除 apps/desktop/native/windows-sandbox/bin/*.exe 之外的脏文件
#      —— 只警告，不影响退出码（主检出常驻这几个 exe）；
#   3) gh run list --branch <branch> --limit 1 的最近一次结论
#      —— 只提供信息，不影响退出码。
#
# 退出码（最后一行固定为 PREFLIGHT: OK / STALE / UNKNOWN，与退出码一一对应）：
#   0 = 全部最新
#   2 = 至少一个仓库的本地 ref 落后远端
#   3 = 无法判定（gh 未登录 / 网络失败 / 本地缺少 origin/<branch>）
#   64 = 参数错误
#   `3` 绝不能被当成 OK：上不了网时"检查通过"是最危险的输出。
#   同时出现 2 与 3 时退出 2——已经确定有仓库落后，那是更有用的结论。
#
# 用法：
#   scripts/merge-preflight.sh                   # 检查当前目录所在的仓库
#   scripts/merge-preflight.sh --branch main     # 指定分支（默认 main）
#   scripts/merge-preflight.sh /path/to/repo     # 指定仓库路径
#   scripts/merge-preflight.sh --all             # 本仓 + SparkiiRAG（$SPARKII_RAG_DIR）
#
# 只有退出 0 才继续合并：
#   scripts/merge-preflight.sh && git merge --ff-only origin/main
#
# 依赖：git、gh（均已在本机/CI 就绪），无其他依赖；Git Bash 下可直接跑。

set -uo pipefail

readonly SANDBOX_EXE_GLOB='apps/desktop/native/windows-sandbox/bin/*.exe'
readonly SEP='--------------------------------------------'

usage() {
  cat <<'EOF'
用法: merge-preflight.sh [仓库路径] [--branch <分支>] [--all]

  仓库路径        要检查的仓库，默认当前目录
  --branch <名>   要对比的分支，默认 main
  --all           检查本仓与 SparkiiRAG（路径取自环境变量 SPARKII_RAG_DIR；
                  未配置则打印 PREFLIGHT: SKIP 并跳过）

退出码: 0 = 全部最新, 2 = 本地 ref 落后远端, 3 = 无法判定, 64 = 参数错误
EOF
}

die_usage() {
  printf '错误: %s\n\n' "$*" >&2
  usage >&2
  exit 64
}

# 从 git remote get-url origin 解析 owner/repo，不写死任何仓库名。
repo_slug() {
  local path="$1" url slug
  url=$(git -C "$path" remote get-url origin 2>/dev/null) || return 1
  [ -n "$url" ] || return 1
  slug="${url%.git}"
  slug="${slug%/}"
  # https://github.com/owner/repo 与 git@github.com:owner/repo 两种形状
  slug="${slug#*github.com:}"
  slug="${slug#*github.com/}"
  case "$slug" in
    */*) ;;
    *) return 1 ;;
  esac
  [ -n "${slug%%/*}" ] && [ -n "${slug##*/}" ] || return 1
  printf '%s\n' "$slug"
}

# 检查一个仓库。返回 0 = 最新, 2 = 落后, 3 = 无法判定。
check_repo() {
  local repo="$1" branch="$2" slug out rc local_sha remote_sha
  local dirty others exe_count path line stale=0 unknown=0

  echo "$SEP"
  if ! slug=$(repo_slug "$repo"); then
    echo "[$repo]"
    echo "  1) 无法解析 owner/repo（git -C <repo> remote get-url origin 失败）"
    echo "  结论：无法判定"
    return 3
  fi
  echo "[$repo]  ($slug, branch: $branch)"

  # 1) 本地 ref 与远端真实值
  echo "  1) 本地 ref 与远端真实值"
  local_sha=$(git -C "$repo" rev-parse "origin/$branch" 2>/dev/null); rc=$?
  if [ $rc -ne 0 ] || [ -z "${local_sha:-}" ]; then
    echo "     本地没有 origin/$branch —— 无法判断是否落后（先 git fetch origin $branch）"
    echo "     结论：无法判定"
    unknown=1
  else
    out=$(gh api "repos/$slug/commits/$branch" --jq .sha 2>&1); rc=$?
    if [ $rc -ne 0 ] || ! printf '%s' "$out" | grep -Eq '^[0-9a-f]{7,40}$'; then
      echo "     取远端 sha 失败：$(printf '%s' "$out" | head -n 1)"
      echo "     结论：无法判定（gh 未登录 / 网络失败 / 分支不存在）"
      unknown=1
    else
      remote_sha="$out"
      echo "     本地 origin/$branch : $local_sha"
      echo "     远端真实 $branch    : $remote_sha"
      if [ "$local_sha" = "$remote_sha" ]; then
        echo "     -> 一致"
      else
        echo "     -> 不一致：本地 ref 不是远端当前状态（先 git fetch origin $branch）"
        stale=1
      fi
    fi
  fi

  # 2) 脏文件（排除 windows-sandbox 的 exe，只警告）
  echo "  2) 工作区脏文件（已排除 $SANDBOX_EXE_GLOB）"
  if ! dirty=$(git --no-optional-locks -C "$repo" status --porcelain 2>/dev/null); then
    echo "     git status 失败 —— 无法判定"
    unknown=1
  else
    others=""
    exe_count=0
    if [ -n "$dirty" ]; then
      while IFS= read -r line; do
        [ -n "$line" ] || continue
        path="${line:3}"
        case "$path" in
          *' -> '*) path="${path##* -> }" ;;
        esac
        path="${path#\"}"
        path="${path%\"}"
        case "$path" in
          $SANDBOX_EXE_GLOB) exe_count=$((exe_count + 1)) ;;
          *) others="${others}${line}"$'\n' ;;
        esac
      done <<< "$dirty"
    fi
    if [ -z "$others" ] && [ "$exe_count" -eq 0 ]; then
      echo "     -> 干净"
    elif [ -z "$others" ]; then
      echo "     -> 只有 $exe_count 个被排除的 exe，按约定不算脏"
    else
      echo "     警告：有未提交的改动，合并前确认它们不属于本次合入："
      printf '%s' "$others" | sed 's/^/       /'
      echo "     （只是警告，不影响退出码）"
    fi
  fi

  # 3) 最近一次 CI（只提供信息）
  echo "  3) 最近一次 CI（只提供信息，不参与退出码）"
  out=$(gh run list --repo "$slug" --branch "$branch" --limit 1 \
          --json workflowName,conclusion,headSha,createdAt \
          --jq '.[0] // empty | "\(.workflowName // "?"): \((.conclusion | select(. != null and . != "")) // "进行中/未知")  head \(.headSha[0:7])  \(.createdAt)"' 2>&1); rc=$?
  if [ $rc -ne 0 ]; then
    echo "     取不到：$(printf '%s' "$out" | head -n 1)"
  elif [ -z "$(printf '%s' "$out" | tr -d '[:space:]')" ] || [ "$out" = "null" ]; then
    echo "     没有 $branch 上的 run 记录"
  else
    printf '     %s\n' "$out"
  fi

  if [ "$stale" -eq 1 ]; then
    echo "  结论：本地 ref 落后远端"
    return 2
  fi
  if [ "$unknown" -eq 1 ]; then
    echo "  结论：无法判定"
    return 3
  fi
  echo "  结论：最新"
  return 0
}

target=''
branch='main'
check_all=0

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --branch) [ $# -ge 2 ] || die_usage '--branch 需要一个分支名'; branch="$2"; shift 2 ;;
    --branch=*) branch="${1#--branch=}"; shift ;;
    --all) check_all=1; shift ;;
    --) shift; while [ $# -gt 0 ]; do [ -z "$target" ] || die_usage '只能指定一个仓库路径'; target="$1"; shift; done ;;
    -*) die_usage "未知参数: $1" ;;
    *) [ -z "$target" ] || die_usage '只能指定一个仓库路径'; target="$1"; shift ;;
  esac
done

[ -n "$branch" ] || die_usage '--branch 不能为空'

repos=()
pre_unknown=0

if [ "$check_all" -eq 1 ]; then
  [ -z "$target" ] || die_usage '--all 不能与仓库路径同时使用'
  script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)
  self_repo=$(git -C "$script_dir" rev-parse --show-toplevel 2>/dev/null) || self_repo=$(dirname "$script_dir")
  repos+=("$self_repo")

  rag_dir="${SPARKII_RAG_DIR:-}"
  if [ -z "$rag_dir" ]; then
    echo "$SEP"
    echo "[SparkiiRAG]"
    echo "  跳过：未配置 SPARKII_RAG_DIR（路径不猜）"
    echo "PREFLIGHT: SKIP SparkiiRAG（未配置路径：设置 SPARKII_RAG_DIR 指向它的检出后才会检查）"
  elif ! git -C "$rag_dir" rev-parse --git-dir >/dev/null 2>&1; then
    echo "$SEP"
    echo "[$rag_dir]  (SparkiiRAG)"
    echo "  路径不可用：SPARKII_RAG_DIR 指向的不是 git 仓库，无法检查"
    echo "PREFLIGHT: UNKNOWN SparkiiRAG（路径不可用：$rag_dir）"
    pre_unknown=1
  else
    repos+=("$rag_dir")
  fi
else
  repos+=("${target:-.}")
fi

agg_stale=0
agg_unknown=$pre_unknown

for r in "${repos[@]}"; do
  check_repo "$r" "$branch"
  rc=$?
  case $rc in
    2) agg_stale=1 ;;
    3) agg_unknown=1 ;;
  esac
done

echo "$SEP"
if [ "$agg_stale" -eq 1 ]; then
  echo "PREFLIGHT: STALE"
  exit 2
elif [ "$agg_unknown" -eq 1 ]; then
  echo "PREFLIGHT: UNKNOWN"
  exit 3
else
  echo "PREFLIGHT: OK"
  exit 0
fi
