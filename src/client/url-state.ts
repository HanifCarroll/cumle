// Bidirectional sync between active view, filters, reader state, and URL query parameters.
import { isGrammarTag, type GrammarTagId } from '../shared/grammar';

export type ViewName = 'cards' | 'episodes' | 'sprint' | 'lessons';
export type GlossMode = 'unknown' | 'all' | 'off';

export type FilterState = {
  levels: string[];
  types: string[];
  ep: string;
  len: string;
  tag: GrammarTagId | '';
  watchedOnly: boolean;
  watchedMax: number;
  sort: 'smart' | 'shuffle';
  autoplay: boolean;
};

export type UrlAppState = {
  view: ViewName;
  filters: FilterState;
  xray: boolean;
  prepEp: number | null;
  readerEp: number | null;
  readerGloss: GlossMode;
  lesson: GrammarTagId | null;
};

const VIEWS: readonly ViewName[] = ['cards', 'episodes', 'sprint', 'lessons'];
const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
const TYPES = ['statement', 'question', 'imperative', 'exclamation', 'interjection', 'fragment'];
const LENS = new Set(['short', 'medium', 'long']);
const PARAM_KEYS = ['view', 'tag', 'len', 'levels', 'types', 'ep', 'watched', 'sort', 'xray', 'prep', 'gloss', 'lesson'];

const parseEpNum = (v: string | null): number | null => {
  if (!v || !/^[1-9]\d{0,2}$/.test(v)) return null;
  const n = Number(v);
  return n >= 1 && n <= 104 ? n : null;
};

const pickList = (v: string | null, allowed: string[], fallback: string[]) => {
  if (!v) return [...fallback];
  const raw = v.split(',').map(s => s.trim()).filter(Boolean);
  const picked = allowed.filter(x => raw.includes(x));
  return picked.length ? picked : [...fallback];
};

export function hasUrlAppParams(search: string): boolean {
  const q = new URLSearchParams(search);
  return PARAM_KEYS.some(k => q.has(k));
}

export function parseUrlState(
  search: string,
  defaults: FilterState,
  fallback: Partial<UrlAppState> = {},
): UrlAppState {
  const q = new URLSearchParams(search);
  const rawView = q.get('view');
  const view: ViewName = rawView && (VIEWS as readonly string[]).includes(rawView) ? (rawView as ViewName) : 'cards';

  const epNum = parseEpNum(q.get('ep'));
  const watchedNum = parseEpNum(q.get('watched'));
  const prepNum = parseEpNum(q.get('prep'));
  const tagRaw = q.get('tag');
  const lenRaw = q.get('len');
  const lessonRaw = q.get('lesson');
  const glossRaw = q.get('gloss');

  const baseFilters = defaults;
  const filters: FilterState = {
    levels: pickList(q.get('levels'), LEVELS, baseFilters.levels),
    types: pickList(q.get('types'), TYPES, baseFilters.types),
    ep: view === 'cards' && epNum ? String(epNum) : '',
    len: lenRaw && LENS.has(lenRaw) ? lenRaw : '',
    tag: isGrammarTag(tagRaw) ? tagRaw : '',
    watchedOnly: Boolean(watchedNum) && !(view === 'cards' && epNum),
    watchedMax: watchedNum ?? fallback.filters?.watchedMax ?? baseFilters.watchedMax,
    sort: q.get('sort') === 'shuffle' ? 'shuffle' : 'smart',
    autoplay: fallback.filters?.autoplay ?? baseFilters.autoplay,
  };

  const xrayRaw = q.get('xray');
  const xray = xrayRaw === '1' ? true : xrayRaw === '0' ? false : false;
  const readerGloss: GlossMode = glossRaw === 'all' || glossRaw === 'off' ? glossRaw : 'unknown';

  return {
    view,
    filters,
    xray,
    prepEp: view === 'cards' ? prepNum : null,
    readerEp: view === 'episodes' ? epNum : null,
    readerGloss,
    lesson: view === 'lessons' && isGrammarTag(lessonRaw) ? lessonRaw : null,
  };
}

export function serializeUrlState(state: UrlAppState, defaults: FilterState): string {
  const q = new URLSearchParams();
  if (state.view !== 'cards') q.set('view', state.view);

  if (state.view === 'cards') {
    if (state.prepEp != null) {
      q.set('prep', String(state.prepEp));
    } else {
      if (state.filters.tag) q.set('tag', state.filters.tag);
      if (state.filters.len) q.set('len', state.filters.len);
      if (state.filters.levels.join(',') !== defaults.levels.join(',')) q.set('levels', state.filters.levels.join(','));
      if (state.filters.types.join(',') !== defaults.types.join(',')) q.set('types', state.filters.types.join(','));
      if (state.filters.ep) q.set('ep', state.filters.ep);
      else if (state.filters.watchedOnly) q.set('watched', String(state.filters.watchedMax));
      if (state.filters.sort !== defaults.sort) q.set('sort', state.filters.sort);
    }
    if (state.xray) q.set('xray', '1');
  } else if (state.view === 'episodes') {
    if (state.readerEp != null) q.set('ep', String(state.readerEp));
    if (state.readerGloss !== 'unknown') q.set('gloss', state.readerGloss);
    if (state.xray) q.set('xray', '1');
  } else if (state.view === 'sprint') {
    if (state.filters.watchedOnly) q.set('watched', String(state.filters.watchedMax));
  } else if (state.view === 'lessons') {
    if (state.lesson) q.set('lesson', state.lesson);
  }

  const str = q.toString();
  return str ? `?${str}` : '';
}
