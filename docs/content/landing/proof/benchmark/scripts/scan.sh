#!/usr/bin/env bash
# Usage: scan.sh <owner/repo>... Scans disposable pinned checkouts with vite-doctor@0.3.1.
set -u
B=$(cd "${BENCH_DIR:-$(dirname "$0")/..}" && pwd) || exit 1
mkdir -p "$B/results/_logs" || exit 1
export npm_config_cache=$B/.npm-cache YARN_CACHE_FOLDER=$B/.yarn-cache COREPACK_HOME=$B/.corepack \
  npm_config_store_dir=$B/.pnpm-store BUN_INSTALL_CACHE_DIR=$B/.bun-cache COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
  CI=1 AI_AGENT=0 NUXT_TELEMETRY_DISABLED=1
LOG=$B/results/_scanlog.jsonl
install_yarn() {
  local version
  version=$(yarn --version) || return
  case $version in
    1.*) yarn install --frozen-lockfile --ignore-scripts --non-interactive ||
         yarn install --ignore-scripts --non-interactive ;;
    *) yarn install --immutable --mode=skip-build ||
       yarn install --no-immutable --mode=skip-build ;;
  esac
}
for r in "$@"; do
  d=$B/repos/${r/\//__}
  out=$B/results/${r/\//__}.json
  cd "$d" || exit 1
  install_log=$B/results/_logs/${r/\//__}.install.log
  pm=npm; [ -f pnpm-lock.yaml ] && pm=pnpm; [ -f yarn.lock ] && pm=yarn; { [ -f bun.lock ] || [ -f bun.lockb ]; } && pm=bun
  [ "$r" = marcus-universe/SoundNinja ] && pm=pnpm
  t0=$(date +%s)
  case $pm in
    pnpm) pnpm install --ignore-scripts --frozen-lockfile > "$install_log" 2>&1 || pnpm install --ignore-scripts --no-frozen-lockfile >> "$install_log" 2>&1 ;;
    yarn) install_yarn > "$install_log" 2>&1 ;;
    bun) npx -y bun@1.3 install --ignore-scripts --frozen-lockfile > "$install_log" 2>&1 || npx -y bun@1.3 install --ignore-scripts >> "$install_log" 2>&1 ;;
    npm) npm ci --ignore-scripts --no-audit --no-fund > "$install_log" 2>&1 || npm install --ignore-scripts --no-audit --no-fund --legacy-peer-deps >> "$install_log" 2>&1 ;;
  esac
  ist=$?
  t1=$(date +%s)
  npx -y vite-doctor@0.3.1 . --format json > "$out" 2> "$B/results/_logs/${r/\//__}.doctor.err"
  dst=$?
  t2=$(date +%s)
  echo "{\"repo\":\"$r\",\"pm\":\"$pm\",\"installExit\":$ist,\"installSec\":$((t1-t0)),\"doctorExit\":$dst,\"doctorSec\":$((t2-t1))}" >> "$LOG"
  find . -name node_modules -type d -prune -exec rm -rf {} + 2>/dev/null
done
