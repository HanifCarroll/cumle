#!/bin/bash
# Pro LaunchAgent com.hanif.cumle-sync (every 6 h): finish any pending translation, upload changed rows, then generate and
# upload word breakdowns (breakdown.ts on GPT-6.2 Sol, normal tier, resumable, A1 first; most of a day per run).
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
# breakdown.ts also takes data/breakdown.lock; this pgrep guard covers a generator started before the lock existed.
# Exit 75 is a provider refusal (quota, credits), which the next run resumes; any other nonzero exit is a broken run. The
# checkpointed rows upload either way, then this script exits with the generator's status so launchd shows the failure.
bd=0
if ! pgrep -f "pipeline/breakdown.ts" >/dev/null; then
  caffeinate -i bun pipeline/breakdown.ts --model openai/gpt-6.2-sol --thinking medium >> data/breakdown.log 2>&1 || bd=$?
  echo "breakdown exited $bd"
fi
bun pipeline/export-breakdown.ts --apply
if [ "$bd" -ne 0 ] && [ "$bd" -ne 75 ]; then exit "$bd"; fi
