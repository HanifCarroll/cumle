// Translates and levels sentences with Claude Haiku through Pi, checkpointing to data/llm.sqlite.
// Resumable: only sentences without a stored result are sent. Stops when weekly usage passes the limit.
// Usage: bun pipeline/translate.ts [--model <pi model>] [--thinking low] [--episodes 1,2] [--max-batches N] [--concurrency 3]
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseResult, buildPrompt, type Item } from './llm';

const arg0 = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const MODEL = arg0('--model') ?? 'claude-code/claude-haiku-5-5';
const THINKING = arg0('--thinking') ?? 'low';
const BATCH = 120;
const USAGE_STOP = 0.70;
const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const concurrency = Math.min(3, Number(arg('--concurrency') ?? 3));
const maxBatches = Number(arg('--max-batches') ?? Infinity);
const onlyEps = arg('--episodes')?.split(',').map(Number);

mkdirSync('data/raw', { recursive: true });
const db = new Database('data/llm.sqlite');
db.run('PRAGMA journal_mode=WAL'); db.run('PRAGMA busy_timeout=10000');
db.run(`CREATE TABLE IF NOT EXISTS results(id INTEGER PRIMARY KEY, level TEXT NOT NULL, type TEXT NOT NULL, literal TEXT NOT NULL, colloquial TEXT NOT NULL, model TEXT NOT NULL, batch TEXT NOT NULL, at TEXT NOT NULL)`);
db.run(`CREATE TABLE IF NOT EXISTS runs(batch TEXT, at TEXT, ok INTEGER, got INTEGER, sent INTEGER, usage REAL, error TEXT)`);
const done = new Set((db.query('SELECT id FROM results').all() as { id: number }[]).map(r => r.id));

type S = { id: number; tr: string; occ: [number, number, number][] };
const all: S[] = readFileSync('data/sentences.jsonl', 'utf8').trim().split('\n').map(l => JSON.parse(l));
const en: Record<string, [number, number, string][]> = JSON.parse(readFileSync('data/en-cues.json', 'utf8'));

// Each sentence belongs to the episode where it first appears; batches follow subtitle order.
const byEp = new Map<number, (S & { at: number })[]>();
for (const s of all) {
  if (done.has(s.id)) continue;
  const [ep, at] = s.occ[0];
  if (onlyEps && !onlyEps.includes(ep)) continue;
  (byEp.get(ep) ?? byEp.set(ep, []).get(ep)!).push({ ...s, at });
}
const batches: { name: string; items: Item[] }[] = [];
for (const ep of [...byEp.keys()].sort((a, b) => a - b)) {
  const list = byEp.get(ep)!.sort((a, b) => a.at - b.at);
  for (let i = 0; i < list.length; i += BATCH) {
    const items = list.slice(i, i + BATCH).map((s, j) => {
      const [, start, end] = s.occ[0];
      const ctx = (en[ep] ?? []).filter(c => c[1] > start - 1500 && c[0] < end + 1500).map(c => c[2]).join(' / ');
      return { n: j + 1, id: s.id, tr: s.tr, en: ctx || undefined };
    });
    batches.push({ name: `ep${String(ep).padStart(3, '0')}-${i / BATCH + 1}-${items[0].id}`, items });
  }
}
console.log(`pending sentences ${batches.reduce((n, b) => n + b.items.length, 0)} in ${batches.length} batches`);

// Check the weekly meter with one tiny call before spending a full batch (matters when resuming after a stop).
if (batches.length) {
  const probe = await runPi('Reply with []');
  if (probe.usage != null && probe.usage >= USAGE_STOP) { console.log(`STOPPED before start: weekly usage ${probe.usage} >= ${USAGE_STOP}`); process.exit(0); }
}

const insert = db.prepare('INSERT OR REPLACE INTO results VALUES (?,?,?,?,?,?,?,?)');
let next = 0, started = 0, stop = '';

async function runPi(prompt: string): Promise<{ text: string; usage: number | null; tokens?: any; error?: string }> {
  const proc = Bun.spawn(['pi', '-p', '--model', MODEL, '--thinking', THINKING, '--mode', 'json', '--no-tools', '--no-skills', '--no-context-files', '--no-mcp', '--no-prompt-templates', '--no-session',
    '--system-prompt', 'You are a precise Turkish-English translator and CEFR rater. Output only JSON.'], { stdin: new TextEncoder().encode(prompt), stdout: 'pipe', stderr: 'pipe', cwd: '/tmp' });
  const timer = setTimeout(() => proc.kill(), 15 * 60 * 1000);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited; clearTimeout(timer);
  let text = '', usage: number | null = null, error: string | undefined, tokens: any;
  for (const line of out.split('\n')) {
    if (!line.startsWith('{"type":"message_end"')) continue;
    const m = JSON.parse(line).message;
    if (m?.role !== 'assistant') continue;
    text = (m.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('');
    if (m.errorMessage) error = m.errorMessage;
    if (m.usage) tokens = { in: m.usage.input, out: m.usage.output, cr: m.usage.cacheRead, cw: m.usage.cacheWrite };
    for (const d of m.diagnostics ?? []) if (d.type === 'claude-code.rate-limit') usage = d.details?.unifiedWindows?.seven_day?.utilization ?? usage;
  }
  if (!text && !error) error = `no output (exit ${proc.exitCode}): ${err.slice(-300)}`;
  return { text, usage, tokens, error };
}

async function worker() {
  while (!stop && next < batches.length && started < maxBatches) {
    const b = batches[next++]; started++;
    const t0 = Date.now();
    const r = await runPi(buildPrompt(b.items));
    writeFileSync(`data/raw/${b.name}.txt`, r.text);
    let got = 0, error = r.error ?? '';
    if (!error) {
      try {
        const results = parseResult(r.text, b.items);
        const at = new Date().toISOString();
        db.transaction(() => { for (const x of results) insert.run(x.id, x.level, x.type, x.literal, x.colloquial, MODEL, b.name, at); })();
        got = results.length;
      } catch (e) { error = String(e).slice(0, 300); }
    }
    db.run('INSERT INTO runs VALUES (?,?,?,?,?,?,?)', [b.name, new Date().toISOString(), error ? 0 : 1, got, b.items.length, r.usage, error || null]);
    console.log(`${b.name} ${got}/${b.items.length} ${((Date.now() - t0) / 1000).toFixed(0)}s usage=${r.usage} model=${MODEL} tokens=${JSON.stringify(r.tokens ?? null)}${error ? ' ERROR ' + error.slice(0, 200) : ''}`);
    if (r.usage != null && r.usage >= USAGE_STOP) stop = `weekly usage ${r.usage} >= ${USAGE_STOP} after ${b.name}`;
    if (/rate.?limit|usage credits|429|overloaded/i.test(error)) stop = `provider refused: ${error.slice(0, 200)}`;
  }
}
await Promise.all(Array.from({ length: concurrency }, worker));
const total = (db.query('SELECT COUNT(*) n FROM results').get() as { n: number }).n;
console.log(stop ? `STOPPED: ${stop}` : 'finished', `results=${total}`);
