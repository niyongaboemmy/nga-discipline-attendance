#!/usr/bin/env bash
# How the GitHub runner installs and builds each component of
# nga-discipline-attendance (deploy.yml's build job). Output: <component>/dist,
# which fastdeploy.sh puts live on the host.
#
#   deploy/build.sh install   <component>
#   deploy/build.sh build     <component>    SKIP_TYPECHECK=true for a hotfix
#   deploy/build.sh typecheck <component>
set -Eeuo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
step="${1:?install|build|typecheck}" c="${2:?component}"

client_env() {
  # Public build-time values (they end up in the JavaScript anyway).
  cat > client/.env <<ENV
VITE_MIS_LOGIN_URL=https://mis.amashuri.com/login
VITE_MIS_HOME_URL=https://mis.amashuri.com
VITE_TASKMENTOR_HOME_URL=https://taskmentor.amashuri.com
VITE_SSO_CLIENT_ID=discipline_attendance
VITE_API_BASE_URL=/api
ENV
}

case "$step:$c" in
  install:server|install:client) (cd "$c" && npm ci --no-audit --no-fund) ;;

  build:server) (cd server && npm run build) ;;
  build:client)
    client_env
    cd client
    export NODE_OPTIONS="--max-old-space-size=6144"
    # The type check and the bundle are independent: run them side by side
    # (package.json's build runs them one after the other). A hotfix ships
    # without waiting for the type check; deploy.yml runs it separately.
    tc=""
    if [ "${SKIP_TYPECHECK:-false}" != true ]; then npx tsc -b & tc=$!; fi
    npx vite build
    if [ -n "$tc" ]; then wait "$tc" || { echo "::error::client type check failed"; exit 1; }; fi
    ;;

  typecheck:client) cd client && npx tsc -b ;;
  typecheck:*) echo "$c: its build is its type check" ;;
  *) echo "unknown: $step $c" >&2; exit 2 ;;
esac
