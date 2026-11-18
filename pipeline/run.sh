#!/bin/bash
# Pro LaunchAgent com.hanif.cumle-sync (every 6 h): finish any pending translation, then upload changed rows.
# translate.ts (GPT-6.1 Sol, medium, fast tier) translates never-translated sentences first, then redoes rows from
# models outside KEEP; it logs the ChatGPT weekly meter but stops only on a provider refusal, so this resumes it later. export.ts keeps under 40k D1 rows a day.
# Translation runs in the foreground: launchd kills a backgrounded child when this script exits (no AbandonProcessGroup),
# and an export opening llm.sqlite while translate starts made translate fail with SQLITE_BUSY_RECOVERY.
set -euo pipefail
export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin"
cd "$(dirname "$0")/.."
KEEP="openai/gpt-6.1-sol,openai-codex/gpt-6.1-sol"
echo "== $(date -Iseconds)"
if ! pgrep -f "bun pipeline/translate.ts" >/dev/null; then
  pending=$(bun -e "import {Database} from 'bun:sqlite';const keep='$KEEP'.split(',');const d=new Database('data/llm.sqlite');const m=new Map(d.query('select id, model from results').all().map(r=>[r.id,r.model]));const ids=require('fs').readFileSync('data/sentences.jsonl','utf8').trim().split('\n').map(l=>JSON.parse(l).id);console.log(ids.filter(i=>!keep.includes(m.get(i))).length)")
  if [ "$pending" -gt 0 ]; then
    echo "translating ($pending pending)"
    rc=0
    caffeinate -i bun pipeline/translate.ts --model openai/gpt-6.1-sol --thinking medium --fast --keep-models "$KEEP" >> data/translate.log 2>&1 || rc=$?
    echo "translate exited $rc"
  fi
fi
bun pipeline/export.ts --apply
