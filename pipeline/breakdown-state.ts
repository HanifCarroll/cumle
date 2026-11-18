// breakdown.ts run state: the one-generator lock, per-sentence validation attempts, and error classes.
import type { Database } from 'bun:sqlite';
import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

// Exit code for an expected provider refusal (quota, credits, rate limit): a clean stop the next run resumes.
export const EXIT_REFUSED = 75;
export const MAX_ATTEMPTS = 3;

const REFUSAL = /rate.?limit|usage.?limit|credits|quota|billing|payment|\b402\b|\b429\b/i;
// Worth retrying the same batch: overload, 5xx, timeouts, and network errors. Anything else (an auth or login error, an unknown
// model, a crash with no recognizable message) is fatal.
export const EMPTY_REPLY = 'empty assistant reply';
const TRANSIENT = /empty assistant reply|overloaded|\b5\d\d\b|server error|bad gateway|service unavailable|timed? ?out|timeout|ECONN|ENOTFOUND|EAI_AGAIN|socket|network|fetch failed/i;
export function errorKind(error: string): 'refusal' | 'transient' | 'other' {
  return REFUSAL.test(error) ? 'refusal' : TRANSIENT.test(error) ? 'transient' : 'other';
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; } };

// Takes <dir>/breakdown.lock (O_EXCL, holding the pid). Returns the live holder's pid when another generator has it.
// A lock whose pid is no longer running is stale and is replaced. Released by releaseLock, or when this process exits.
export function takeLock(dir: string, pid = process.pid): { ok: true } | { ok: false; holder: number } {
  const path = join(dir, 'breakdown.lock');
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(path, 'wx');
      writeSync(fd, String(pid)); closeSync(fd);
      process.on('exit', () => releaseLock(dir, pid));
      return { ok: true };
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
      const holder = Number(readFileSync(path, 'utf8').trim());
      if (holder && alive(holder)) return { ok: false, holder };
      try { unlinkSync(path); } catch {} // stale
    }
  }
  throw new Error(`could not take ${path}`);
}

export function releaseLock(dir: string, pid = process.pid) {
  const path = join(dir, 'breakdown.lock');
  try { if (Number(readFileSync(path, 'utf8').trim()) === pid) unlinkSync(path); } catch {}
}

export function initAttempts(db: Database) {
  db.run('CREATE TABLE IF NOT EXISTS breakdown_attempts(id INTEGER PRIMARY KEY, attempts INTEGER NOT NULL, last_error TEXT, at TEXT NOT NULL)');
}

// Counts one failed validation per id; returns the ids that reached MAX_ATTEMPTS with this failure.
export function recordFailures(db: Database, failed: { id: number; error: string }[], at: string): number[] {
  const up = db.prepare('INSERT INTO breakdown_attempts VALUES (?,1,?,?) ON CONFLICT(id) DO UPDATE SET attempts = attempts + 1, last_error = excluded.last_error, at = excluded.at RETURNING attempts');
  const exhausted: number[] = [];
  db.transaction(() => { for (const f of failed) if ((up.get(f.id, f.error, at) as { attempts: number }).attempts === MAX_ATTEMPTS) exhausted.push(f.id); })();
  return exhausted;
}

// Sentences skipped until --retry-exhausted: MAX_ATTEMPTS failed validations and still no stored breakdown.
export function exhaustedIds(db: Database): number[] {
  return (db.query('SELECT id FROM breakdown_attempts WHERE attempts >= ? AND id NOT IN (SELECT id FROM breakdowns) ORDER BY id').all(MAX_ATTEMPTS) as { id: number }[]).map(r => r.id);
}

export function clearExhausted(db: Database): number {
  return db.run('DELETE FROM breakdown_attempts WHERE attempts >= ?', [MAX_ATTEMPTS]).changes;
}
