// Generates per-word breakdowns (dictionary form, meaning in this sentence, what the endings add) through Pi into the
// breakdowns table of <data>/llm.sqlite. Resumable: sentences with a row are skipped, and a sentence that fails validation is
// retried on the next run. A1 first, then A2 ... C2, each level in episode and subtitle order. It logs the ChatGPT weekly meter
// but never stops on it; it stops only on a provider refusal, and run.sh resumes it 6 hours later.
// Usage: bun pipeline/breakdown.ts [--data data] [--model openai/gpt-6.2-sol] [--thinking medium] [--fast] [--max-batches N] [--concurrency N]
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseChatgptUsage, type Sentence } from './plan';
import { buildBreakdownPrompt, parseBreakdown, planBreakdown } from './words';

const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const DATA = arg('--data') ?? 'data';
const MODEL = arg('--model') ?? 'openai/gpt-6.2-sol';
const THINKING = arg('--thinking') ?? 'medium';
const FAST = process.argv.includes('--fast'); // OpenAI priority tier via pipeline/fast-tier.ts (about 2x usage); off by default
const MAX_WORDS = 500, MAX_ITEMS = 120; // a 500-word A1/A2 batch took about 13k output tokens and 4.5 minutes
const REFUSAL = /rate.?limit|usage.?limit|credits|quota|billing|payment|\b402\b|\b429\b|overloaded/i;
const concurrency = Math.min(6, Number(arg('--concurrency') ?? 6));
const maxBatches = Number(arg('--max-batches') ?? Infinity);
if (!MODEL.startsWith('openai/')) { console.log(`STOPPED: ${MODEL} is not an openai/* model`); process.exit(1); }

mkdirSync(join(DATA, 'raw'), { recursive: true });
const db = new Database(join(DATA, 'llm.sqlite'));
db.run('PRAGMA journal_mode=WAL'); db.run('PRAGMA busy_timeout=10000');
db.run('CREATE TABLE IF NOT EXISTS breakdowns(id INTEGER PRIMARY KEY, words TEXT NOT NULL, model TEXT NOT NULL, batch TEXT NOT NULL, at TEXT NOT NULL)');
db.run('CREATE TABLE IF NOT EXISTS breakdown_runs(batch TEXT, at TEXT, ok INTEGER, got INTEGER, sent INTEGER, usage REAL, secs INTEGER, tokens TEXT, error TEXT)');
const done = new Set((db.query('SELECT id FROM breakdowns').all() as { id: number }[]).map(r => r.id));
const results = new Map((db.query('SELECT id, level, literal, colloquial FROM results').all() as any[]).map(r => [r.id as number, r]));
const all: Sentence[] = readFileSync(join(DATA, 'sentences.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const batches = planBreakdown(all, results, done, { maxWords: MAX_WORDS, maxItems: MAX_ITEMS });
console.log(`${new Date().toISOString()} breakdown model=${MODEL} thinking=${THINKING} fast=${FAST} concurrency=${concurrency} pending sentences ${batches.reduce((n, b) => n + b.items.length, 0)} in ${batches.length} batches`);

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
// Informational only: an unreadable meter logs null.
async function meter(): Promise<number | null> {
  try { return await chatgptUsage(); } catch (e) { console.log(`ChatGPT meter unreadable: ${String(e).slice(0, 200)}`); return null; }
}

async function runPi(prompt: string): Promise<{ text: string; provider?: string; tokens?: any; error?: string }> {
  const proc = Bun.spawn(['pi', '-p', '--model', MODEL, '--thinking', THINKING, '--mode', 'json', '--no-tools', '--no-skills', '--no-context-files', '--no-mcp', '--no-prompt-templates', '--no-session',
    ...(FAST ? ['-e', join(import.meta.dir, 'fast-tier.ts')] : []),
    '--system-prompt', 'You are a precise Turkish teacher writing word cards. Output only JSON.'], { stdin: new TextEncoder().encode(prompt), stdout: 'pipe', stderr: 'pipe', cwd: '/tmp' });
  const timer = setTimeout(() => proc.kill(), 20 * 60 * 1000);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited; clearTimeout(timer);
  let text = '', error: string | undefined, tokens: any, provider: string | undefined;
  for (const line of out.split('\n')) {
    if (!line.startsWith('{"type":"message_end"')) continue;
    const m = JSON.parse(line).message;
    if (m?.role !== 'assistant') continue;
    text = (m.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('');
    provider = m.provider;
    if (m.errorMessage) error = m.errorMessage;
    if (m.usage) tokens = { in: m.usage.input, out: m.usage.output, cr: m.usage.cacheRead, cw: m.usage.cacheWrite };
  }
  if (!text && !error) error = `no output (exit ${proc.exitCode}): ${err.slice(-300)}`;
  return { text, provider, tokens, error };
}

if (batches.length) {
  console.log(`ChatGPT weekly usage ${await meter()}`);
  // One tiny call: checks that the openai/* id really reached the ChatGPT-login provider (not OpenRouter), and for a refusal.
  const probe = await runPi('Reply with []');
  if (probe.provider !== 'openai') { console.log(`STOPPED before start: provider is ${probe.provider ?? 'unknown'}, not openai ${probe.error ?? ''}`); process.exit(1); }
  if (probe.error && REFUSAL.test(probe.error)) { console.log(`STOPPED before start: provider refused: ${probe.error.slice(0, 200)}`); process.exit(0); }
}

const insert = db.prepare('INSERT OR REPLACE INTO breakdowns VALUES (?,?,?,?,?)');
let next = 0, started = 0, stop = '';

async function worker() {
  while (!stop && next < batches.length && started < maxBatches) {
    const b = batches[next++]; started++;
    const t0 = Date.now();
    const r = await runPi(buildBreakdownPrompt(b.items));
    writeFileSync(join(DATA, 'raw', `${b.name}.txt`), r.text);
    let got = 0, error = r.error ?? '';
    if (r.provider && r.provider !== 'openai') { error = `wrong provider ${r.provider}`; stop = error; }
    if (!error) {
      try {
        const rows = parseBreakdown(r.text, b.items);
        const at = new Date().toISOString();
        db.transaction(() => { for (const x of rows) insert.run(x.id, JSON.stringify(x.words), MODEL, b.name, at); })();
        got = rows.length;
      } catch (e) { error = String(e).slice(0, 300); }
    }
    const secs = Math.round((Date.now() - t0) / 1000);
    const usage = await meter();
    db.run('INSERT INTO breakdown_runs VALUES (?,?,?,?,?,?,?,?,?)', [b.name, new Date().toISOString(), error ? 0 : 1, got, b.items.length, usage, secs, JSON.stringify(r.tokens ?? null), error || null]);
    console.log(`${b.name} ${got}/${b.items.length} ${secs}s usage=${usage} model=${MODEL} provider=${r.provider} tokens=${JSON.stringify(r.tokens ?? null)}${error ? ' ERROR ' + error.slice(0, 200) : ''}`);
    if (REFUSAL.test(error)) stop = `provider refused: ${error.slice(0, 200)}`;
  }
}
await Promise.all(Array.from({ length: concurrency }, worker));
const total = (db.query('SELECT COUNT(*) n FROM breakdowns').get() as { n: number }).n;
console.log(stop ? `STOPPED: ${stop}` : 'finished', `breakdowns=${total}`);
