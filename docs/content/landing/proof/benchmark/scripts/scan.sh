#!/usr/bin/env bash
# Usage: scan.sh <owner/repo>... Installs deps (--ignore-scripts) with the repo's manager, runs vite-doctor@latest --format json, removes node_modules.
set -u
B=${BENCH_DIR:-$(cd "$(dirname "$0")/.." && pwd)}
export npm_config_cache=$B/.npm-cache YARN_CACHE_FOLDER=$B/.yarn-cache COREPACK_HOME=$B/.corepack \
  npm_config_store_dir=$B/.pnpm-store BUN_INSTALL_CACHE_DIR=$B/.bun-cache COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
  CI=1 AI_AGENT=0 NUXT_TELEMETRY_DISABLED=1
LOG=$B/results/_scanlog.jsonl
for r in "$@"; do
  d=$B/repos/${r/\//__}
  out=$B/results/${r/\//__}.json
  cd "$d" || continue
  pm=npm; [ -f pnpm-lock.yaml ] && pm=pnpm; [ -f yarn.lock ] && pm=yarn; { [ -f bun.lock ] || [ -f bun.lockb ]; } && pm=bun
  [ "$r" = marcus-universe/SoundNinja ] && pm=pnpm
  t0=$(date +%s)
  case $pm in
    pnpm) heavy pnpm install --ignore-scripts --frozen-lockfile > $B/results/_logs/${r/\//__}.install.log 2>&1 || heavy pnpm install --ignore-scripts --no-frozen-lockfile >> $B/results/_logs/${r/\//__}.install.log 2>&1 ;;
    yarn) heavy yarn install --ignore-scripts --frozen-lockfile --non-interactive > $B/results/_logs/${r/\//__}.install.log 2>&1 || heavy yarn install --mode=skip-build > $B/results/_logs/${r/\//__}.install.log 2>&1 ;;
    bun) heavy npx -y bun@1.3 install --ignore-scripts --frozen-lockfile > $B/results/_logs/${r/\//__}.install.log 2>&1 || heavy npx -y bun@1.3 install --ignore-scripts >> $B/results/_logs/${r/\//__}.install.log 2>&1 ;;
    npm) heavy npm ci --ignore-scripts --no-audit --no-fund > $B/results/_logs/${r/\//__}.install.log 2>&1 || heavy npm install --ignore-scripts --no-audit --no-fund --legacy-peer-deps >> $B/results/_logs/${r/\//__}.install.log 2>&1 ;;
  esac
  ist=$?
  t1=$(date +%s)
  heavy npx -y vite-doctor@0.3.1 . --format json > "$out" 2> $B/results/_logs/${r/\//__}.doctor.err
  dst=$?
  t2=$(date +%s)
  echo "{\"repo\":\"$r\",\"pm\":\"$pm\",\"installExit\":$ist,\"installSec\":$((t1-t0)),\"doctorExit\":$dst,\"doctorSec\":$((t2-t1))}" >> $LOG
  find . -name node_modules -type d -prune -exec rm -rf {} + 2>/dev/null
done
