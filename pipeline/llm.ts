// Prompt and strict result parsing for the translation/leveling batches.

export type Item = { n: number; id: number; tr: string; en?: string };
export type Result = { id: number; level: string; type: string; literal: string; colloquial: string };

export const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'] as const;
export const TYPES = ['statement', 'question', 'imperative', 'exclamation', 'interjection', 'fragment'] as const;

export function buildPrompt(items: Item[]): string {
  return `Below are Turkish sentences from the TV comedy "Leyla ile Mecnun", in subtitle order. For each, give:
- "level": the CEFR level (A1, A2, B1, B2, C1, C2) a learner needs to understand the WHOLE sentence: the hardest word, idiom, or grammar decides. Rough guide: A1 = very common words, present/past simple, basic cases, simple questions (Nasılsın?, Su istiyorum.). A2 = everyday words, future, -mek istemek, -ebilmek, common postpositions. B1 = participles (-en, -dik), converbs (-ince, -erek, -ip), conditionals, many idioms. B2 = complex nesting, less common vocabulary, causatives/passives stacked. C1/C2 = literary, archaic, Ottoman, religious formulas, rare slang or wordplay. Single interjections like "Ha.", "Evet.", "Aa!" are A1. Do not inflate: a short sentence of common words with simple suffixes is A1 or A2 even if colloquial ("Şekerim yükseliyor." is A2, "Ne alakası var ya?" is A2). Reserve B2+ for sentences that are genuinely hard.
- "type": one of statement, question, imperative, exclamation, interjection, fragment (fragment = cut off or not a full thought).
- "literal": an English gloss that follows the Turkish word order, one English chunk per Turkish word, suffix meanings joined with hyphens, e.g. "Nereye gidiyorsun?" -> "where-to going-you?", "Ev-im-de kitap var." -> "house-my-in book there-is." Keep names. For interjections give the closest English sound or meaning.
- "colloquial": natural, idiomatic English as a native speaker would say it in this scene. The "en" field, when present, is the official English subtitle around that moment; use it as context, but translate THIS sentence only.

Return ONLY a JSON array with one object per input, in the same order: [{"n":1,"level":"A1","type":"question","literal":"...","colloquial":"..."}, ...]. No prose, no code fences.

Input:
${JSON.stringify(items.map(({ n, tr, en }) => (en ? { n, tr, en } : { n, tr })))}`;
}

// The model's JSON array of {n, ...} rows, keyed by n.
export function parseRows(text: string): Map<number, any> {
  const start = text.indexOf('['), end = text.lastIndexOf(']');
  if (start < 0 || end < start) throw new Error('no JSON array in output');
  // GPT-6.1 Sol sometimes drops a row's opening `{"` (` n":81,...`), which broke the same batch on every retry.
  const arr = JSON.parse(text.slice(start, end + 1).replace(/^(\s*)n":/gm, '$1{"n":'));
  if (!Array.isArray(arr)) throw new Error('output is not an array');
  const byN = new Map<number, any>();
  for (const x of arr) if (x && typeof x.n === 'number') byN.set(x.n, x);
  return byN;
}

// Accept a batch with a few bad rows; the next run retries only those.
export function tooManyBad(bad: number, total: number): boolean { return bad > Math.max(3, total * 0.1); }

// Validates each row; drops bad rows, but rejects the batch when more than 10% are bad.
export function parseResult(text: string, items: Item[]): Result[] {
  const byN = parseRows(text);
  const out: Result[] = [];
  const missing: number[] = [];
  for (const item of items) {
    const x = byN.get(item.n);
    const level = String(x?.level ?? '').toUpperCase().trim();
    const type = String(x?.type ?? '').toLowerCase().trim();
    const literal = String(x?.literal ?? '').trim(), colloquial = String(x?.colloquial ?? '').trim();
    if (!x || !LEVELS.includes(level as any) || !TYPES.includes(type as any) || !literal || !colloquial) { missing.push(item.n); continue; }
    out.push({ id: item.id, level, type, literal, colloquial });
  }
  if (tooManyBad(missing.length, items.length)) throw new Error(`${missing.length} invalid or missing results`);
  return out;
}
