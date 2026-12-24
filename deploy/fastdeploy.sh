#!/usr/bin/env bash
# fastdeploy: put a release that was BUILT ON THE GITHUB RUNNER live on this
# host, health-check it, and roll back by itself when it is unhealthy.
#
#   fastdeploy.sh deploy   <sha> <bundle-dir> "<components>"   (from deploy.yml)
#   fastdeploy.sh rollback [sha]          back to the release before the live one
#   fastdeploy.sh status                  the live release and the ones kept
#   fastdeploy.sh changed  <base> <sha>   which components differ (runner + host)
#   fastdeploy.sh components             every component, in order
#
# The app folder keeps the layout pm2 and nginx already use. It stays a git
# checkout, reset to the exact commit being released (so .env, migrations/,
# assets/ and everything else read relative to a component stay where they
# were), and only these change:
#   <component>/dist          swapped for the release's prebuilt copy
#   <component>/node_modules  a symlink to .deps/<component>-<hash>, installed
#                             with --omit=dev only when the lock file changed
# Every release is kept under .releases/<sha> (hard links, so unchanged files
# cost no disk), which is what makes a rollback a few seconds of renames and
# a pm2 restart instead of a rebuild.
#
# Shared by nga_central_mis, nga-task-mentor and nga-discipline-attendance;
# the app-specific part is deploy/fastdeploy.conf. Tests: deploy/test/.
set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONF="${FASTDEPLOY_CONF:-$HERE/fastdeploy.conf}"
# shellcheck source=/dev/null
. "$CONF"

: "${APP_ROOT:?fastdeploy.conf must set APP_ROOT}"
KEEP_RELEASES="${KEEP_RELEASES:-4}"
HEALTH_TRIES="${HEALTH_TRIES:-30}"
HEALTH_SETTLE="${HEALTH_SETTLE:-3}"
LOCK_WAIT="${LOCK_WAIT:-1200}"
GIT_ROOT="${FASTDEPLOY_GIT:-$APP_ROOT}"
REL="$APP_ROOT/.releases"
DEPS="$APP_ROOT/.deps"
# One npm install at a time on the whole box, across apps: four apps share
# 4 GB of RAM, and two installs at once is what ran it out of memory before.
INSTALL_LOCK="${FASTDEPLOY_INSTALL_LOCK:-/tmp/fastdeploy-install.lock}"

log() { printf '[fastdeploy %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }
is_sha() { [[ "${1:-}" =~ ^[0-9a-f]{40}$ ]]; }
g() { git -C "$GIT_ROOT" "$@"; }
in_list() { local x="$1"; shift; local y; for y in "$@"; do [ "$x" = "$y" ] && return 0; done; return 1; }
current_sha() { cat "$REL/current" 2>/dev/null || true; }
# pm2 and hooks may start long-lived processes (a pm2 daemon): never hand them
# the lock file descriptors, or the next deploy would wait on them forever.
pm2c() { pm2 "$@" < /dev/null 8>&- 9>&-; }
write_atomic() { printf '%s\n' "$2" > "$1.tmp.$$"; mv -f "$1.tmp.$$" "$1"; }

# The components a change from <base> to <sha> touches, in COMPONENTS order.
# No usable base (first release, unknown commit) means all of them.
changed_components() {
  local base="$1" sha="$2" f p c hit pats=()
  if [ -z "$base" ] || ! g cat-file -e "$base^{commit}" 2>/dev/null; then
    echo "${COMPONENTS[*]}"; return
  fi
  local files=()
  mapfile -t files < <(g diff --name-only "$base" "$sha")
  # Patterns are split with read, never by an unquoted expansion, which
  # would also glob them against whatever folder this runs in.
  read -r -a pats <<< "$ALL_PATHS"
  for f in "${files[@]}"; do
    for p in "${pats[@]}"; do
      # shellcheck disable=SC2053  # $p is a glob on purpose
      [[ "$f" == $p ]] && { echo "${COMPONENTS[*]}"; return; }
    done
  done
  local out=()
  for c in "${COMPONENTS[@]}"; do
    hit=""
    read -r -a pats <<< "${PATHS[$c]}"
    for f in "${files[@]}"; do
      for p in "${pats[@]}"; do
        # shellcheck disable=SC2053
        [[ "$f" == $p ]] && { hit=1; break 2; }
      done
    done
    [ -n "$hit" ] && out+=("$c")
  done
  echo "${out[*]:-}"
}

# Production dependencies are keyed by what decides them: the manifest, the
# lock, .npmrc, the node version and the install flags.
deps_hash() {
  local c="$1" sha="$2"
  {
    g show "$sha:$c/package.json"
    g show "$sha:$c/package-lock.json"
    g show "$sha:$c/.npmrc" 2>/dev/null || true
    node -v
    echo "${INSTALL_FLAGS[$c]:-} ${INSTALL_ENV[$c]:-}"
  } | sha256sum | cut -c1-16
}

ensure_deps() {
  local c="$1" sha="$2" h d
  h="$(deps_hash "$c" "$sha")"
  d="$DEPS/$c-$h"
  if [ -f "$d/.complete" ]; then
    log "$c: dependencies unchanged ($h), reusing them"
  else
    log "$c: lock file changed, installing production dependencies ($h)"
    rm -rf -- "$d" "$d.tmp"
    mkdir -p "$d.tmp"
    g show "$sha:$c/package.json" > "$d.tmp/package.json"
    g show "$sha:$c/package-lock.json" > "$d.tmp/package-lock.json"
    g show "$sha:$c/.npmrc" > "$d.tmp/.npmrc" 2>/dev/null || rm -f "$d.tmp/.npmrc"
    (
      cd "$d.tmp"
      exec 8>"$INSTALL_LOCK"
      flock -w 1200 8 || die "another app has been installing for 20 minutes"
      # shellcheck disable=SC2086  # flags and env are word lists on purpose
      # stdout is this function's answer (the hash): npm talks on stderr.
      env ${INSTALL_ENV[$c]:-} npm ci --omit=dev --no-audit --no-fund ${INSTALL_FLAGS[$c]:-} >&2
    ) || { rm -rf -- "$d.tmp"; die "$c: npm ci failed; nothing was changed on the live site"; }
    mkdir -p "$d.tmp/node_modules"
    touch "$d.tmp/.complete"
    mv -T "$d.tmp" "$d"
  fi
  printf '%s\n' "$h"
}

# The first time, take what the old in-place deploys left live as a release
# of its own (named after the commit the checkout is at), so the very first
# fastdeploy release already has something to roll back to. Its dist is
# hard-linked; its node_modules moves into .deps and is linked back.
adopt_live() {
  local sha="$1" head c r
  [ -z "$(current_sha)" ] || return 0
  head="$(g rev-parse HEAD 2>/dev/null)" || return 0
  [ "$head" != "$sha" ] || return 0
  for c in "${COMPONENTS[@]}"; do
    [ -d "$APP_ROOT/$c/dist" ] || { log "nothing live to adopt for $c; the first release has no rollback"; return 0; }
    if [ "${KIND[$c]}" = node ] && [ ! -d "$APP_ROOT/$c/node_modules" ]; then
      log "no node_modules live for $c; the first release has no rollback"; return 0
    fi
  done
  r="$REL/$head"
  log "adopting the live in-place build ($head) as the release to roll back to"
  rm -rf -- "$r.tmp"
  mkdir -p "$r.tmp"
  for c in "${COMPONENTS[@]}"; do
    mkdir -p "$r.tmp/$c"
    cp -al "$APP_ROOT/$c/dist" "$r.tmp/$c/dist"
    echo "$head" > "$r.tmp/$c/built-at"
    if [ "${KIND[$c]}" = node ]; then
      local id="legacy-${head:0:12}" nm="$APP_ROOT/$c/node_modules"
      if [ ! -L "$nm" ]; then
        rm -rf -- "$DEPS/$c-$id"
        mkdir -p "$DEPS/$c-$id"
        mv -T "$nm" "$DEPS/$c-$id/node_modules"
        ln -sfn "$DEPS/$c-$id/node_modules" "$nm"
        touch "$DEPS/$c-$id/.complete"
      fi
      echo "$id" > "$r.tmp/$c/deps"
    fi
  done
  touch "$r.tmp/.complete"
  mv -T "$r.tmp" "$r"
  write_atomic "$REL/current" "$head"
  echo "$head $(date -u +%Y-%m-%dT%H:%M:%SZ) adopted ok" >> "$REL/history"
}

# Assemble .releases/<sha>: new builds from the bundle, the rest carried over
# (hard-linked) from the live release, dependencies ready. Touches nothing live.
prepare_release() {
  local sha="$1" bundle="$2"; shift 2
  local built=("$@") r="$REL/$sha" cur c
  if [ -f "$r/.complete" ]; then log "release $sha is already prepared"; return; fi
  cur="$(current_sha)"
  rm -rf -- "$r.tmp"
  mkdir -p "$r.tmp"
  for c in "${COMPONENTS[@]}"; do
    mkdir -p "$r.tmp/$c"
    if in_list "$c" "${built[@]}"; then
      [ -d "$bundle/$c/dist" ] || die "$c: the bundle has no $c/dist"
      mv -T "$bundle/$c/dist" "$r.tmp/$c/dist"
      echo "$sha" > "$r.tmp/$c/built-at"
    else
      [ -n "$cur" ] && [ -d "$REL/$cur/$c/dist" ] \
        || die "$c: not rebuilt, and there is no live release to take it from (first release: build every component)"
      cp -al "$REL/$cur/$c/dist" "$r.tmp/$c/dist"
      cp "$REL/$cur/$c/built-at" "$r.tmp/$c/built-at"
    fi
    if [ "${KIND[$c]}" = static ]; then
      [ -f "$r.tmp/$c/dist/index.html" ] || die "$c: the build has no index.html"
    else
      [ -n "$(ls -A "$r.tmp/$c/dist" 2>/dev/null)" ] || die "$c: the build is empty"
      ensure_deps "$c" "$sha" > "$r.tmp/$c/deps"
    fi
  done
  touch "$r.tmp/.complete"
  mv -T "$r.tmp" "$r"
}

# Replace a live directory with a hard-linked copy of a release directory.
# `mv --exchange` swaps both in one rename where coreutils has it (9.5+).
swap_in() {
  local src="$1" live="$2" carry="${3:-}"
  rm -rf -- "$live.fd-next" "$live.fd-old" || return 1
  cp -al "$src" "$live.fd-next" || return 1
  if [ -n "$carry" ] && [ -d "$carry" ]; then carry_assets "$carry" "$live.fd-next" || return 1; fi
  if [ -e "$live" ] && mv --exchange -T "$live.fd-next" "$live" 2>/dev/null; then
    rm -rf -- "$live.fd-next"
    return 0
  fi
  if [ -e "$live" ] || [ -L "$live" ]; then mv -T "$live" "$live.fd-old" || return 1; fi
  mv -T "$live.fd-next" "$live" || return 1
  rm -rf -- "$live.fd-old"
}

# Tabs opened before a deploy still ask for the chunks their index.html named:
# keep the previous release's own files beside the new ones, never replacing a
# new file. Only one release back, so old chunks do not pile up.
carry_assets() {
  local from="$1" to="$2" f n=0
  while IFS= read -r -d '' f; do
    f="${f#./}"
    case "$f" in index.html|sw.js|*.webmanifest|manifest.json|registerSW.js|version.json) continue ;; esac
    [ -e "$to/$f" ] && continue
    mkdir -p "$to/$(dirname "$f")" && ln "$from/$f" "$to/$f" || return 1
    n=$((n + 1))
  done < <(cd "$from" && find . -type f -print0)
  log "kept $n files of the previous release for open tabs"
}

link_deps() {
  local c="$1" target="$2" nm="$APP_ROOT/$1/node_modules"
  if [ -d "$nm" ] && [ ! -L "$nm" ]; then
    # Only when there was nothing to adopt (a host with no release at all).
    rm -rf -- "$nm" || return 1
  fi
  [ -d "$target" ] || { log "$c: dependencies $target are missing"; return 1; }
  ln -sfn "$target" "$nm.fd-next" && mv -T "$nm.fd-next" "$nm"
}

pm2_restarts() { pm2c jlist 2>/dev/null | node -e '
  let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const n=process.argv[1];
  const p=JSON.parse(s||"[]").filter(x=>x.name===n);
  console.log(p.map(x=>x.pm2_env.status+":"+x.pm2_env.restart_time).join(","))})' "$1"; }

healthy_node() {
  local c="$1" i before after
  local url="${HEALTH_URL[$c]:-}" name="${PM2_NAME[$c]}"
  for i in $(seq 1 "$HEALTH_TRIES"); do
    if [ -z "$url" ] || curl -fsS --max-time 5 -o /dev/null "$url"; then
      # Up once is not enough: a process that crashes right after its first
      # answer would be restarted by pm2 in a loop. Look again a moment later.
      before="$(pm2_restarts "$name")"
      sleep "$HEALTH_SETTLE"
      after="$(pm2_restarts "$name")"
      case "$after" in *errored*|*stopped*|"") log "$c: pm2 reports $after"; return 1 ;; esac
      if [ "$before" != "$after" ]; then log "$c: restarted by pm2 while being checked ($before -> $after)"; return 1; fi
      if [ -n "$url" ] && ! curl -fsS --max-time 5 -o /dev/null "$url"; then return 1; fi
      log "$c: healthy${url:+ ($url)}"
      return 0
    fi
    sleep 2
  done
  log "$c: no healthy answer from $url after $HEALTH_TRIES tries"
  return 1
}

healthy_static() {
  local c="$1" host got want
  local url="${SITE_URL[$c]:-}"
  [ -f "$APP_ROOT/$c/dist/index.html" ] || { log "$c: index.html missing"; return 1; }
  if [ -n "$url" ]; then
    # Through this box's own nginx, so a CDN or DNS hiccup is not an outage.
    host="$(printf '%s' "$url" | sed -E 's#^https?://([^/]+).*#\1#')"
    want="$(sha256sum < "$APP_ROOT/$c/dist/index.html" | cut -c1-64)"
    got="$(curl -fsS --max-time 10 --resolve "$host:443:127.0.0.1" "$url" | sha256sum | cut -c1-64)" || true
    [ "$got" = "$want" ] || { log "$c: $url does not serve the new index.html"; return 1; }
  fi
  log "$c: serving the new build${url:+ ($url)}"
}

# Make <sha> the live release. Mode deploy or rollback; <from> is the release
# being replaced (empty on the first release). Returns 1 when unhealthy.
activate() {
  local sha="$1" mode="$2" from="${3:-}" r="$REL/$1" c restart=() ok=1
  log "activating $sha ($mode${from:+, replacing $from})"
  # Runs as an `if` condition, where bash ignores set -e: check every step.
  g reset -q --hard "$sha" || { log "git reset to $sha failed"; return 1; }
  if declare -F hook_env >/dev/null; then hook_env "$mode" 8>&- 9>&- || { log "hook_env failed"; return 1; }; fi
  for c in "${COMPONENTS[@]}"; do
    local changed=1
    if [ -n "$from" ] && [ -d "$REL/$from/$c" ] \
      && cmp -s "$REL/$from/$c/built-at" "$r/$c/built-at" \
      && { [ "${KIND[$c]}" = static ] || cmp -s "$REL/$from/$c/deps" "$r/$c/deps"; } \
      && [ -d "$APP_ROOT/$c/dist" ]; then
      changed=""
    fi
    if [ -z "$changed" ]; then log "$c: unchanged"; continue; fi
    if [ "${KIND[$c]}" = static ]; then
      # Old chunks come from the replaced release; on the very first release,
      # from what the old box build left live.
      local carry="$APP_ROOT/$c/dist"
      [ -n "$from" ] && carry="$REL/$from/$c/dist"
      swap_in "$r/$c/dist" "$APP_ROOT/$c/dist" "$carry" || { log "$c: swapping dist failed"; return 1; }
    else
      link_deps "$c" "$DEPS/$c-$(cat "$r/$c/deps")/node_modules" || { log "$c: linking dependencies failed"; return 1; }
      swap_in "$r/$c/dist" "$APP_ROOT/$c/dist" || { log "$c: swapping dist failed"; return 1; }
      restart+=("$c")
    fi
    log "$c: now $(cat "$r/$c/built-at" | cut -c1-8)"
  done
  for c in "${restart[@]}"; do
    log "$c: restarting ${PM2_NAME[$c]}"
    pm2c restart "${PM2_NAME[$c]}" --update-env > /dev/null || { log "$c: pm2 restart failed"; ok=""; }
  done
  for c in "${COMPONENTS[@]}"; do
    if [ "${KIND[$c]}" = static ]; then healthy_static "$c" || ok=""
    elif in_list "$c" "${restart[@]}"; then healthy_node "$c" || ok=""
    fi
  done
  write_atomic "$REL/current" "$sha"
  echo "$sha $(date -u +%Y-%m-%dT%H:%M:%SZ) $mode $([ -n "$ok" ] && echo ok || echo unhealthy)" >> "$REL/history"
  [ -n "$ok" ]
}

finish() {
  pm2c save > /dev/null 2>&1 || log "WARNING: pm2 save failed"
  if declare -F hook_after >/dev/null; then hook_after 8>&- 9>&- || log "WARNING: after-release step failed (non-fatal)"; fi
}

# The release to go back to: the newest one in the history that is not live,
# was healthy when it was live, and is still kept.
previous_release() {
  local cur="$1" sha st
  tac "$REL/history" 2>/dev/null | while read -r sha _ _ st; do
    [ "$st" = unhealthy ] && continue
    if [ "$sha" != "$cur" ] && [ -f "$REL/$sha/.complete" ]; then echo "$sha"; break; fi
  done
}

cleanup() {
  local cur keep=() sha d c st i=0
  cur="$(current_sha)"
  keep+=("$cur")
  while read -r sha _ _ st; do
    [ "$st" = unhealthy ] && continue
    in_list "$sha" "${keep[@]}" && continue
    [ -f "$REL/$sha/.complete" ] || continue
    [ "$i" -ge "$((KEEP_RELEASES - 1))" ] && break
    keep+=("$sha"); i=$((i + 1))
  done < <(tac "$REL/history" 2>/dev/null)
  for d in "$REL"/*; do
    sha="$(basename "$d")"
    is_sha "${sha%.tmp}" || continue
    in_list "$sha" "${keep[@]}" || rm -rf -- "$d"
  done
  local used=()
  for sha in "${keep[@]}"; do
    for c in "${COMPONENTS[@]}"; do
      [ -f "$REL/$sha/$c/deps" ] && used+=("$c-$(cat "$REL/$sha/$c/deps")")
    done
  done
  for d in "$DEPS"/*; do
    [ -e "$d" ] || continue
    in_list "$(basename "$d")" "${used[@]}" || rm -rf -- "$d"
  done
  # Old bundles of runs that died before finishing.
  find "$REL" -maxdepth 1 -name 'incoming-*' -mmin +120 -exec rm -rf -- {} + 2>/dev/null || true
}

lock() {
  mkdir -p "$REL" "$DEPS"
  exec 9>"$REL/.lock"
  flock -w "$LOCK_WAIT" 9 || die "another deploy or rollback of this app has held the lock for ${LOCK_WAIT}s"
}

cmd_deploy() {
  local sha="$1" bundle="$2" built=()
  read -r -a built <<< "${3:-}"
  is_sha "$sha" || die "not a commit sha: $sha"
  [ "${#built[@]}" -gt 0 ] || die "no components given"
  for c in "${built[@]}"; do in_list "$c" "${COMPONENTS[@]}" || die "unknown component $c"; done
  case "$bundle" in "$REL"/incoming-*) ;; *) die "the bundle must be under $REL/incoming-*" ;; esac
  # The bundle (and the secrets in it) never outlives this run, success or not.
  # shellcheck disable=SC2064  # expand now: $bundle is local
  trap "rm -rf -- '$bundle'" EXIT
  # Secrets come in the bundle (never on a command line, where `ps` shows
  # them) and are exported for the hooks and pm2 --update-env, as before.
  if [ -f "$bundle/secrets.env" ]; then
    set -a
    # shellcheck source=/dev/null
    . "$bundle/secrets.env"
    set +a
    rm -f -- "$bundle/secrets.env"
  fi
  lock
  g fetch -q origin main || log "WARNING: git fetch failed"
  g cat-file -e "$sha^{commit}" 2>/dev/null || g fetch -q origin "$sha"
  adopt_live "$sha"
  local cur; cur="$(current_sha)"
  if [ -n "$cur" ] && [ "$cur" != "$sha" ] && g merge-base --is-ancestor "$sha" "$cur" 2>/dev/null \
    && [ -z "${FASTDEPLOY_FORCE:-}" ]; then
    log "the live release $cur already contains $sha; nothing to do"
    return 0
  fi
  # The runner chose what to build from the release that was live when it
  # planned. If another deploy or a rollback happened since, make sure every
  # component that differs from what is live NOW was rebuilt.
  local need=() c
  read -r -a need <<< "$(changed_components "$cur" "$sha")"
  for c in "${need[@]}"; do
    in_list "$c" "${built[@]}" || die "$c changed since the live release ${cur:0:8} but was not built in this run (the live release moved while it was building). Re-run the deploy."
  done
  prepare_release "$sha" "$bundle" "${built[@]}"
  if [ -d "$bundle/bin" ]; then rm -rf -- "${REL:?}/bin"; mv -T "$bundle/bin" "$REL/bin"; fi
  if [ "$cur" = "$sha" ]; then log "$sha is already live; checking it again"; fi
  if activate "$sha" deploy "$( [ "$cur" != "$sha" ] && echo "$cur")"; then
    finish
    cleanup
    log "released $sha"
    return 0
  fi
  if [ -z "$cur" ] || [ "$cur" = "$sha" ]; then
    die "$sha is unhealthy and there is no earlier release to go back to"
  fi
  log "$sha is unhealthy: rolling back to $cur"
  if activate "$cur" auto-rollback "$sha"; then
    finish
    die "deploy of $sha failed its health check; $cur is live again"
  fi
  finish
  die "deploy of $sha failed its health check AND the rollback to $cur is unhealthy too. Look at 'pm2 logs' now."
}

cmd_rollback() {
  local want="${1:-}" cur target
  [ -z "$want" ] || [[ "$want" =~ ^[0-9a-f]{4,40}$ ]] || die "not a commit sha: $want"
  lock
  cur="$(current_sha)"
  [ -n "$cur" ] || die "no live release recorded yet"
  if [ -n "$want" ]; then
    target="$(cd "$REL" && for d in "$want"*; do [ -f "$d/.complete" ] && echo "$d"; done | head -n 1)"
    [ -n "$target" ] || die "no kept release matches $want (see: fastdeploy.sh status)"
  else
    target="$(previous_release "$cur")"
    [ -n "$target" ] || die "no earlier release is kept on this host"
  fi
  [ "$target" != "$cur" ] || die "$target is already live"
  if activate "$target" rollback "$cur"; then finish; log "rolled back from $cur to $target"; return 0; fi
  finish
  die "rolled back to $target but it is not healthy. Look at 'pm2 logs' now."
}

cmd_status() {
  local cur sha c
  cur="$(current_sha)"
  echo "live release: ${cur:-none}"
  [ -n "$cur" ] && [ -d "$GIT_ROOT/.git" ] && echo "              $(g log -1 --format='%s (%cr)' "$cur" 2>/dev/null || true)"
  echo "kept releases (newest first):"
  for sha in $(tac "$REL/history" 2>/dev/null | cut -d' ' -f1 | awk '!seen[$0]++'); do
    [ -f "$REL/$sha/.complete" ] || continue
    printf '  %s %s' "${sha:0:12}" "$([ "$sha" = "$cur" ] && echo '(live)' || echo '      ')"
    for c in "${COMPONENTS[@]}"; do printf ' %s@%s' "$c" "$(cut -c1-8 "$REL/$sha/$c/built-at")"; done
    printf '  %s\n' "$(g log -1 --format='%s' "$sha" 2>/dev/null | cut -c1-60 || true)"
  done
  echo "recent activity:"
  tail -n 8 "$REL/history" 2>/dev/null | sed 's/^/  /' || true
}

case "${1:-}" in
  deploy) shift; cmd_deploy "$@" ;;
  rollback) shift; cmd_rollback "${1:-}" ;;
  status) cmd_status ;;
  changed) shift; changed_components "${1:-}" "${2:?sha}" ;;
  components) echo "${COMPONENTS[*]}" ;;
  *) sed -n '2,9p' "$0"; exit 2 ;;
esac
