// Question generator for 60-second Turkish grammar contrast sprints.
import { detectGrammarTags, GRAMMAR_BY_ID, type BreakdownEntry, type GrammarTagId } from './grammar';
import { explain } from './parts';
import { xraySentence } from './xray';

export type SprintMode = 'cant-vs-not' | 'cases' | 'have-to' | 'clauses' | 'mixed';

export type SprintModeMeta = {
  id: SprintMode;
  title: string;
  subtitle: string;
  tags: readonly GrammarTagId[];
};

export const SPRINT_MODES: readonly SprintModeMeta[] = [
  { id: 'mixed', title: 'Mixed speed sprint', subtitle: 'All core Turkish endings and contrasts in 60s', tags: ['cant-eme', 'object-i', 'to-e', 'in-de', 'from-den', 'have-to-lazim', 'can-ebil', 'let-me-eyim', 'when-ince', 'while-ken', 'and-then-ip', 'purpose-mek-icin', 'if-se'] },
  { id: 'cant-vs-not', title: 'Not vs. Can’t', subtitle: 'Spot the hidden -e-/-a- inside verbs (yapmam vs. yapamam)', tags: ['cant-eme'] },
  { id: 'cases', title: 'Noun endings', subtitle: 'The (-i), to (-e), in/at (-de), or from (-den)', tags: ['object-i', 'to-e', 'in-de', 'from-den'] },
  { id: 'have-to', title: 'Wants, cans & musts', subtitle: 'Can (-ebil), have to (-mem lazım), let’s (-elim), apparently (-miş)', tags: ['can-ebil', 'have-to-lazim', 'let-me-eyim', 'reported-mis'] },
  { id: 'clauses', title: 'Connecting clauses', subtitle: 'When (-ince), while (-ken), and then (-ip), to (-mek için), if (-se)', tags: ['when-ince', 'while-ken', 'and-then-ip', 'purpose-mek-icin', 'if-se'] },
] as const;

export const isSprintMode = (v: unknown): v is SprintMode =>
  typeof v === 'string' && SPRINT_MODES.some(m => m.id === v);

export type SprintCardInput = {
  id: number;
  tr: string;
  colloquial: string;
  literal: string;
  occ: ([number, number, number] | [number, number, number, number])[];
  breakdown: BreakdownEntry[] | null;
};

export type SprintQuestion = {
  id: number;
  mode: SprintMode;
  tr: string;
  occ: ([number, number, number] | [number, number, number, number])[];
  colloquial: string;
  literal: string;
  prompt: string;
  targetWordIndex: number | null;
  choices: [string, string];
  correctIndex: 0 | 1;
  tag: GrammarTagId;
  explainLine: string;
};

const lower = (s: string) => s.toLocaleLowerCase('tr').replace(/['’‘]/g, '');

const PLAIN_NEG_RE = /(?:^|\s|\+)[-‑–]\s?(?:m[ae]|m[ıiuü]|maz|mez)(?=$|[\s:=,;+])/i;
const SHORT_MEANING: Record<GrammarTagId, string> = {
  'not-me': 'not / don’t / won’t (-me / -mez)',
  'present-iyor': 'happening now / usually (-iyor)',
  'past-di': 'finished past action (-di / -tı)',
  'future-ecek': 'will / going to (-ecek / -acak)',
  'question-mi': 'yes/no question (mi / mı)',
  'object-i': 'the specific thing / me / him (-i)',
  'to-e': 'to / toward / at (-e)',
  'in-de': 'in / at / on (-de)',
  'from-den': 'from / out of / than (-den)',
  'let-me-eyim': 'let me / let’s (-eyim / -elim)',
  'can-ebil': 'can / might (-ebil)',
  'cant-eme': 'can’t / couldn’t (-eme / -ama)',
  'have-to-lazim': 'have to / need to (-mem lazım)',
  'reported-mis': 'apparently / heard (-miş)',
  'clause-dik': 'that / what happened (-dik)',
  'participle-en': 'who / that does (-en)',
  'when-ince': 'when / as soon as (-ince)',
  'while-ken': 'while doing (-ken)',
  'and-then-ip': 'do X and then (-ip)',
  'purpose-mek-icin': 'in order to (-mek için)',
  'if-se': 'if / suppose (-se)',
};

const CASE_TAGS: readonly GrammarTagId[] = ['object-i', 'to-e', 'in-de', 'from-den'];
const ABILITY_TAGS: readonly GrammarTagId[] = ['can-ebil', 'have-to-lazim', 'let-me-eyim', 'reported-mis'];
const CLAUSE_TAGS: readonly GrammarTagId[] = ['when-ince', 'while-ken', 'and-then-ip', 'purpose-mek-icin', 'if-se'];

function pickExplainLine(card: SprintCardInput, targetTag: GrammarTagId, targetWordIndex: number | null): string {
  const xTokens = xraySentence(card.tr, card.breakdown, targetTag);
  const chosen = (targetWordIndex != null ? xTokens.find(t => t.wordIndex === targetWordIndex) : null)
    ?? xTokens.find(t => t.isTarget && t.endingsText);
  if (chosen && chosen.endingsText) {
    const meaning = chosen.endingsMeaning || SHORT_MEANING[targetTag];
    return `${chosen.root} · ${chosen.endingsText} → ${meaning}`;
  }
  if (card.breakdown?.length) {
    for (const e of card.breakdown) {
      if (!e.parts) continue;
      const x = explain(e.w, e.parts, e.base ?? '');
      if (x.split && x.split.endings.length) {
        return `${x.split.root} · ${x.split.endings.map(g => g.text).join('')} → ${x.split.endings.map(g => g.meaning).join(' + ')}`;
      }
    }
  }
  return GRAMMAR_BY_ID[targetTag].label;
}

function findPlainNegWord(card: SprintCardInput): { wordIndex: number; text: string; line: string } | null {
  if (!card.breakdown?.length) return null;
  for (let i = 0; i < card.breakdown.length; i++) {
    const e = card.breakdown[i];
    if (!e.base || !/(?:mak|mek)$/.test(lower(e.base))) continue;
    const parts = lower(e.parts ?? '');
    if (!PLAIN_NEG_RE.test(parts) && !/\b(?:not|negative|negation|never)\b/.test(lower(e.parts ?? ''))) continue;
    if (/(?:[ae]m[ae]|cant|cannot|couldnt|unable|inability|\bcan\b|\bable\b)/.test(parts) || /\b(?:cant|cannot|couldnt|unable)\b/.test(lower(e.meaning ?? ''))) continue;
    const x = explain(e.w, e.parts ?? '', e.base);
    const line = x.split && x.split.endings.length
      ? `${x.split.root} · ${x.split.endings.map(g => g.text).join('')} → plain "not" (no -e-/-a- ability sound)`
      : `${e.w} (${e.meaning ?? 'negative verb'}) → plain "not"`;
    return { wordIndex: i, text: e.w, line };
  }
  return null;
}

function orderedChoices(correct: string, distractor: string, seed: number): { choices: [string, string]; correctIndex: 0 | 1 } {
  return (seed & 1) === 0
    ? { choices: [correct, distractor], correctIndex: 0 }
    : { choices: [distractor, correct], correctIndex: 1 };
}

function pickFromGroup(
  card: SprintCardInput,
  tags: GrammarTagId[],
  group: readonly GrammarTagId[],
  promptPrefix: string,
  mode: SprintMode,
  seed: number,
): SprintQuestion | null {
  const present = group.filter(t => tags.includes(t));
  if (!present.length) return null;
  const trueTag = present[seed % present.length];
  const absent = group.filter(t => t !== trueTag && !tags.includes(t));
  if (!absent.length) return null;
  const falseTag = absent[(seed >> 2) % absent.length];

  const xTokens = xraySentence(card.tr, card.breakdown, trueTag);
  const target = xTokens.find(t => t.isTarget) ?? null;
  const targetWordIndex = target && target.wordIndex >= 0 ? target.wordIndex : null;
  const prompt = target
    ? `What does the highlighted word “${target.word}” mean here?`
    : promptPrefix;

  const { choices, correctIndex } = orderedChoices(SHORT_MEANING[trueTag], SHORT_MEANING[falseTag], seed);
  return {
    id: card.id,
    mode,
    tr: card.tr,
    occ: card.occ,
    colloquial: card.colloquial,
    literal: card.literal,
    prompt,
    targetWordIndex,
    choices,
    correctIndex,
    tag: trueTag,
    explainLine: pickExplainLine(card, trueTag, targetWordIndex),
  };
}

export function buildSprintQuestion(card: SprintCardInput, mode: SprintMode, seed: number): SprintQuestion | null {
  if (!card.breakdown?.length) return null;
  const tags = detectGrammarTags(card.tr, card.breakdown);
  const actualMode: Exclude<SprintMode, 'mixed'> = mode === 'mixed'
    ? (['cant-vs-not', 'cases', 'have-to', 'clauses'] as const)[Math.abs(seed) % 4]
    : mode;

  if (actualMode === 'cant-vs-not') {
    if (tags.includes('cant-eme')) {
      const target = xraySentence(card.tr, card.breakdown, 'cant-eme').find(t => t.isTarget);
      const wi = target && target.wordIndex >= 0 ? target.wordIndex : null;
      const { choices, correctIndex } = orderedChoices("Can't / couldn't (unable)", 'Just "not" (won’t / didn’t / don’t)', seed);
      return {
        id: card.id,
        mode: 'cant-vs-not',
        tr: card.tr,
        occ: card.occ,
        colloquial: card.colloquial,
        literal: card.literal,
        prompt: target ? `Is “${target.word}” saying plain "not" or "can’t"?` : 'Is the verb saying plain "not" or "can’t"?',
        targetWordIndex: wi,
        choices,
        correctIndex,
        tag: 'cant-eme',
        explainLine: pickExplainLine(card, 'cant-eme', wi),
      };
    }
    const plain = findPlainNegWord(card);
    if (plain && !tags.includes('can-ebil')) {
      const { choices, correctIndex } = orderedChoices('Just "not" (won’t / didn’t / don’t)', "Can't / couldn't (unable)", seed);
      return {
        id: card.id,
        mode: 'cant-vs-not',
        tr: card.tr,
        occ: card.occ,
        colloquial: card.colloquial,
        literal: card.literal,
        prompt: `Is “${plain.text}” saying plain "not" or "can’t"?`,
        targetWordIndex: plain.wordIndex,
        choices,
        correctIndex,
        tag: 'cant-eme',
        explainLine: plain.line,
      };
    }
    // Fallback in mixed mode if this card didn't match cant-vs-not cleanly.
    if (mode !== 'mixed') return null;
  }

  if (actualMode === 'cases' || mode === 'mixed') {
    const q = pickFromGroup(card, tags, CASE_TAGS, 'Which noun ending role appears here?', 'cases', seed);
    if (q) return q;
  }
  if (actualMode === 'have-to' || mode === 'mixed') {
    const q = pickFromGroup(card, tags, ABILITY_TAGS, 'Which verb meaning fits this line?', 'have-to', seed);
    if (q) return q;
  }
  if (actualMode === 'clauses' || mode === 'mixed') {
    const q = pickFromGroup(card, tags, CLAUSE_TAGS, 'How are the parts of this sentence connected?', 'clauses', seed);
    if (q) return q;
  }
  return null;
}
