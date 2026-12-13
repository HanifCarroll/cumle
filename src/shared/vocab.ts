// Turkish lemma normalization, i+1 smart card scoring, and diversity round-robin ranking.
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

  // Round-robin diversity: pick 1 i+1 card per unique target unknown lemma first,
  // then interleave a second wave avoiding adjacent same-lemma cards when possible.
  const picked: RankedSmart<T>[] = [];
  const deferred: { entry: RankedSmart<T>; target: string }[] = [];
  const bucket1Plus: RankedSmart<T>[] = [];
  const seenPass1 = new Set<string>();
  const lemmaCap = new Map<string, number>();

  for (const { c, score } of scored) {
    const entry: RankedSmart<T> = {
      item: c.item,
      unknownLemmas: score.unknown,
      knownCount: c.lemmas.length - score.unknown.length,
    };
    if (score.bucket === 0 && score.unknown.length === 1) {
      const target = score.unknown[0];
      if (!seenPass1.has(target)) {
        seenPass1.add(target);
        lemmaCap.set(target, 1);
        picked.push(entry);
        if (picked.length >= limit) return picked;
      } else {
        deferred.push({ entry, target });
      }
    } else {
      bucket1Plus.push(entry);
    }
  }

  const leftover: RankedSmart<T>[] = [];
  let lastTarget = picked.length && picked[picked.length - 1].unknownLemmas.length === 1
    ? picked[picked.length - 1].unknownLemmas[0]
    : '';
  const secondWave: { entry: RankedSmart<T>; target: string }[] = [];
  for (const d of deferred) {
    const seen = lemmaCap.get(d.target) ?? 0;
    if (seen < 2) {
      lemmaCap.set(d.target, seen + 1);
      secondWave.push(d);
    } else {
      leftover.push(d.entry);
    }
  }
  while (secondWave.length && picked.length < limit) {
    let idx = secondWave.findIndex(d => d.target !== lastTarget);
    if (idx < 0) idx = 0;
    const [chosen] = secondWave.splice(idx, 1);
    picked.push(chosen.entry);
    lastTarget = chosen.target;
  }

  for (const entry of bucket1Plus) {
    if (picked.length >= limit) break;
    picked.push(entry);
  }

  for (const entry of leftover) {
    if (picked.length >= limit) break;
    picked.push(entry);
  }
  return picked;
}
