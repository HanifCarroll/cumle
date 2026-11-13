#!/bin/bash
# Pro LaunchAgent com.hanif.cumle-sync (every 6 h): resume translation if it isn't running, then upload changed rows.
# translate.ts exits at once when weekly Claude usage is >= 70%; export.ts keeps under 40k D1 rows a day.
set -euo pipefail
export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin"
cd "$(dirname "$0")/.."
echo "== $(date -Iseconds)"
if ! pgrep -f "bun pipeline/translate.ts" >/dev/null; then
  pending=$(bun -e "import {Database} from 'bun:sqlite';const d=new Database('data/llm.sqlite');const n=d.query('select count(*) n from results').get().n;const t=require('fs').readFileSync('data/sentences.jsonl','utf8').trim().split('\n').length;console.log(t-n)")
  if [ "$pending" -gt 0 ]; then
    nohup caffeinate -i bun pipeline/translate.ts >> data/translate.log 2>&1 &
    echo "started translate ($pending pending)"
  fi
fi
bun pipeline/export.ts --apply
