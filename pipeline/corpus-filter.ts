import { Database } from 'bun:sqlite';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lowQualityReason } from '../src/shared/card-quality';
import { findDuplicatePruneMap } from '../src/shared/dedupe';
import type { BreakdownEntry } from '../src/shared/grammar';

export type CorpusSentence = {
  id: number;
  tr: string;
  words?: number;
  occ: [number, number, number][];
};

export type ResultMeta = {
  id: number;
  level: string;
  type: string;
  colloquial: string;
};

export type KeptCorpusItem = {
  sentence: CorpusSentence;
  res: ResultMeta | null;
  bd: BreakdownEntry[] | null;
};

export type CorpusFilterResult = {
  keptSentences: KeptCorpusItem[];
  lowQualityIds: number[];
  lowQualityReasonCounts: Record<string, number>;
  duplicateMap: Map<number, number>;
  prunedIdSet: Set<number>;
};

type AlignedQuality = {
  hasVerifiedAudio: boolean;
  bestAudioScore: number;
};

function loadAlignedQuality(dataDir: string): Map<number, AlignedQuality> {
  const map = new Map<number, AlignedQuality>();
  const dir = join(dataDir, 'aligned');
  if (!existsSync(dir)) return map;

  for (const file of readdirSync(dir).filter(f => /^ep\d{3}\.json$/.test(f)).sort()) {
    const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8')) as {
      items?: Array<{ id: number; source?: string; score?: number }>;
    };
    for (const item of parsed.items ?? []) {
      const verified = item.source === 'aligned';
      const score = verified ? (item.score ?? 0) : 0;
      const cur = map.get(item.id);
      if (!cur) {
        map.set(item.id, { hasVerifiedAudio: verified, bestAudioScore: score });
      } else {
        if (verified) cur.hasVerifiedAudio = true;
        if (score > cur.bestAudioScore) cur.bestAudioScore = score;
      }
    }
  }
  return map;
}

export function loadCorpusFilter(dataDir: string): CorpusFilterResult {
  const db = new Database(join(dataDir, 'llm.sqlite'));
  const results = new Map(
    (db.query('SELECT id, level, type, colloquial FROM results').all() as ResultMeta[])
      .map(r => [r.id, r]),
  );
  const uploadedIds = new Set(
    (db.query('SELECT id FROM uploaded').all() as { id: number }[]).map(r => r.id),
  );
  const breakdowns = new Map(
    (db.query('SELECT id, words FROM breakdowns').all() as { id: number; words: string }[])
      .map(r => [r.id, r.words]),
  );
  db.close();

  const all: CorpusSentence[] = readFileSync(join(dataDir, 'sentences.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l) as CorpusSentence);

  const alignedQuality = loadAlignedQuality(dataDir);
  const lowQualityIds: number[] = [];
  const lowQualityReasonCounts: Record<string, number> = {};
  const qualityKept: KeptCorpusItem[] = [];

  for (const sentence of all) {
    if (!uploadedIds.has(sentence.id)) continue;
    const res = results.get(sentence.id) ?? null;
    let bd: BreakdownEntry[] | null = null;
    const rawBd = breakdowns.get(sentence.id);
    if (rawBd) {
      try { bd = JSON.parse(rawBd) as BreakdownEntry[]; } catch { bd = null; }
    }
    if (res) {
      const reason = lowQualityReason(sentence.tr, res.type, res.colloquial, bd);
      if (reason) {
        lowQualityIds.push(sentence.id);
        lowQualityReasonCounts[reason] = (lowQualityReasonCounts[reason] ?? 0) + 1;
        continue;
      }
    }
    qualityKept.push({ sentence, res, bd });
  }

  const duplicateMap = findDuplicatePruneMap(
    qualityKept.map(({ sentence }) => {
      const aq = alignedQuality.get(sentence.id);
      return {
        id: sentence.id,
        tr: sentence.tr,
        nOcc: sentence.occ.length,
        hasVerifiedAudio: aq?.hasVerifiedAudio ?? false,
        bestAudioScore: aq?.bestAudioScore ?? 0,
      };
    }),
  );

  const keptSentences = qualityKept.filter(item => !duplicateMap.has(item.sentence.id));
  const prunedIdSet = new Set<number>(lowQualityIds);
  for (const dupId of duplicateMap.keys()) prunedIdSet.add(dupId);

  return {
    keptSentences,
    lowQualityIds,
    lowQualityReasonCounts,
    duplicateMap,
    prunedIdSet,
  };
}
