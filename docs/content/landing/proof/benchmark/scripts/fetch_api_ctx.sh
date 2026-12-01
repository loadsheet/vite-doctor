#!/usr/bin/env bash
# Fetch sampled files + package.json + nuxt.config.* at the scanned SHA into work/api-raw/<repo>/ (raw.githubusercontent, no API calls).
# usage: scripts/fetch_api_ctx.sh <benchmark dir>
set -u
B=$1; OUT="$B/work/api-raw"; mkdir -p "$OUT"
python3 -I -c "
import json,sys
d=json.load(open(sys.argv[1]+'/results/sample-api.json'))
for x in d['items']: print(x['repo'], x['path'])
seen=set()
for x in d['items']:
  if x['repo'] in seen: continue
  seen.add(x['repo'])
  for p in ['package.json','nuxt.config.ts','nuxt.config.js','nuxt.config.mjs']: print(x['repo'], p)
" "$B" | while read -r key path; do
  repo=${key/__//}
  sha=$(awk -v r="$repo" '$1==r{print $2}' "$B/results/repos.tsv")
  dest="$OUT/$key/$path"; mkdir -p "$(dirname "$dest")"
  [ -s "$dest" ] && continue
  enc=$(python3 -I -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))' "$path")
  curl -sf "https://raw.githubusercontent.com/$repo/$sha/$enc" -o "$dest" || rm -f "$dest"
done
