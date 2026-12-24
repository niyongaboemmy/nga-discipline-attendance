#!/usr/bin/env bash
# End-to-end tests for deploy/fastdeploy.sh, on Linux (GitHub runner or the
# host itself). Everything happens in a throwaway folder with its OWN pm2
# daemon (PM2_HOME inside that folder), so the live pm2 apps are never seen,
# restarted or saved. Needs: bash, git, node, npm (registry access), pm2,
# flock, curl.
#
#   bash deploy/test/fastdeploy.test.sh
set -Eeuo pipefail

SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/fastdeploy.sh"
SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/fastdeploy-test.XXXXXX")"
export PM2_HOME="$SANDBOX/pm2"
export FASTDEPLOY_CONF="$SANDBOX/fastdeploy.conf"
export FASTDEPLOY_INSTALL_LOCK="$SANDBOX/install.lock"
export npm_config_cache="${npm_config_cache:-$SANDBOX/npm-cache}"
export GIT_AUTHOR_NAME=fdtest GIT_AUTHOR_EMAIL=fdtest@example.invalid
export GIT_COMMITTER_NAME=fdtest GIT_COMMITTER_EMAIL=fdtest@example.invalid
APP="$SANDBOX/app" WORK="$SANDBOX/work" ORIGIN="$SANDBOX/origin.git"
PORT=$((41000 + RANDOM % 20000))
NAME="fdtest-api-$$"
PASS=0 FAIL=0

cleanup() {
  pm2 kill > /dev/null 2>&1 || true
  rm -rf -- "$SANDBOX"
}
trap cleanup EXIT
case "$PM2_HOME" in "$SANDBOX"/*) ;; *) echo "refusing: PM2_HOME is not the sandbox"; exit 2 ;; esac

ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else bad "$name"; fi; }
eq() { [ "$1" = "$2" ] || { echo "       expected [$2] got [$1]"; return 1; }; }
api() { curl -fsS --max-time 3 "http://127.0.0.1:$PORT/" 2>/dev/null || echo DOWN; }
restarts() { pm2 jlist | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const p=JSON.parse(s).find(x=>x.name===process.argv[1]);console.log(p?p.pm2_env.restart_time:-1)})' "$NAME"; }
current() { cat "$APP/.releases/current" 2>/dev/null || true; }
fd() { bash "$SCRIPT" "$@"; }
# run <cmd...>: capture output in $out and the exit code in $rc, never exit.
run() { set +e; out="$("$@" 2>&1)"; rc=$?; set -e; }

cat > "$FASTDEPLOY_CONF" <<EOF
APP_ROOT="$APP"
KEEP_RELEASES=3
HEALTH_TRIES=4
HEALTH_SETTLE=1
LOCK_WAIT=\${LOCK_WAIT:-60}
COMPONENTS=(api web)
declare -A KIND=([api]=node [web]=static)
declare -A PATHS=([api]="api/* shared/*" [web]="web/*")
ALL_PATHS="deploy/*"
declare -A PM2_NAME=([api]=$NAME)
declare -A HEALTH_URL=([api]=http://127.0.0.1:$PORT/health)
declare -A SITE_URL=()
declare -A INSTALL_FLAGS=()
declare -A INSTALL_ENV=()
hook_env() { echo "\$1 \${TEST_SECRET:-none}" > "\$APP_ROOT/api/env-written"; }
hook_after() { echo after >> "\$APP_ROOT/after.log"; sleep 30 > /dev/null 2>&1 & }
EOF

# --- a tiny two-component app -------------------------------------------------
git init -q --bare -b main "$ORIGIN"
git init -q -b main "$WORK"
cd "$WORK"
mkdir -p api/src web/src/assets
cat > api/src/index.js <<'EOF'
const http = require("http");
const fs = require("fs");
const path = require("path");
const ms = require("ms");
const msVersion = require("ms/package.json").version;
const ver = fs.readFileSync(path.join(__dirname, "version.txt"), "utf8").trim();
if (ver.includes("crash")) { console.error("crashing on purpose"); process.exit(1); }
const port = Number(fs.readFileSync(path.join(__dirname, "..", "port"), "utf8"));
http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(ver.includes("unhealthy") ? 500 : 200); return res.end(ver); }
  res.end(`${ver} ms@${msVersion} ${ms("1h")}`);
}).listen(port, "127.0.0.1");
EOF
cat > api/package.json <<'EOF'
{ "name": "fdtest-api", "version": "1.0.0", "private": true, "dependencies": { "ms": "2.1.3" } }
EOF
printf 'node_modules/\ndist/\nport\nenv-written\n.node_modules.legacy/\n' > .gitignore
(cd api && npm install --package-lock-only --no-audit --no-fund > /dev/null)
setver() { echo "$1" > api/src/version.txt; }
setweb() { rm -f web/src/assets/*; echo "<html>$1<script src=assets/app-$1.js></script></html>" > web/src/index.html; echo "/*$1*/" > "web/src/assets/app-$1.js"; }
commit() { git add -A && git commit -qm "$1" && git push -q origin main && git rev-parse HEAD; }
setver v0; setweb v0
git remote add origin "$ORIGIN"
SHA0="$(commit v0)"

# The runner's part: build the named components of <sha> into a bundle, then
# "rsync" it into the host's incoming folder.
bundle() {
  local sha="$1"; shift
  local b="$APP/.releases/incoming-$sha-$RANDOM" tree="$SANDBOX/build-$RANDOM" c
  git -C "$WORK" worktree add -q --detach "$tree" "$sha"
  mkdir -p "$b"
  for c in "$@"; do mkdir -p "$b/$c"; cp -r "$tree/$c/src" "$b/$c/dist"; done
  git -C "$WORK" worktree remove --force "$tree"
  echo "TEST_SECRET='s3cr3t value'" > "$b/secrets.env"
  mkdir -p "$b/bin" && cp "$SCRIPT" "$b/bin/"
  echo "$b"
}
deploy() { local sha="$1"; shift; local b; b="$(bundle "$sha" "$@")"; fd deploy "$sha" "$b" "$*"; }

# --- the host as the old deploys left it: built in place, real node_modules --
git clone -q "$ORIGIN" "$APP"
echo "$PORT" > "$APP/api/port"
cp -r "$APP/api/src" "$APP/api/dist"
cp -r "$APP/web/src" "$APP/web/dist"
(cd "$APP/api" && npm ci --omit=dev --no-audit --no-fund > /dev/null)
pm2 start "$APP/api/dist/index.js" --name "$NAME" --cwd "$APP/api" > /dev/null
sleep 1
echo "legacy host is up: $(api)"

echo "1. first release replaces the in-place build"
setver v1; setweb v1; SHA1="$(commit v1)"
check "changed with no live release = everything" eq "$(FASTDEPLOY_GIT="$WORK" fd changed "" "$SHA1")" "api web"
check "deploy succeeds" deploy "$SHA1" api web
check "api serves v1" eq "$(api)" "v1 ms@2.1.3 3600000"
check "node_modules is now a link into .deps" test -L "$APP/api/node_modules"
check "the in-place build was adopted as a release" grep -q "^$SHA0 .* adopted ok$" "$APP/.releases/history"
check "web serves v1" grep -q v1 "$APP/web/dist/index.html"
check "chunks of the old in-place build kept for open tabs" test -f "$APP/web/dist/assets/app-v0.js"
check "git checkout is at the release" eq "$(git -C "$APP" rev-parse HEAD)" "$SHA1"
check "current release recorded" eq "$(current)" "$SHA1"
check "hook got the secret from the bundle" eq "$(cat "$APP/api/env-written")" "deploy s3cr3t value"
check "secrets file is not left on the host" bash -c "! find '$APP/.releases' -name secrets.env | grep -q ."
check "the bundle folder is removed" bash -c "! ls -d '$APP'/.releases/incoming-* 2>/dev/null | grep -q ."
check "scripts kept in .releases/bin for manual use" test -f "$APP/.releases/bin/fastdeploy.sh"
check "after-release hook ran" test -f "$APP/after.log"
check "lock is free after the hook left a background process" flock -n "$APP/.releases/.lock" true

echo "1b. the first release can be rolled back to the old in-place build"
check "rollback with no argument" fd rollback
check "api is the old in-place v0" eq "$(api)" "v0 ms@2.1.3 3600000"
check "its node_modules are the moved legacy ones" bash -c "readlink '$APP/api/node_modules' | grep -q 'api-legacy-'"
check "web is v0 again" grep -q v0 "$APP/web/dist/index.html"
check "git checkout is at v0" eq "$(git -C "$APP" rev-parse HEAD)" "$SHA0"
check "deploying v1 again reuses its prepared release" deploy "$SHA1" api web
check "api serves v1 again" eq "$(api)" "v1 ms@2.1.3 3600000"

echo "2. a frontend-only change does not restart the API"
setweb v2; SHA2="$(commit web v2)"
check "changed = web" eq "$(FASTDEPLOY_GIT="$WORK" fd changed "$SHA1" "$SHA2")" "web"
before="$(restarts)"
check "deploy succeeds" deploy "$SHA2" web
check "api not restarted" eq "$(restarts)" "$before"
check "api still v1" eq "$(api)" "v1 ms@2.1.3 3600000"
check "web serves v2" grep -q v2 "$APP/web/dist/index.html"
check "previous release's chunks kept" test -f "$APP/web/dist/assets/app-v1.js"
check "chunks two releases back dropped" test ! -e "$APP/web/dist/assets/app-v0.js"
check "unchanged api build is hard-linked, not copied" eq \
  "$(stat -c %i "$APP/.releases/$SHA1/api/dist/index.js")" "$(stat -c %i "$APP/.releases/$SHA2/api/dist/index.js")"

echo "3. an API change with the same lock file reuses the dependencies"
setver v3; SHA3="$(commit api v3)"
check "changed = api" eq "$(FASTDEPLOY_GIT="$WORK" fd changed "$SHA2" "$SHA3")" "api"
run deploy "$SHA3" api
check "deploy succeeds" eq "$rc" 0
check "dependencies reused" grep -q "reusing" <<< "$out"
check "api serves v3" eq "$(api)" "v3 ms@2.1.3 3600000"
check "one dependency set on disk" eq "$(find "$APP/.deps" -mindepth 1 -maxdepth 1 | wc -l | tr -d " ")" 1

echo "4. a lock file change installs new production dependencies"
(cd api && sed -i 's/"2.1.3"/"2.1.2"/' package.json && npm install --package-lock-only --no-audit --no-fund > /dev/null)
setver v4; SHA4="$(commit api v4-deps)"
run deploy "$SHA4" api
check "deploy succeeds" eq "$rc" 0
check "dependencies installed" grep -q "installing production dependencies" <<< "$out"
check "api runs with the new dependency" eq "$(api)" "v4 ms@2.1.2 3600000"
check "only kept releases' dependencies stay" eq "$(find "$APP/.deps" -mindepth 1 -maxdepth 1 | wc -l | tr -d " ")" 2

echo "5. an unhealthy release is rolled back by itself"
setver v5-unhealthy; SHA5="$(commit api v5)"
run deploy "$SHA5" api
check "deploy fails" test "$rc" -ne 0
check "explains it rolled back" grep -q "is live again" <<< "$out"
check "v4 is live again" eq "$(api)" "v4 ms@2.1.2 3600000"
check "current is v4" eq "$(current)" "$SHA4"
check "git checkout is back at v4" eq "$(git -C "$APP" rev-parse HEAD)" "$SHA4"
check "history marks v5 unhealthy" grep -q "^$SHA5 .* deploy unhealthy$" "$APP/.releases/history"

echo "6. a release that crashes on start is rolled back too"
setver v6-crash; SHA6="$(commit api v6)"
run deploy "$SHA6" api
check "deploy fails" test "$rc" -ne 0
check "v4 is live again" eq "$(api)" "v4 ms@2.1.2 3600000"

echo "7. manual rollback skips releases that were unhealthy"
check "status lists v3 as kept" bash -c "bash '$SCRIPT' status | grep -q '${SHA3:0:12}'"
check "rollback succeeds" fd rollback
check "api is v3 (not v6/v5)" eq "$(api)" "v3 ms@2.1.3 3600000"
check "its dependencies are back" eq "$(readlink "$APP/api/node_modules")" "$APP/.deps/api-$(cat "$APP/.releases/$SHA3/api/deps")/node_modules"
check "git checkout is at v3" eq "$(git -C "$APP" rev-parse HEAD)" "$SHA3"
check "rollback to a named release" fd rollback "${SHA4:0:10}"
check "api is v4" eq "$(api)" "v4 ms@2.1.2 3600000"
check "rollback refuses a non-sha" bash -c "! bash '$SCRIPT' rollback 'x;rm' > /dev/null 2>&1"
check "status names the live release" bash -c "bash '$SCRIPT' status | grep -q 'live release: $SHA4'"

echo "8. an older commit never replaces a newer live release"
before="$(restarts)"
run deploy "$SHA2" web
check "stale deploy exits cleanly" eq "$rc" 0
check "says nothing to do" grep -q "already contains" <<< "$out"
check "nothing restarted" eq "$(restarts)" "$before"
check "api still v4" eq "$(api)" "v4 ms@2.1.2 3600000"

echo "9. refuses a run whose plan is out of date"
setver v7; setweb v7; SHA7="$(commit both v7)"
run deploy "$SHA7" web
check "deploy fails" test "$rc" -ne 0
check "explains api was not built" grep -q "api changed since the live release" <<< "$out"
check "nothing changed live" eq "$(api)" "v4 ms@2.1.2 3600000"
check "its bundle and secrets are gone" bash -c "! ls -d '$APP'/.releases/incoming-* 2>/dev/null | grep -q ."

echo "10. a failed dependency install changes nothing live"
setver v8
node -e 'const f="api/package.json";const p=require("./"+f);p.dependencies["fastdeploy-no-such-package-zz"]="1.0.0";require("fs").writeFileSync(f,JSON.stringify(p))'
SHA8="$(commit api-broken-deps)"
run deploy "$SHA8" api web
check "deploy fails" test "$rc" -ne 0
check "says nothing was changed" grep -q "nothing was changed" <<< "$out"
check "api still v4" eq "$(api)" "v4 ms@2.1.2 3600000"
check "no half-installed dependency folder left" bash -c "! ls -d '$APP'/.deps/*.tmp 2>/dev/null | grep -q ."
git revert --no-edit HEAD > /dev/null && git push -q origin main

echo "11. a second deploy waits for the lock"
setver v9; SHA9="$(commit api v9)"
flock "$APP/.releases/.lock" sleep 4 &
sleep 0.5
export LOCK_WAIT=1; run deploy "$SHA9" api web; unset LOCK_WAIT
check "times out while another holds the lock" test "$rc" -ne 0
wait
check "deploys once the lock is free" deploy "$SHA9" api web
check "api serves v9" eq "$(api)" "v9 ms@2.1.2 3600000"

echo "12. a deploy change rebuilds everything"
mkdir -p deploy && echo x > deploy/x; SHA10="$(commit deploy-change)"
check "changed = all" eq "$(FASTDEPLOY_GIT="$WORK" fd changed "$SHA9" "$SHA10")" "api web"

echo "13. retention"
check "deploys the deploy change" deploy "$SHA10" api web
run deploy "$SHA10" api
check "redeploying the live sha re-checks it" grep -q "already live; checking it again" <<< "$out"
check "and succeeds" eq "$rc" 0
check "at most KEEP_RELEASES releases kept" test "$(find "$APP/.releases" -maxdepth 1 -regextype egrep -regex '.*/[0-9a-f]{40}' | wc -l)" -le 3
check "no stray swap folders" bash -c "! ls -d '$APP'/*/*.fd-next '$APP'/*/*.fd-old 2>/dev/null | grep -q ."

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
