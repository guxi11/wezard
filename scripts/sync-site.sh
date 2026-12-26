#!/usr/bin/env bash
# 把 site/ (介绍页) 同步到 guxi11.github.io 仓库的 corps/ 子目录 (发布后在 https://guxi11.com/corps/)。
#
#   scripts/sync-site.sh            # 默认 dry-run: 拉最新 master、把 site/ 摆进去、打印 diff, 不提交、不推送
#   scripts/sync-site.sh --push     # 提交并推送 master (人点头之后才用)
#
# 环境变量: PAGES_REPO (默认 git@github.com:guxi11/guxi11.github.io.git)  PAGES_BRANCH (默认 master)
#           PAGES_DIR  (本地工作副本, 默认 ~/.corps/site-sync/guxi11.github.io)  PAGES_SUBDIR (默认 corps)
# 只动 <PAGES_SUBDIR>/, 不碰仓库里别的页面 (首页的项目卡片要加的话另行人工改)。
set -euo pipefail

REPO="${PAGES_REPO:-git@github.com:guxi11/guxi11.github.io.git}"
BRANCH="${PAGES_BRANCH:-master}"
DIR="${PAGES_DIR:-$HOME/.corps/site-sync/guxi11.github.io}"
SUB="${PAGES_SUBDIR:-corps}"
SRC="$(cd "$(dirname "$0")/.." && pwd)"
PUSH=0
[ "${1:-}" = "--push" ] && PUSH=1

# 页面用到的截图 (site/images 是指向 ../images 的软链, 这里只拷真正引用的几张)
IMAGES=(rolepage-room.png rolepage-graph.png)

if [ -d "$DIR/.git" ]; then
  git -C "$DIR" fetch -q origin "$BRANCH"
  git -C "$DIR" checkout -q -B "$BRANCH" "origin/$BRANCH"
  git -C "$DIR" clean -qfd
else
  mkdir -p "$(dirname "$DIR")"
  git clone -q --branch "$BRANCH" "$REPO" "$DIR"
fi

rm -rf "${DIR:?}/$SUB"
mkdir -p "$DIR/$SUB/images"
cp "$SRC/site/index.html" "$DIR/$SUB/index.html"
for f in "${IMAGES[@]}"; do cp "$SRC/images/$f" "$DIR/$SUB/images/$f"; done
: > "$DIR/$SUB/.nojekyll"

git -C "$DIR" add -A "$SUB"
echo "── 将要发布到 $REPO ($BRANCH) 的 $SUB/ 变化 ──"
git -C "$DIR" status --short
git -C "$DIR" diff --cached --stat

if git -C "$DIR" diff --cached --quiet; then echo "没有变化, 无需推送。"; exit 0; fi
if [ "$PUSH" -ne 1 ]; then
  echo "dry-run: 未提交、未推送。确认后加 --push。工作副本: $DIR"
  exit 0
fi
git -C "$DIR" commit -q -m "feat(corps): sync intro page from guxi11/wezard@corps ($(git -C "$SRC" rev-parse --short HEAD))"
git -C "$DIR" push origin "$BRANCH"
echo "已推送。约 1 分钟后见 https://guxi11.com/$SUB/"
