"""For every NUXT0108 (app code imported into server) finding, check whether the imported app file
uses anything that would actually break in Nitro: Vue/Nuxt composables, #app/#imports, vue imports,
browser globals. Prints one line per finding. python3 -I scripts/nuxt0108_scan.py <benchmark dir>"""
import json, os, re, sys, glob
B = sys.argv[1]
risky = re.compile(r"\b(window|document|localStorage|sessionStorage|navigator)\b|from ['\"](vue|#app|#imports|nuxt/app|pinia)['\"]|\b(useState|useNuxtApp|useRuntimeConfig|useRoute|useRouter|useFetch|useAsyncData|useCookie|useI18n|ref|computed|reactive|defineStore|navigateTo)\(")
for f in sorted(glob.glob(os.path.join(B, 'results', '*__*.json'))):
    key = os.path.basename(f)[:-5]
    for d in json.load(open(f))['diagnostics']:
        if d['code'] != 'NUXT0108': continue
        m = re.search(r'resolves to (\S+?),', d['message'])
        tgt = m.group(1) if m else None
        hits = []
        for ext in ('', '.ts', '.js', '.mjs', '/index.ts', '.vue'):
            p = os.path.join(B, 'repos', key, (tgt or '') + ext)
            if tgt and os.path.isfile(p):
                for n, l in enumerate(open(p, errors='replace'), 1):
                    if l.lstrip().startswith(('//', '*', '/*')): continue
                    if risky.search(l): hits.append(f"{n}:{l.strip()[:90]}")
                break
        else:
            hits = ['TARGET NOT FOUND']
        print(f"{key}\t{d['location']['path']}:{d['location']['line']}\t{tgt}\t{len(hits)}\t{' | '.join(hits[:2])}")
