// Heuristics identifying low-value subtitle fragments (fillers, stutters, trailing ellipses) for pruning.
import type { BreakdownEntry } from './grammar';
import { words } from './words';

const APOSTROPHE = /['’‘]/g;
const low = (s: string) => s.toLocaleLowerCase('tr').replace(APOSTROPHE, '');

const SOUND_RE = /^(?:a+|e+|o+|ö+|u+|ü+|ı+|i+|h[aıieouöü]+|h+m+|m+m+|p+f+|s+h+|ş+i?ş+t+|p+i?s+t+|c+ı+k+|p+ü+h+|y+a+|y+o+|v+a+y+|o+f+|u+f+|t+ü+h+|h+o+p*|h+a+(?:ha)+|b+r+e+|l+a+n*|u+l+a+n+|e+h+|u+h+|ü+h+|o+y+|e+y+|h+e+y+|v+a+h+|ç+ü+ş+|o+h+a+|y+u+h+|t+ı+s+|v+ı+y+|f+ı+s+|a+l+o+|h+ı+h+ı?)$/;
const FILLERS = new Set([
  'ya', 'yaa', 'işte', 'şey', 'yani', 'falan', 'filan', 'hani', 'be', 'lan', 'ulan', 'la',
  'aman', 'aynen', 'tabii', 'tabi', 'pardon', 'alo', 'hey', 'ey', 'eh', 'of', 'uf', 'oy',
  'vay', 'vah', 'tüh', 'cık', 'püh', 'ho', 'hop', 'hoppa', 'yo', 'he', 'ha', 'hı', 'hıh',
  'hıhı', 'hmm', 'hm', 'ee', 'aa', 'oo', 'oh', 'ah', 'tamam', 'peki', 'oke', 'okey', 'ok',
  'evet', 'hayır', 'yok', 'hadi', 'haydi', 'vallahi', 'valla', 'allah',
]);
const PRONOUN_BASES = new Set([
  'ben', 'sen', 'o', 'biz', 'siz', 'onlar', 'bu', 'şu', 'bir', 'bi', 'ne', 'kim', 'kendi', 'şey',
]);
const QUESTION_PARTICLES = new Set(['mi', 'mı', 'mu', 'mü']);
const VOCATIVES = new Set([
  'abi', 'ağabey', 'abla', 'baba', 'babacığım', 'anne', 'anneciğim', 'dede', 'dayı', 'amca',
  'teyze', 'hala', 'yenge', 'oğlum', 'kızım', 'evladım', 'yavrum', 'canım', 'kardeşim',
  'hocam', 'efendim', 'bey', 'hanım', 'beyefendi', 'hanımefendi', 'ustam', 'usta', 'patron',
  'doktor', 'komiser', 'müdür', 'başkan', 'çocuklar', 'arkadaşlar', 'gençler', 'millet',
]);
const SHOW_NAMES = new Set([
  'mecnun', 'leyla', 'ismail', 'iskender', 'erdal', 'yavuz', 'kaan', 'nurten', 'arda', 'pakize',
  'şirin', 'sedef', 'eylül', 'azat', 'benjamin', 'hidayet', 'kamil', 'aksakallı', 'zeynep',
  'metin', 'ali', 'mehmet', 'ahmet', 'ayşe', 'fatma', 'hasan', 'hüseyin', 'mustafa', 'kemal',
  'bakkal', 'çınar', 'leylam', 'mecnunum', 'ismailim', 'iskenderim', 'erdalım', 'yavuzum',
]);
const KEEP_GREETINGS = new Set([
  'merhaba', 'selam', 'günaydın', 'tünaydın', 'hoşçakal', 'hoşçakalın', 'görüşürüz',
  'teşekkürler', 'teşekkür', 'sağol', 'sağolun', 'eyvallah', 'affedersiniz', 'özür',
  'lütfen', 'buyurun', 'buyrun', 'maşallah', 'inşallah', 'estağfurullah',
]);
const NUMBERS = new Set([
  'sıfır', 'bir', 'iki', 'üç', 'dört', 'beş', 'altı', 'yedi', 'sekiz', 'dokuz', 'on',
  'yirmi', 'otuz', 'kırk', 'elli', 'altmış', 'yetmiş', 'seksen', 'doksan', 'yüz', 'bin',
]);

export function lowQualityReason(
  trRaw: string,
  type: string,
  colloquial = '',
  breakdown?: readonly BreakdownEntry[] | null,
): string | null {
  const tr = trRaw.trim();
  const toks = words(tr).map(low);
  if (!toks.length) return 'empty';
  const uniq = new Set(toks);

  // 1. Interrupted or trailing/leading ellipsis fragments and hyphen stutters
  if (/(?:--|—|-)$/.test(tr) || /(?:--|—)$/.test(colloquial.trim())) return 'interrupted_dash';
  if (toks.length <= 4 && /(?:\.\.\.|…)$/.test(tr)) return 'trailing_ellipsis';
  if (toks.length <= 3 && /^(?:\.\.\.|…)/.test(tr)) return 'leading_ellipsis';
  if (toks.length <= 3 && /\b([a-zçğıöşü]{1,3})-\1/i.test(tr)) return 'stutter_hyphen';

  // 2. Repeated-word stutters ('Ya, ya.', 'Bir, bir.', 'Bende bende!', 'Nedir ya, nedir ya?')
  if (toks.length >= 2 && uniq.size === 1) return 'repeated_single_word';
  if (toks.length === 4 && toks[0] === toks[2] && toks[1] === toks[3]) return 'repeated_single_word';

  // 3. Bare counting numbers ('Bir, iki, üç!', 'Sekiz.')
  if (toks.length <= 4 && toks.every(t => /^\d+$/.test(t) || NUMBERS.has(t))) return 'numbers_only';

  const isNoiseTok = (t: string, i: number) => {
    if (FILLERS.has(t) || SOUND_RE.test(t) || VOCATIVES.has(t) || SHOW_NAMES.has(t)) return true;
    if ((type === 'interjection' || type === 'exclamation') && t === 'ay') return true;
    const entry = breakdown?.[i];
    if (entry?.w && /^[A-ZÇĞİÖŞÜ]/.test(entry.w) && entry.meaning && low(entry.meaning).replace(/[^a-zçğıöşü]/g, '') === t) {
      return true;
    }
    return false;
  };

  // 4. Pure vocal fillers, sounds, vocatives, or character names
  if (toks.length <= 5 && toks.every((t, i) => isNoiseTok(t, i))) return 'filler_or_name_only';

  // 5. Bare 1-word fragments, interjections, or isolated pronouns
  if (toks.length === 1 && !KEEP_GREETINGS.has(toks[0])) {
    const entry = breakdown?.[0];
    const isVerbWord = Boolean(entry?.base && /(?:mak|mek)$/.test(low(entry.base)));
    if (PRONOUN_BASES.has(toks[0]) || PRONOUN_BASES.has(low(entry?.base ?? ''))) {
      return 'bare_1w_pronoun';
    }
    if ((type === 'fragment' || type === 'interjection') && !isVerbWord) {
      return 'bare_1w_frag_or_interj';
    }
  }

  // 6. Short 2-3 word pronoun + filler combos with no content verb/noun (keeps 'Bana mı?', drops 'Ne mı ya?', 'Ben ya, ben!', 'Benim ya.')
  const hasNoise = toks.some((t, i) => isNoiseTok(t, i));
  if (
    toks.length >= 2 &&
    toks.length <= 3 &&
    toks.every((t, i) =>
      isNoiseTok(t, i) ||
      PRONOUN_BASES.has(t) ||
      PRONOUN_BASES.has(low(breakdown?.[i]?.base ?? '')) ||
      (hasNoise && QUESTION_PARTICLES.has(t))
    )
  ) {
    return 'pronoun_filler_only';
  }

  // 7. Short fragments/interjections dominated by fillers
  if (toks.length <= 3 && (type === 'interjection' || type === 'fragment')) {
    const noiseCount = toks.filter((t, i) => isNoiseTok(t, i)).length;
    if (noiseCount >= Math.ceil(toks.length / 2)) return 'filler_heavy_frag_interj';
  }

  return null;
}

export function isLowQualityCard(
  tr: string,
  type: string,
  colloquial = '',
  breakdown?: readonly BreakdownEntry[] | null,
): boolean {
  return lowQualityReason(tr, type, colloquial, breakdown) !== null;
}
