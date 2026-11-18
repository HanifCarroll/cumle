// Pure SQL builders for export.ts and export-breakdown.ts, so tests can run them against Miniflare D1.

export const lit = (v: string | number) => (typeof v === 'number' ? String(v) : `'${v.replace(/'/g, "''")}'`);

export const SENTENCE_COLUMNS = ['id', 'tr', 'literal', 'colloquial', 'level', 'type', 'words', 'n_occ', 'eps', 'occ'] as const;

// Upsert of the columns export.ts owns. Not INSERT OR REPLACE: that deletes the row and would reset breakdown to NULL.
export function upsertSentences(rows: (string | number)[][]): string {
  const set = SENTENCE_COLUMNS.slice(1).map(c => `${c}=excluded.${c}`).join(', ');
  return `INSERT INTO sentences (${SENTENCE_COLUMNS.join(', ')}) VALUES\n${rows.map(r => `(${r.map(lit).join(',')})`).join(',\n')}\nON CONFLICT(id) DO UPDATE SET ${set};`;
}

export const hashOf = (s: string) => new Bun.CryptoHasher('sha1').update(s).digest('hex');

// Breakdowns whose JSON changed since its last upload, in the given (A1-first) order, at most max.
export function changedBreakdowns(order: number[], words: Map<number, string>, uploaded: Map<number, string>, max: number) {
  const out: { id: number; words: string; hash: string }[] = [];
  for (const id of order) {
    const w = words.get(id);
    if (w === undefined) continue;
    const hash = hashOf(w);
    if (uploaded.get(id) === hash) continue;
    if (out.length >= max) break;
    out.push({ id, words: w, hash });
  }
  return out;
}

export const updateBreakdown = (r: { id: number; words: string }) => `UPDATE sentences SET breakdown = ${lit(r.words)} WHERE id = ${r.id};`;

// Remote D1 check, read-only.
export const COLUMN_CHECK = "SELECT COUNT(*) AS n FROM pragma_table_info('sentences') WHERE name = 'breakdown'";

// `wrangler d1 execute --json` output of COLUMN_CHECK → whether the column exists. Throws on output it can't read.
export function hasBreakdownColumn(json: string): boolean {
  const n = JSON.parse(json)?.[0]?.results?.[0]?.n;
  if (typeof n !== 'number') throw new Error(`unexpected wrangler output: ${json.slice(0, 200)}`);
  return n > 0;
}
