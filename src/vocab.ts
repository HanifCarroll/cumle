import type { BreakdownEntry } from './grammar';

export function normalizeLemma(raw: string): string {
  const cleaned = raw
    .trim()
    .toLocaleLowerCase('tr')
    .replace(/['’‘]/g, '')
    .replace(/[^\p{L}]+/gu, '');
  return cleaned;
}

export function extractLemmas(breakdown: BreakdownEntry[] | null): string[] {
  if (!breakdown?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const e of breakdown) {
    const lemma = normalizeLemma(e.base || e.w);
    if (!lemma || seen.has(lemma)) continue;
    seen.add(lemma);
    out.push(lemma);
  }
  return out;
}

export type SmartScore = {
  bucket: number;
  tiebreak: number;
  unknown: string[];
};

const UNKNOWN_RANK_FALLBACK = 999_999;

export function scoreSmartCard(
  lemmas: string[],
  known: ReadonlySet<string>,
  rankMap: ReadonlyMap<string, number>,
  words: number,
): SmartScore {
  if (!lemmas.length) return { bucket: 99, tiebreak: words, unknown: [] };
  const unknown = lemmas.filter(l => !known.has(l));
  if (unknown.length === 1) {
    return {
      bucket: 0,
      tiebreak: (rankMap.get(unknown[0]) ?? UNKNOWN_RANK_FALLBACK) * 10 + (words === 1 ? 5 : 0),
      unknown,
    };
  }
  if (unknown.length === 0) {
    return { bucket: 1, tiebreak: -words, unknown };
  }
  let rankSum = 0;
  for (const l of unknown) rankSum += rankMap.get(l) ?? UNKNOWN_RANK_FALLBACK;
  return {
    bucket: unknown.length,
    tiebreak: Math.round((rankSum / unknown.length) * 1000) + words + (words === 1 ? 500 : 0),
    unknown,
  };
}

export type SmartCandidate<T> = {
  id: number;
  words: number;
  lemmas: string[];
  item: T;
};

export type RankedSmart<T> = {
  item: T;
  unknownLemmas: string[];
  knownCount: number;
};

export function rankSmartPool<T>(
  candidates: SmartCandidate<T>[],
  known: ReadonlySet<string>,
  rankMap: ReadonlyMap<string, number>,
  limit: number,
): RankedSmart<T>[] {
  const scored = candidates.map(c => ({
    c,
    score: scoreSmartCard(c.lemmas, known, rankMap, c.words),
  }));
  scored.sort((a, b) =>
    a.score.bucket - b.score.bucket ||
    a.score.tiebreak - b.score.tiebreak ||
    a.c.id - b.c.id,
  );

  // Light batch diversity: avoid >2 i+1 cards teaching the exact same unknown lemma when other candidates exist.
  const picked: RankedSmart<T>[] = [];
  const deferred: RankedSmart<T>[] = [];
  const lemmaCap = new Map<string, number>();

  for (const { c, score } of scored) {
    const entry: RankedSmart<T> = {
      item: c.item,
      unknownLemmas: score.unknown,
      knownCount: c.lemmas.length - score.unknown.length,
    };
    if (score.bucket === 0 && score.unknown.length === 1) {
      const target = score.unknown[0];
      const seen = lemmaCap.get(target) ?? 0;
      if (seen >= 2) {
        deferred.push(entry);
        continue;
      }
      lemmaCap.set(target, seen + 1);
    }
    picked.push(entry);
    if (picked.length >= limit) break;
  }

  for (const entry of deferred) {
    if (picked.length >= limit) break;
    picked.push(entry);
  }
  return picked;
}
