// Generates per-word breakdowns (dictionary form, meaning in this sentence, what the endings add) through Pi into the
// breakdowns table of <data>/llm.sqlite. Resumable: sentences with a row are skipped, and a sentence that fails validation is
// retried on the next run, up to 3 failed attempts (then skipped until --retry-exhausted). A1 first, then A2 ... C2, each level
// in episode and subtitle order. One generator per data directory (<data>/breakdown.lock).
// It logs the ChatGPT weekly meter but never stops on it. Transient errors (overloaded, 5xx, timeouts, network) retry the batch
// 3 times with backoff, then the batch is logged as failed and the run moves on.
// Exit codes: 0 finished or nothing to do; 75 stopped on a provider refusal (quota, credits, rate limit; the next run resumes);
// 1 broken (failed probe, wrong provider, unexpected error).
// Usage: bun pipeline/breakdown.ts [--data data] [--model openai/gpt-6.2-sol] [--thinking medium] [--fast] [--max-batches N]
//          [--concurrency N] [--retry-exhausted] [--max-items N]
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { clearExhausted, EMPTY_REPLY, errorKind, EXIT_REFUSED, exhaustedIds, initAttempts, MAX_ATTEMPTS, recordFailures, releaseLock, takeLock } from './breakdown-state';
import { parseChatgptUsage, type Sentence } from './plan';
import { buildBreakdownPrompt, planBreakdown, validateBreakdown, type BdBatch } from './words';

export type PiResult = { text: string; provider?: string; tokens?: any; error?: string };
export type RunOpts = {
  data: string; model: string; maxBatches?: number; maxItems?: number; concurrency?: number; retryExhausted?: boolean;
  runPi: (prompt: string) => Promise<PiResult>;
  meter?: () => Promise<number | null>;
  backoffMs?: number[];
  log?: (s: string) => void;
};

const MAX_WORDS = 500, MAX_ITEMS = 120, SPLIT_MIN = 15; // a 500-word A1/A2 batch took about 13k output tokens and 4.5 minutes

// Returns the exit code.
export async function runBreakdown(o: RunOpts): Promise<number> {
  const { data, model, log = console.log } = o;
  if (!model.startsWith('openai/')) { log(`STOPPED: ${model} is not an openai/* model`); return 1; }
  mkdirSync(join(data, 'raw'), { recursive: true });
  const lock = takeLock(data);
  if (!lock.ok) { log(`another breakdown generator (pid ${lock.holder}) is running on ${data}; exiting`); return 0; }
  try { return await generate(o, log); } finally { releaseLock(data); }
}

async function generate(o: RunOpts, log: (s: string) => void): Promise<number> {
  const { data, model, runPi, meter = async () => null, backoffMs = [30_000, 60_000, 120_000] } = o;
  const maxBatches = o.maxBatches ?? Infinity, concurrency = Math.min(6, o.concurrency ?? 6);

  const db = new Database(join(data, 'llm.sqlite'));
  db.run('PRAGMA journal_mode=WAL'); db.run('PRAGMA busy_timeout=10000');
  db.run('CREATE TABLE IF NOT EXISTS breakdowns(id INTEGER PRIMARY KEY, words TEXT NOT NULL, model TEXT NOT NULL, batch TEXT NOT NULL, at TEXT NOT NULL)');
  db.run('CREATE TABLE IF NOT EXISTS breakdown_runs(batch TEXT, at TEXT, ok INTEGER, got INTEGER, sent INTEGER, usage REAL, secs INTEGER, tokens TEXT, error TEXT)');
  // JSON ids that reached the attempt limit in this batch. Only an existing column is ignored.
  try { db.run('ALTER TABLE breakdown_runs ADD COLUMN exhausted TEXT'); } catch (e) { if (!/duplicate column/i.test(String(e))) throw e; }
  initAttempts(db);
  if (o.retryExhausted) log(`--retry-exhausted: cleared ${clearExhausted(db)} sentences`);
  const done = new Set((db.query('SELECT id FROM breakdowns').all() as { id: number }[]).map(r => r.id));
  const skipped = exhaustedIds(db);
  for (const id of skipped) done.add(id);
  const results = new Map((db.query('SELECT id, level, literal, colloquial FROM results').all() as any[]).map(r => [r.id as number, r]));
  const all: Sentence[] = readFileSync(join(data, 'sentences.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const batches = planBreakdown(all, results, done, { maxWords: MAX_WORDS, maxItems: o.maxItems ?? MAX_ITEMS });
  log(`${new Date().toISOString()} breakdown model=${model} concurrency=${concurrency} pending sentences ${batches.reduce((n, b) => n + b.items.length, 0)} in ${batches.length} batches, ${skipped.length} skipped after ${MAX_ATTEMPTS} failed attempts`);

  if (batches.length) {
    log(`ChatGPT weekly usage ${await meter()}`);
    // One tiny call: the openai/* id must reach the ChatGPT-login provider (not OpenRouter), and the call must work.
    const probe = await runPi('Reply with []');
    if (probe.provider && probe.provider !== 'openai') { log(`STOPPED before start: provider is ${probe.provider}, not openai ${probe.error ?? ''}`.slice(0, 300)); return 1; }
    if (probe.error && errorKind(probe.error) === 'refusal') { log(`STOPPED before start: provider refused: ${probe.error.slice(0, 200)}`); return EXIT_REFUSED; }
    if (probe.provider !== 'openai' || probe.error) { log(`STOPPED before start: probe failed: provider ${probe.provider ?? 'unknown'} ${probe.error ?? ''}`.slice(0, 300)); return 1; }
  }

  const insert = db.prepare('INSERT OR REPLACE INTO breakdowns VALUES (?,?,?,?,?)');
  let next = 0, started = 0, stop = '', code = 0;
  const exhaustedNow: number[] = [];

  // An undecodable batch is retried in halves (front of the queue) down to SPLIT_MIN sentences, then one sentence at a time,
  // so the attempt is charged only to a single sentence whose output still can't be decoded.
  const split = (b: BdBatch): BdBatch[] => {
    const parts = b.items.length > SPLIT_MIN ? [b.items.slice(0, Math.ceil(b.items.length / 2)), b.items.slice(Math.ceil(b.items.length / 2))] : b.items.map(i => [i]);
    return parts.map((items, k) => ({ name: `${b.name}-${b.items.length > SPLIT_MIN ? 'ab'[k] : 's' + (k + 1)}`, items: items.map((it, j) => ({ ...it, n: j + 1 })) }));
  };

  async function worker() {
    while (!stop && next < batches.length && started < maxBatches) {
      const b = batches[next++]; started++;
      const t0 = Date.now();
      let r: PiResult = { text: '' };
      for (let attempt = 0; ; attempt++) {
        r = await runPi(buildBreakdownPrompt(b.items));
        if ((r.provider && r.provider !== 'openai') || !r.error || errorKind(r.error) !== 'transient' || attempt >= backoffMs.length) break;
        log(`${b.name} transient error, retry ${attempt + 1} in ${backoffMs[attempt] / 1000}s: ${r.error.slice(0, 200)}`);
        await Bun.sleep(backoffMs[attempt]);
        if (stop) break; // another worker stopped the run while this one slept: send nothing more
      }
      writeFileSync(join(data, 'raw', `${b.name}.txt`), r.text);
      let got = 0, error = r.error ?? '', exhausted: number[] = [];
      if (r.provider && r.provider !== 'openai') { error = `wrong provider ${r.provider}`; stop = error; code = 1; }
      else if (error) {
        const kind = errorKind(error);
        if (kind === 'refusal') { stop = `provider refused: ${error.slice(0, 200)}`; code ||= EXIT_REFUSED; }
        else if (kind === 'other') { stop = `unexpected error: ${error.slice(0, 200)}`; code = 1; }
        // transient after the retries: logged as failed below; the run goes on and the next run retries these sentences.
      } else {
        const v = validateBreakdown(r.text, b.items);
        const at = new Date().toISOString();
        db.transaction(() => { for (const x of v.rows) insert.run(x.id, JSON.stringify(x.words), model, b.name, at); })();
        let charged = v.failed.map(id => ({ id, error: v.error ?? 'words do not align with tr or empty base/meaning' }));
        if (v.undecodable && b.items.length === 1) charged = [{ id: b.items[0].id, error: v.error! }];
        else if (v.undecodable) { const parts = split(b); batches.splice(next, 0, ...parts); error = `${v.error} (retrying as ${parts.length} smaller batches)`; }
        exhausted = recordFailures(db, charged, at);
        exhaustedNow.push(...exhausted);
        got = v.rows.length; error ||= v.error ?? '';
      }
      const secs = Math.round((Date.now() - t0) / 1000);
      const usage = await meter();
      db.run('INSERT INTO breakdown_runs VALUES (?,?,?,?,?,?,?,?,?,?)', [b.name, new Date().toISOString(), error ? 0 : 1, got, b.items.length, usage, secs, JSON.stringify(r.tokens ?? null), error ? error.slice(0, 1000) : null, exhausted.length ? JSON.stringify(exhausted) : null]);
      log(`${b.name} ${got}/${b.items.length} ${secs}s usage=${usage} model=${model} provider=${r.provider} tokens=${JSON.stringify(r.tokens ?? null)}${error ? ' ERROR ' + error.slice(0, 200) : ''}${exhausted.length ? ' exhausted ' + exhausted.join(',') : ''}`);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  const total = (db.query('SELECT COUNT(*) n FROM breakdowns').get() as { n: number }).n;
  const ex = exhaustedIds(db);
  log(`${stop ? `STOPPED: ${stop}` : 'finished'} breakdowns=${total} exhausted=${ex.length}${ex.length ? ` (new this run: ${exhaustedNow.join(',') || 'none'}; all: ${ex.join(',')})` : ''}`);
  db.close();
  return code;
}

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

// Pi retries internally, so one process can print an overloaded assistant message_end and then a successful one: only the
// last assistant message_end counts. With none, Pi's stderr decides (errorKind: transient, refusal, or fatal).
export function parsePiOutput(stdout: string, stderr: string, exitCode: number | null, timedOut = false): PiResult {
  let last: any;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{"type":"message_end"')) continue;
    const m = JSON.parse(line).message;
    if (m?.role === 'assistant') last = m;
  }
  if (timedOut) return { text: '', error: 'timed out after 20 minutes' };
  // The full stderr is kept so errorKind sees a 503 anywhere in it; logs shorten it.
  if (!last) return { text: '', error: `pi exited ${exitCode} with no reply: ${stderr.trim() || '(no stderr)'}` };
  const text = (last.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('');
  const tokens = last.usage ? { in: last.usage.input, out: last.usage.output, cr: last.usage.cacheRead, cw: last.usage.cacheWrite } : undefined;
  // An empty reply is neither a success nor malformed JSON: transient for a batch (errorKind), fatal for the probe.
  return { text, provider: last.provider, tokens, error: last.errorMessage || (text.trim() ? undefined : EMPTY_REPLY) };
}

function piRunner(model: string, thinking: string, fast: boolean) {
  return async (prompt: string): Promise<PiResult> => {
    const proc = Bun.spawn(['pi', '-p', '--model', model, '--thinking', thinking, '--mode', 'json', '--no-tools', '--no-skills', '--no-context-files', '--no-mcp', '--no-prompt-templates', '--no-session',
      ...(fast ? ['-e', join(import.meta.dir, 'fast-tier.ts')] : []),
      '--system-prompt', 'You are a precise Turkish teacher writing word cards. Output only JSON.'], { stdin: new TextEncoder().encode(prompt), stdout: 'pipe', stderr: 'pipe', cwd: '/tmp' });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill(); }, 20 * 60 * 1000);
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    await proc.exited; clearTimeout(timer);
    return parsePiOutput(out, err, proc.exitCode, timedOut);
  };
}

if (import.meta.main) {
  const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  const model = arg('--model') ?? 'openai/gpt-6.2-sol', thinking = arg('--thinking') ?? 'medium';
  const fast = process.argv.includes('--fast'); // OpenAI priority tier via pipeline/fast-tier.ts (about 2x usage); off by default
  console.log(`thinking=${thinking} fast=${fast}`);
  try {
    process.exit(await runBreakdown({
      data: arg('--data') ?? 'data', model, runPi: piRunner(model, thinking, fast), meter,
      maxBatches: Number(arg('--max-batches') ?? Infinity), maxItems: Number(arg('--max-items') ?? MAX_ITEMS), concurrency: Number(arg('--concurrency') ?? 6),
      retryExhausted: process.argv.includes('--retry-exhausted'),
    }));
  } catch (e) { console.log(`STOPPED: unexpected error: ${String(e).slice(0, 300)}`); process.exit(1); }
}
