# 状态目录的 shell 侧单一来源 (cli/corps.sh 与 scripts/install.sh 都 `source` 它; hooks 因为要快、不 source, 只内联同一条回落规则)。
# 语义与 shared/home.ts 完全一致 (改一处要改另一处, tests/home-migrate.test.ts 两边都测):
#   home 目录: $CORPS_HOME → $AGENTTEAM_HOME → $WEZARD_HOME → ~/.corps (没迁成的老机器依次回落 ~/.agentteam / ~/.wezard);
#   迁移: ~/.corps 不存在, 而 ~/.agentteam (优先) 或 ~/.wezard 是真目录 → 原子 mv 成 ~/.corps
#         (mv 不了就 cp -a 到临时名, 校验文件数 / 字节后再换; 校验不过绝不删源),
#         再把 ~/.agentteam / ~/.wezard 都留成指向 ~/.corps 的软链 (旧软链改指; 另一份真目录不碰);
#         软链没建成就整体回滚。显式设了 home 变量 / ~/.corps 已在 / 没有可迁的真目录 → 不动。幂等。
# 调用方需先设 $HOME_DIR (= $HOME)。

corps_resolve_home() {
  local h="${CORPS_HOME:-${AGENTTEAM_HOME:-${WEZARD_HOME:-}}}"
  if [[ -n "$h" ]]; then printf '%s' "${h/#\~/$HOME_DIR}"; return; fi
  if [[ -e "$HOME_DIR/.corps" || -L "$HOME_DIR/.corps" ]]; then printf '%s' "$HOME_DIR/.corps"
  elif [[ -d "$HOME_DIR/.agentteam" ]]; then printf '%s' "$HOME_DIR/.agentteam"
  elif [[ -d "$HOME_DIR/.wezard" ]]; then printf '%s' "$HOME_DIR/.wezard"
  else printf '%s' "$HOME_DIR/.corps"; fi
}

# 目录树签名: 文件数 + 总字节 (拷贝后校验用; 不依赖 GNU 扩展)。
_corps_tree_sig() {
  ( cd "$1" 2>/dev/null && {
      find . -type f | wc -l | tr -d ' '
      find . -type f -print0 | xargs -0 wc -c 2>/dev/null | awk '$0 !~ /^ *[0-9]+ total$/ { s += $1 } END { print s + 0 }'
    } )
}

# 旧位置 $1 → 软链指向 $2: 真目录不碰; 已是同一目标 / 新建 / 改指都算成功。把撤销信息追加进 _CORPS_UNDO。
_corps_link_legacy() {
  local link="$1" target="$2" prev=""
  [[ -d "$link" && ! -L "$link" ]] && return 0
  if [[ -L "$link" ]]; then
    prev="$(readlink "$link")"
    [[ "$prev" == "$target" ]] && return 0
    rm -f "$link" || return 1
  fi
  if ln -s "$target" "$link" 2>/dev/null; then _CORPS_UNDO+=("$link|$prev"); return 0; fi
  [[ -n "$prev" ]] && ln -s "$prev" "$link" 2>/dev/null
  return 1
}

corps_migrate_home() {
  [[ -n "${CORPS_HOME:-}${AGENTTEAM_HOME:-}${WEZARD_HOME:-}" ]] && return 0
  local new="$HOME_DIR/.corps" src="" d how=rename
  [[ -e "$new" || -L "$new" ]] && return 0
  for d in .agentteam .wezard; do
    if [[ -d "$HOME_DIR/$d" && ! -L "$HOME_DIR/$d" ]]; then src="$HOME_DIR/$d"; break; fi
  done
  [[ -n "$src" ]] || return 0
  if ! mv "$src" "$new" 2>/dev/null; then
    how=copy
    local tmp="$new.migrating-$$"
    rm -rf "$tmp"
    if ! cp -a "$src" "$tmp" 2>/dev/null || [[ "$(_corps_tree_sig "$src")" != "$(_corps_tree_sig "$tmp")" ]]; then
      rm -rf "$tmp"; echo "[corps] migrate ${src/#$HOME_DIR/\~} → ~/.corps failed (copy not verified) — keeping ${src/#$HOME_DIR/\~}" >&2; return 0
    fi
    if ! mv "$tmp" "$new" 2>/dev/null; then rm -rf "$tmp"; echo "[corps] migrate failed — keeping ${src/#$HOME_DIR/\~}" >&2; return 0; fi
    rm -rf "$src" 2>/dev/null
    if [[ -e "$src" ]]; then echo "[corps] copied to ~/.corps but could not remove ${src/#$HOME_DIR/\~} — remove it by hand" >&2; return 0; fi
  fi
  _CORPS_UNDO=()
  local link ok=1
  for link in "$src" "$HOME_DIR/.agentteam" "$HOME_DIR/.wezard"; do
    _corps_link_legacy "$link" "$new" || { ok=0; break; }
  done
  if [[ $ok == 1 ]]; then
    echo "[corps] state dir migrated: ${src/#$HOME_DIR/\~} → ~/.corps (~/.agentteam and ~/.wezard kept as symlinks)" >&2
    return 0
  fi
  local u i
  for ((i=${#_CORPS_UNDO[@]}-1; i>=0; i--)); do
    u="${_CORPS_UNDO[$i]}"; rm -f "${u%%|*}"; [[ -n "${u#*|}" ]] && ln -s "${u#*|}" "${u%%|*}" 2>/dev/null
  done
  if [[ $how == rename ]]; then mv "$new" "$src" 2>/dev/null; echo "[corps] migrate: symlink failed, rolled back — keeping ${src/#$HOME_DIR/\~}" >&2
  else echo "[corps] migrate: symlink failed after copy; data is in ~/.corps" >&2; fi
  return 0
}
