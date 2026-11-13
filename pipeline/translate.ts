// Translates and levels sentences through Pi, checkpointing to data/llm.sqlite.
// Resumable: never-translated sentences go first, then (with --keep-models) rows from any other model are redone.
// Stops at the weekly meter: 97% of ChatGPT's for openai/* models, 70% of Claude's for claude-code/* models.
// Usage: bun pipeline/translate.ts [--model openai/gpt-6.1-sol] [--thinking medium] [--fast] [--keep-models a,b]
//          [--episodes 1,2] [--max-batches N] [--concurrency N]
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseResult, buildPrompt } from './llm';
import { planBatches, parseChatgptUsage, type Sentence } from './plan';

const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const MODEL = arg('--model') ?? 'openai/gpt-6.1-sol';
const THINKING = arg('--thinking') ?? 'medium';
const FAST = process.argv.includes('--fast'); // OpenAI priority tier via pipeline/fast-tier.ts (about 2x plan usage)
const OPENAI = MODEL.startsWith('openai/');
const BATCH = 120;
// ChatGPT: Hanif allows the whole week, but stop below 100% so nothing bills the account's paid credits
// (6 batches in flight can overshoot by about a point). run.sh resumes after the weekly reset.
const USAGE_STOP = OPENAI ? 0.97 : 0.70;
// Sol runs have no claude child process (about 200 MB per Pi run instead of much more), so they can run 6 at a time.
const maxConcurrency = OPENAI ? 6 : 3;
const concurrency = Math.min(maxConcurrency, Number(arg('--concurrency') ?? maxConcurrency));
const maxBatches = Number(arg('--max-batches') ?? Infinity);
const onlyEps = arg('--episodes')?.split(',').map(Number);
const keepModels = arg('--keep-models')?.split(',').map(s => s.trim()).filter(Boolean);

mkdirSync('data/raw', { recursive: true });
const db = new Database('data/llm.sqlite');
db.run('PRAGMA journal_mode=WAL'); db.run('PRAGMA busy_timeout=10000');
db.run(`CREATE TABLE IF NOT EXISTS results(id INTEGER PRIMARY KEY, level TEXT NOT NULL, type TEXT NOT NULL, literal TEXT NOT NULL, colloquial TEXT NOT NULL, model TEXT NOT NULL, batch TEXT NOT NULL, at TEXT NOT NULL)`);
db.run(`CREATE TABLE IF NOT EXISTS runs(batch TEXT, at TEXT, ok INTEGER, got INTEGER, sent INTEGER, usage REAL, error TEXT)`);
const done = new Map((db.query('SELECT id, model FROM results').all() as { id: number; model: string }[]).map(r => [r.id, r.model]));

const all: Sentence[] = readFileSync('data/sentences.jsonl', 'utf8').trim().split('\n').map(l => JSON.parse(l));
const en: Record<string, [number, number, string][]> = JSON.parse(readFileSync('data/en-cues.json', 'utf8'));
const batches = planBatches(all, done, en, { size: BATCH, keepModels, episodes: onlyEps });
const redo = batches.filter(b => /-r\d/.test(b.name)).length;
console.log(`${new Date().toISOString()} model=${MODEL} thinking=${THINKING} fast=${FAST} concurrency=${concurrency} pending sentences ${batches.reduce((n, b) => n + b.items.length, 0)} in ${batches.length} batches (${batches.length - redo} new, ${redo} redo)`);

// ChatGPT weekly meter for Pi's openai-codex login (same ChatGPT account as the openai provider). Never logs the token.
async function chatgptUsage(): Promise<number> {
  const tok = Bun.spawnSync(['pi', 'auth', 'print-bearer-token', '--provider', 'openai-codex', '--min-expiry', '10m'], { stdout: 'pipe', stderr: 'pipe', cwd: '/tmp' });
  if (tok.exitCode !== 0) throw new Error(`pi auth print-bearer-token failed (exit ${tok.exitCode})`);
  const accountId = JSON.parse(readFileSync(join(homedir(), '.pi/agent/auth.json'), 'utf8'))['openai-codex']?.accountId;
  if (!accountId) throw new Error('no openai-codex.accountId in auth.json');
  const res = await fetch('https://chatgpt.com/backend-api/wham/usage', {
    headers: { Authorization: `Bearer ${tok.stdout.toString().trim()}`, 'ChatGPT-Account-Id': accountId, 'User-Agent': 'codex_cli_rs' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`ChatGPT usage HTTP ${res.status}`);
  return parseChatgptUsage(await res.json());
}
// Fails closed: an unreadable meter counts as a stop, so a long run can't silently spend paid credits.
async function meter(): Promise<number> {
  try { return await chatgptUsage(); } catch { await Bun.sleep(5000); return chatgptUsage(); }
}

if (batches.length) {
  if (OPENAI) {
    const u = await meter().catch(e => { console.log(`STOPPED before start: ${String(e).slice(0, 200)}`); process.exit(1); });
    console.log(`ChatGPT weekly usage ${u}`);
    if (u >= USAGE_STOP) { console.log(`STOPPED before start: ChatGPT weekly usage ${u} >= ${USAGE_STOP}`); process.exit(0); }
  }
  // One tiny call: checks Claude's meter, and that an openai/* id really reached the ChatGPT-plan provider (not OpenRouter).
  const probe = await runPi('Reply with []');
  if (OPENAI && probe.provider !== 'openai') { console.log(`STOPPED before start: provider is ${probe.provider ?? 'unknown'}, not openai ${probe.error ?? ''}`); process.exit(1); }
  if (probe.usage != null && probe.usage >= USAGE_STOP) { console.log(`STOPPED before start: weekly usage ${probe.usage} >= ${USAGE_STOP}`); process.exit(0); }
}

const insert = db.prepare('INSERT OR REPLACE INTO results VALUES (?,?,?,?,?,?,?,?)');
let next = 0, started = 0, stop = '';

async function runPi(prompt: string): Promise<{ text: string; usage: number | null; provider?: string; tokens?: any; error?: string }> {
  const proc = Bun.spawn(['pi', '-p', '--model', MODEL, '--thinking', THINKING, '--mode', 'json', '--no-tools', '--no-skills', '--no-context-files', '--no-mcp', '--no-prompt-templates', '--no-session',
    ...(FAST ? ['-e', join(import.meta.dir, 'fast-tier.ts')] : []),
    '--system-prompt', 'You are a precise Turkish-English translator and CEFR rater. Output only JSON.'], { stdin: new TextEncoder().encode(prompt), stdout: 'pipe', stderr: 'pipe', cwd: '/tmp' });
  const timer = setTimeout(() => proc.kill(), 15 * 60 * 1000);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited; clearTimeout(timer);
  let text = '', usage: number | null = null, error: string | undefined, tokens: any, provider: string | undefined;
  for (const line of out.split('\n')) {
    if (!line.startsWith('{"type":"message_end"')) continue;
    const m = JSON.parse(line).message;
    if (m?.role !== 'assistant') continue;
    text = (m.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('');
    provider = m.provider;
    if (m.errorMessage) error = m.errorMessage;
    if (m.usage) tokens = { in: m.usage.input, out: m.usage.output, cr: m.usage.cacheRead, cw: m.usage.cacheWrite };
    for (const d of m.diagnostics ?? []) if (d.type === 'claude-code.rate-limit') usage = d.details?.unifiedWindows?.seven_day?.utilization ?? usage;
  }
  if (!text && !error) error = `no output (exit ${proc.exitCode}): ${err.slice(-300)}`;
  return { text, usage, provider, tokens, error };
}

async function worker() {
  while (!stop && next < batches.length && started < maxBatches) {
    const b = batches[next++]; started++;
    const t0 = Date.now();
    const r = await runPi(buildPrompt(b.items));
    writeFileSync(`data/raw/${b.name}.txt`, r.text);
    let got = 0, error = r.error ?? '';
    if (OPENAI && r.provider && r.provider !== 'openai') { error = `wrong provider ${r.provider}`; stop = error; }
    if (!error) {
      try {
        const results = parseResult(r.text, b.items);
        const at = new Date().toISOString();
        db.transaction(() => { for (const x of results) insert.run(x.id, x.level, x.type, x.literal, x.colloquial, MODEL, b.name, at); })();
        got = results.length;
      } catch (e) { error = String(e).slice(0, 300); }
    }
    const secs = ((Date.now() - t0) / 1000).toFixed(0);
    if (OPENAI && !stop) r.usage = await meter().catch(e => { stop = `ChatGPT meter unreadable: ${String(e).slice(0, 200)}`; return null; });
    db.run('INSERT INTO runs VALUES (?,?,?,?,?,?,?)', [b.name, new Date().toISOString(), error ? 0 : 1, got, b.items.length, r.usage, error || null]);
    console.log(`${b.name} ${got}/${b.items.length} ${secs}s usage=${r.usage} model=${MODEL} provider=${r.provider} tokens=${JSON.stringify(r.tokens ?? null)}${error ? ' ERROR ' + error.slice(0, 200) : ''}`);
    if (r.usage != null && r.usage >= USAGE_STOP) stop = `weekly usage ${r.usage} >= ${USAGE_STOP} after ${b.name}`;
    if (/rate.?limit|usage credits|429|overloaded/i.test(error)) stop = `provider refused: ${error.slice(0, 200)}`;
  }
}
await Promise.all(Array.from({ length: concurrency }, worker));
const total = (db.query('SELECT COUNT(*) n FROM results').get() as { n: number }).n;
console.log(stop ? `STOPPED: ${stop}` : 'finished', `results=${total}`);
