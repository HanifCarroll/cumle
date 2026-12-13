// Rule-based detector assigning 21 reading-only Turkish grammar tags from breakdown parts and surface forms.
import { explain } from './parts';
import { words } from './words';

export type BreakdownEntry = { w: string; base?: string; meaning?: string; parts?: string };

export type GrammarGroup =
  | 'Core tenses and questions'
  | 'Noun endings'
  | 'Verbs, wants, and ability'
  | 'Connecting clauses';

export type GrammarTagId =
  | 'not-me'
  | 'present-iyor'
  | 'past-di'
  | 'future-ecek'
  | 'question-mi'
  | 'object-i'
  | 'to-e'
  | 'in-de'
  | 'from-den'
  | 'let-me-eyim'
  | 'can-ebil'
  | 'cant-eme'
  | 'have-to-lazim'
  | 'reported-mis'
  | 'clause-dik'
  | 'participle-en'
  | 'when-ince'
  | 'while-ken'
  | 'and-then-ip'
  | 'purpose-mek-icin'
  | 'if-se';

export type GrammarTagMeta = {
  id: GrammarTagId;
  ending: string;
  label: string;
  chip: string;
  group: GrammarGroup;
};

export const GRAMMAR_TAGS: readonly GrammarTagMeta[] = [
  { id: 'not-me', ending: '-me / -ma / -mez / -maz', label: '-me / -ma / -mez / -maz (not, won’t)', chip: '-me not', group: 'Core tenses and questions' },
  { id: 'present-iyor', ending: '-iyor / -ıyor / -uyor / -üyor', label: '-iyor / -ıyor (now, usually)', chip: '-iyor now', group: 'Core tenses and questions' },
  { id: 'past-di', ending: '-di / -dı / -ti / -tı', label: '-di / -dı / -ti / -tı (past)', chip: '-di past', group: 'Core tenses and questions' },
  { id: 'future-ecek', ending: '-ecek / -acak', label: '-ecek / -acak (will)', chip: '-ecek will', group: 'Core tenses and questions' },
  { id: 'question-mi', ending: 'mi / mı / mu / mü', label: 'mi / mı / mu / mü (yes/no question)', chip: 'mi? question', group: 'Core tenses and questions' },
  { id: 'object-i', ending: '-i / -ı / -u / -ü', label: '-i / -ı / -u / -ü (object)', chip: '-i object', group: 'Noun endings' },
  { id: 'to-e', ending: '-e / -a', label: '-e / -a (to)', chip: '-e to', group: 'Noun endings' },
  { id: 'in-de', ending: '-de / -da / -te / -ta', label: '-de / -da (in, at, on)', chip: '-de in/at', group: 'Noun endings' },
  { id: 'from-den', ending: '-den / -dan / -ten / -tan', label: '-den / -dan (from)', chip: '-den from', group: 'Noun endings' },
  { id: 'let-me-eyim', ending: '-ayım / -eyim / -alım / -elim', label: '-eyim / -elim (let me, let’s)', chip: '-eyim let me', group: 'Verbs, wants, and ability' },
  { id: 'can-ebil', ending: '-abil / -ebil', label: '-ebil / -abil (can, might)', chip: '-ebil can', group: 'Verbs, wants, and ability' },
  { id: 'cant-eme', ending: '-a- / -e- + me', label: '-eme / -ama (can’t)', chip: '-eme can’t', group: 'Verbs, wants, and ability' },
  { id: 'have-to-lazim', ending: '-mem lazım / gerek', label: '-mem lazım / gerek (have to)', chip: '-mem lazım', group: 'Verbs, wants, and ability' },
  { id: 'reported-mis', ending: '-mış / -miş / -muş / -müş', label: '-miş / -mış (apparently)', chip: '-miş apparently', group: 'Verbs, wants, and ability' },
  { id: 'clause-dik', ending: '-dık / -dik / -duk / -dük', label: '-dik / -dık (that, what)', chip: '-dik that/what', group: 'Connecting clauses' },
  { id: 'participle-en', ending: '-an / -en', label: '-en / -an (who, that)', chip: '-en who/that', group: 'Connecting clauses' },
  { id: 'when-ince', ending: '-ınca / -ince / -unca / -ünce', label: '-ince / -ınca (when)', chip: '-ince when', group: 'Connecting clauses' },
  { id: 'while-ken', ending: '-ken', label: '-ken (while)', chip: '-ken while', group: 'Connecting clauses' },
  { id: 'and-then-ip', ending: '-ıp / -ip / -up / -üp', label: '-ip / -ıp (and then)', chip: '-ip and then', group: 'Connecting clauses' },
  { id: 'purpose-mek-icin', ending: '-mak / -mek için', label: '-mek için (in order to)', chip: '-mek için', group: 'Connecting clauses' },
  { id: 'if-se', ending: '-sa / -se', label: '-se / -sa (if)', chip: '-se if', group: 'Connecting clauses' },
] as const;

export const GRAMMAR_TAG_IDS: readonly GrammarTagId[] = GRAMMAR_TAGS.map(t => t.id);
export const GRAMMAR_BY_ID: Record<GrammarTagId, GrammarTagMeta> = Object.fromEntries(GRAMMAR_TAGS.map(t => [t.id, t])) as Record<GrammarTagId, GrammarTagMeta>;
const TAG_SET = new Set<string>(GRAMMAR_TAG_IDS);
export const isGrammarTag = (v: unknown): v is GrammarTagId => typeof v === 'string' && TAG_SET.has(v);

const APOSTROPHE = /['’‘]/g;
const lower = (s: string) => s.toLocaleLowerCase('tr').replace(APOSTROPHE, '');
const isVerb = (base?: string) => !!base && /(?:mak|mek)$/.test(lower(base));

const OBJECT_PRONOUNS = new Set(['beni', 'seni', 'onu', 'bunu', 'şunu', 'bizi', 'sizi', 'onları', 'bunları', 'şunları', 'kimi', 'neyi', 'nereyi', 'burayı', 'orayı', 'şurayı']);
const DATIVE_PRONOUNS = new Set(['bana', 'sana', 'ona', 'buna', 'şuna', 'bize', 'size', 'onlara', 'bunlara', 'şunlara', 'kime', 'neye', 'nereye', 'buraya', 'oraya', 'şuraya']);
const QUESTION_WORDS = new Set([
  'mi', 'mı', 'mu', 'mü',
  'miyim', 'mıyım', 'muyum', 'müyüm',
  'misin', 'mısın', 'musun', 'müsün',
  'miyiz', 'mıyız', 'muyuz', 'müyüz',
  'misiniz', 'mısınız', 'musunuz', 'müsünüz',
  'miler', 'mılar', 'mular', 'müler',
  'miydi', 'mıydı', 'muydu', 'müydü',
  'miydim', 'mıydım', 'muydum', 'müydüm',
  'miydin', 'mıydın', 'muydun', 'müydün',
  'miymiş', 'mıymış', 'muymuş', 'müymüş',
  'midir', 'mıdır', 'mudur', 'müdür',
]);
const LAZIM_WORDS = new Set(['lazım', 'gerek', 'gerekiyor', 'gerekir', 'gerekti', 'gerekecek', 'gerekmez', 'gerekmeyecek']);
const NON_IF_BASES = new Set(['neyse', 'yoksa', 'kimse', 'herkes', 'kilise', 'kase', 'lise']);
const NON_KEN_BASES = new Set(['erken', 'diken', 'teken', 'mesken', 'etken', 'iletken', 'çekingen']);
const NON_VERB_MA_ENDINGS = new Set(['tamam', 'adam', 'zaman', 'akşam', 'annem', 'babam', 'ablam', 'teyzem', 'halam', 'amcam', 'dayım', 'kızım', 'oğlum', 'canım', 'efendim', 'selam', 'kalem', 'resim', 'isim', 'kısım']);

export function detectGrammarTags(tr: string, breakdown: readonly BreakdownEntry[] | null): GrammarTagId[] {
  const found = new Set<GrammarTagId>();
  const toks = words(tr).map(lower);
  const entries = breakdown && breakdown.length ? breakdown : null;

  for (let i = 0; i < toks.length; i++) {
    const w = toks[i];
    if (QUESTION_WORDS.has(w)) found.add('question-mi');
    if (OBJECT_PRONOUNS.has(w)) found.add('object-i');
    if (DATIVE_PRONOUNS.has(w)) found.add('to-e');

    if (w === 'için' && i > 0) {
      const prevTok = toks[i - 1];
      const prevEntry = entries?.[i - 1];
      const prevIsVerbInf = prevEntry
        ? isVerb(prevEntry.base) && /(?:m[ae]k|m[ae](?:m|n|s[ıi]|m[ıi]z|n[ıi]z|l[ae]r[ıi]))$/.test(prevTok)
        : /(?:m[ae]k)$/.test(prevTok) && !/^(?:ekmek|yemek|demek)$/.test(prevTok);
      if (prevIsVerbInf) found.add('purpose-mek-icin');
    }

    if (LAZIM_WORDS.has(w) && i > 0) {
      let hasVerbNominal = false;
      const start = Math.max(0, i - 4);
      for (let j = start; j < i; j++) {
        const pw = toks[j];
        const pe = entries?.[j];
        if (pe) {
          if (isVerb(pe.base) && /(?:m[ae](?:m|n|s[ıi]|y[ıi]|m[ıi]z|n[ıi]z|l[ae]r[ıi])|m[ae]k)$/.test(pw)) {
            hasVerbNominal = true;
            break;
          }
        } else if (!NON_VERB_MA_ENDINGS.has(pw) && /^.{2,}(?:m[ae](?:m|n|s[ıi]|m[ıi]z|n[ıi]z)|m[ae]k)$/.test(pw)) {
          hasVerbNominal = true;
          break;
        }
      }
      if (hasVerbNominal) found.add('have-to-lazim');
    }
  }

  if (entries) {
    for (const e of entries) {
      const w = lower(e.w);
      const base = lower(e.base ?? '');
      const parts = lower(e.parts ?? '');
      const meaning = lower(e.meaning ?? '');
      const verb = isVerb(base);
      const exp = explain(e.w, e.parts ?? '', e.base ?? '');
      const endings = exp.split?.endings ?? [];

      const isCantWord = verb && (
        /(?:^|\s|\+)[-‑–]\s?(?:y)?[ae]m[ae]/.test(parts) ||
        /\b(?:cant|cannot|couldnt|unable|inability)\b/.test(parts) ||
        (/(?:^|\s|\+)[-‑–]\s?(?:y)?[ae]\s+ability\b/.test(parts) && /[-‑–]\s?m[aeıiuü]\b/.test(parts))
      );

      if (QUESTION_WORDS.has(w) || /\b(?:question particle|yes\/no question)\b/.test(parts)) {
        found.add('question-mi');
      }

      if (
        verb && !isCantWord && (
          /(?:^|\s|\+)[-‑–]\s?m[ae]z(?=$|[\s:=,;+])/.test(parts) ||
          (/(?:^|\s|\+)[-‑–]\s?m[aeıiuü](?=$|[\s:=,;+])/.test(parts) && /\b(?:not|negat|dont|doesnt|didnt|wont)\b/.test(parts)) ||
          endings.some(x => /^m(?:[ae]z|[aeıiuü])$/.test(lower(x.text)) && /\b(?:not|negat|dont|doesnt|didnt|wont)\b/.test(lower(x.meaning)))
        )
      ) {
        found.add('not-me');
      }

      if (
        verb && (
          /(?:^|\s|\+)[-‑–]\s?[ıiuü]?yor(?=$|[\s:=,;+])/.test(parts) ||
          endings.some(x => /^[ıiuü]?yor$/.test(lower(x.text)))
        )
      ) {
        found.add('present-iyor');
      }

      if (
        verb && (
          (/(?:^|\s|\+)[-‑–]\s?[dt][ıiuü](?=$|[\s:=,;+])/.test(parts) && /\bpast\b/.test(parts)) ||
          endings.some(x => /^[dt][ıiuü]$/.test(lower(x.text)) && /\bpast\b/.test(lower(x.meaning)))
        )
      ) {
        found.add('past-di');
      }

      if (
        verb && (
          /(?:^|\s|\+)[-‑–]\s?(?:y)?[ae]c[ae][kğ](?=$|[\s:=,;+])/.test(parts) ||
          endings.some(x => /^(?:y)?[ae]c[ae][kğ]$/.test(lower(x.text)))
        )
      ) {
        found.add('future-ecek');
      }

      if (
        OBJECT_PRONOUNS.has(w) ||
        /\b(?:marks? (?:the )?(?:specific |direct )?object|accusative)\b/.test(parts) ||
        endings.some(x => /^(?:y|n)?[ıiuü]$/.test(lower(x.text)) && /\bobject\b/.test(lower(x.meaning)))
      ) {
        found.add('object-i');
      }

      if (
        DATIVE_PRONOUNS.has(w) ||
        (!verb && /(?:^|\s|\+)[-‑–]\s?(?:y|n)?[ae](?=$|[\s:=,;+])/.test(parts) && /\b(?:to|toward|into|onto|for|dative)\b/.test(parts)) ||
        (verb && /(?:^|\s|\+)[-‑–]\s?(?:y)?[ae](?=$|[\s:=,;+])/.test(parts) && /\b(?:to|purpose|toward)\b/.test(parts)) ||
        endings.some(x => /^(?:y|n)?[ae]$/.test(lower(x.text)) && /\b(?:to|toward|into|onto|for)\b/.test(lower(x.meaning)))
      ) {
        found.add('to-e');
      }

      if (
        base !== 'de' && base !== 'da' && w !== 'de' && w !== 'da' &&
        (
          (/(?:^|\s|\+)[-‑–]\s?(?:n)?[dt][ae](?=$|[\s:=,;+])/.test(parts) && /\b(?:in|at|on|locative)\b/.test(parts)) ||
          endings.some(x => /^(?:n)?[dt][ae]$/.test(lower(x.text)) && /\b(?:in|at|on|locative)\b/.test(lower(x.meaning)))
        )
      ) {
        found.add('in-de');
      }

      if (
        (/(?:^|\s|\+)[-‑–]\s?(?:n)?[dt][ae]n(?=$|[\s:=,;+])/.test(parts) && /\b(?:from|out of|than|because|since|ablative)\b/.test(parts)) ||
        endings.some(x => /^(?:n)?[dt][ae]n$/.test(lower(x.text)))
      ) {
        found.add('from-den');
      }

      if (
        verb && (
          /(?:^|\s|\+)[-‑–]\s?(?:y)?[ae](?:y[ıi]m|l[ıi]m)(?=$|[\s:=,;+])/.test(parts) ||
          /\b(?:let me|lets|shall i|shall we|optative)\b/.test(parts) ||
          endings.some(x => /^(?:y)?[ae](?:y[ıi]m|l[ıi]m)$/.test(lower(x.text)))
        )
      ) {
        found.add('let-me-eyim');
      }

      if (
        verb &&
        /[ae]bil/.test(w) &&
        (/(?:^|\s|\+)[-‑–]\s?(?:y)?[ae]bil/.test(parts) || /\b(?:can|able|might|could|may|ability)\b/.test(parts) || /\b(?:can|able|might)\b/.test(meaning))
      ) {
        found.add('can-ebil');
      }

      if (isCantWord) {
        found.add('cant-eme');
      }

      if (
        /(?:^|\s|\+)[-‑–]\s?(?:y)?m[ıiuü]ş(?=$|[\s:=,;+])/.test(parts) ||
        (/\b(?:reported|inferred|apparently|heard|evidential|turns out)\b/.test(parts) && /m[ıiuü]ş/.test(w)) ||
        endings.some(x => /^(?:y)?m[ıiuü]ş$/.test(lower(x.text)))
      ) {
        found.add('reported-mis');
      }

      if (
        verb && (
          /(?:^|\s|\+)[-‑–]\s?[dt][ıiuü][kğ](?:[ıiuü](?:m|n|m[ıi]z|n[ıi]z)?|[ıiuü]|m|n)?(?=$|[\s:=,;+])/.test(parts) ||
          endings.some(x => /^[dt][ıiuü][kğ]$/.test(lower(x.text)))
        )
      ) {
        found.add('clause-dik');
      }

      if (
        verb && (
          (/(?:^|\s|\+)[-‑–]\s?(?:y)?[ae]n(?=$|[\s:=,;+])/.test(parts) && /\b(?:who|which|that|one who|person|thing|participle|adjective|describes)\b/.test(parts)) ||
          endings.some(x => /^(?:y)?[ae]n$/.test(lower(x.text)) && /\b(?:who|which|that|one|participle|adjective)\b/.test(lower(x.meaning)))
        )
      ) {
        found.add('participle-en');
      }

      if (
        verb && (
          /(?:^|\s|\+)[-‑–]\s?(?:y)?[ıiuü]nc[ae](?=$|[\s:=,;+])/.test(parts) ||
          endings.some(x => /^(?:y)?[ıiuü]nc[ae]$/.test(lower(x.text)))
        )
      ) {
        found.add('when-ince');
      }

      if (
        !NON_KEN_BASES.has(base) && (
          /(?:^|\s|\+)[-‑–]\s?(?:y)?ken(?=$|[\s:=,;+])/.test(parts) ||
          endings.some(x => /^(?:y)?ken$/.test(lower(x.text)))
        )
      ) {
        found.add('while-ken');
      }

      if (
        verb && (
          /(?:^|\s|\+)[-‑–]\s?(?:y)?[ıiuü]p(?=$|[\s:=,;+])/.test(parts) ||
          endings.some(x => /^(?:y)?[ıiuü]p$/.test(lower(x.text)))
        )
      ) {
        found.add('and-then-ip');
      }

      if (
        !NON_IF_BASES.has(base) && !NON_IF_BASES.has(w) && (
          (/(?:^|\s|\+)[-‑–]\s?(?:y)?s[ae](?=$|[\s:=,;+])/.test(parts) && /\b(?:if|wish|conditional|suppose|were to)\b/.test(parts)) ||
          endings.some(x => /^(?:y)?s[ae]$/.test(lower(x.text)) && /\b(?:if|wish|conditional|suppose)\b/.test(lower(x.meaning)))
        )
      ) {
        found.add('if-se');
      }
    }
  } else {
    for (const w of toks) {
      if (w.length > 4 && /(?:abil|ebil)(?:ir|ecek|di|miş|se|sin|im|iz|e|a)/.test(w)) found.add('can-ebil');
      if (w.length > 4 && /[ae]m(?:[ae]z|[ae]m|[ıi]yor|ed[ıi]|ad[ıi]|eyec|ayac)/.test(w)) found.add('cant-eme');
      if (w.length > 4 && /m[ıiuü]ş(?:t[ıi]r|s[ıi]n|t[ıi]|k|lar)?$/.test(w)) found.add('reported-mis');
      if (w.length > 4 && !NON_KEN_BASES.has(w) && /(?:r|z|yor|mış|miş|muş|müş|y)ken$/.test(w)) found.add('while-ken');
    }
  }

  return GRAMMAR_TAG_IDS.filter(id => found.has(id));
}
