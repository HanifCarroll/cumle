// Canonical Turkish sentence deduplication preserving enclitic focus and circumflex minimal pairs.
export type DedupeCandidate = {
  id: number;
  tr: string;
  nOcc: number;
  hasVerifiedAudio: boolean;
  bestAudioScore: number;
};

const CP1252: Record<string, string> = {
  '\u0091': '‘',
  '\u0092': '’',
  '\u0093': '“',
  '\u0094': '”',
};

const SPEAKER_PREFIX_RE = /^(?:\p{Lu}\p{L}*(?: \p{Ll}+)?\]|\(\p{Lu}\p{L}*\))\s+(?=\S)/u;
const ENCLITIC_RE = /^(?:m[iıuü](?:y[iıuü]m|s[iıuü]n|y[iıuü]z|s[iıuü]n[iıuü]z|l[ae]r|yd[iıuü][mn]?|ym[iıuü]ş|d[iıuü])?|d[ea])$/;

// Preserve circumflexes on minimal pairs where removing them changes word meaning.
const CIRCUMFLEX_MINIMAL_PAIRS = new Set([
  'hâlâ',
  'kâr',
  'âmâ',
  'âdet',
  'yâr',
  'hâkim',
  'âlem',
  'dâhi',
  'şûra',
]);

function foldCircumflex(token: string): string {
  if (CIRCUMFLEX_MINIMAL_PAIRS.has(token)) return token;
  return token.replace(/â/g, 'a').replace(/î/g, 'i').replace(/û/g, 'u');
}

export function canonicalDedupeKey(tr: string): string {
  const cleaned = tr
    .replace(/[\u0091-\u0094]/g, c => CP1252[c])
    .replace(SPEAKER_PREFIX_RE, '');

  const norm = cleaned
    .toLocaleLowerCase('tr')
    .replace(/['’‘]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!norm) return '';
  const tokens = norm.split(' ').filter(Boolean).map(foldCircumflex);
  if (tokens.length < 2) return tokens[0] ?? '';

  const units: string[] = [];
  for (const tok of tokens) {
    if (ENCLITIC_RE.test(tok) && units.length > 0) {
      units[units.length - 1] += `+${tok}`;
    } else {
      units.push(tok);
    }
  }
  units.sort();
  return units.join(' ');
}

export function findDuplicatePruneMap(candidates: readonly DedupeCandidate[]): Map<number, number> {
  const groups = new Map<string, DedupeCandidate[]>();
  for (const c of candidates) {
    const key = canonicalDedupeKey(c.tr);
    if (!key) continue;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(c);
  }

  const pruneMap = new Map<number, number>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort(
      (a, b) =>
        Number(b.hasVerifiedAudio) - Number(a.hasVerifiedAudio) ||
        b.nOcc - a.nOcc ||
        b.bestAudioScore - a.bestAudioScore ||
        a.id - b.id,
    );
    const survivorId = group[0].id;
    for (let i = 1; i < group.length; i++) {
      pruneMap.set(group[i].id, survivorId);
    }
  }
  return pruneMap;
}
