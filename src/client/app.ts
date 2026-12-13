// The study UI: Turkish sentence → one-step reveal (meanings, grammar chips, English) → Again / Know it,
// plus real show audio & frames, i+1 ordering, Episode Reader & Prep, Ending X-Ray, 60s Sprints, and grammar lessons.
import { createChatController, type ChatContextPayload } from './chat-ui';
import { createEpisodesController } from './episodes-ui';
import { GRAMMAR_BY_ID, GRAMMAR_TAGS, isGrammarTag, type GrammarGroup, type GrammarTagId } from '../shared/grammar';
import { LESSONS } from '../shared/lessons';
import { createClipPlayer, pickOcc, spriteFrame, type MediaMeta, type OccTuple } from './media-player';
import { outbox, type Answer } from './outbox';
import { explain } from '../shared/parts';
import { hasUrlAppParams, parseUrlState, serializeUrlState, type FilterState, type ViewName } from './url-state';
import { createSprintController } from './sprint-ui';
import { extractLemmas, normalizeLemma } from '../shared/vocab';
import { pieces, type Piece } from '../shared/words';
import { xraySentence } from '../shared/xray';

type Entry = { w: string; base?: string; meaning?: string; parts?: string };
type Card = {
  id: number;
  tr: string;
  literal: string;
  colloquial: string;
  level: string;
  type: string;
  words: number;
  eps: number[];
  occ: OccTuple[];
  n_occ: number;
  breakdown: Entry[] | null;
  tags?: GrammarTagId[];
  unknownLemmas?: string[];
  knownCount?: number;
  review: null | { due: number; interval: number; reps: number; last: number };
};
type Meta = {
  episodes: [number, number][];
  levels: Record<string, number>;
  types: Record<string, number>;
  tags?: Record<string, number>;
  media?: MediaMeta | null;
  knownWords?: number;
};
type Filters = FilterState;

// == State, storage & DOM helpers ===============================================================

const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
const TYPES = ['statement', 'question', 'imperative', 'exclamation', 'interjection', 'fragment'];
const LENS: [string, string, string][] = [['', 'Any', ''], ['short', '1–4', ''], ['medium', '5–9', ''], ['long', '10+', '']];
const GROUPS: readonly GrammarGroup[] = ['Core tenses and questions', 'Noun endings', 'Verbs, wants, and ability', 'Connecting clauses'];
const DEFAULTS: Filters = { levels: ['A1', 'A2'], types: TYPES.filter(t => t !== 'fragment'), ep: '', len: '', tag: '', watchedOnly: false, watchedMax: 63, sort: 'smart', autoplay: false };
const FILTERS_KEY = 'cumle.filters', META_KEY = 'cumle.meta', STUDIED_KEY = 'cumle.studied', XRAY_KEY = 'cumle.xray';
const BATCH = 20, LOW_WATER = 6, DEBOUNCE_MS = 150;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const num = (n: number) => n.toLocaleString('en-US');
const stored = <T>(key: string, fallback: T): T => { try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback; } catch { return fallback; } };
const store = (key: string, value: unknown) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode */ } };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function loadFilters(): Filters {
  const f = stored<Partial<Filters>>(FILTERS_KEY, {});
  const pick = (v: unknown, allowed: string[], fallback: string[]) => { const a = Array.isArray(v) ? allowed.filter(x => v.includes(x)) : []; return a.length ? a : fallback; };
  const watchedMax = typeof f.watchedMax === 'number' && Number.isInteger(f.watchedMax) && f.watchedMax >= 1 && f.watchedMax <= 104 ? f.watchedMax : 63;
  return {
    levels: pick(f.levels, LEVELS, DEFAULTS.levels),
    types: pick(f.types, TYPES, DEFAULTS.types),
    ep: /^[1-9]\d{0,2}$/.test(String(f.ep)) ? String(f.ep) : '',
    len: LENS.some(l => l[0] === f.len) ? f.len! : '',
    tag: isGrammarTag(f.tag) ? f.tag : '',
    watchedOnly: Boolean(f.watchedOnly),
    watchedMax,
    sort: f.sort === 'shuffle' ? 'shuffle' : 'smart',
    autoplay: Boolean(f.autoplay),
  };
}

let filters = loadFilters();
let studied = new Set<string>(stored<string[]>(STUDIED_KEY, []));
let xrayOn = Boolean(stored<boolean>(XRAY_KEY, false));
let view: ViewName = 'cards';
let openLessonPage: GrammarTagId | null = null;
let drawerTag: GrammarTagId | null = null;

let prepEp: number | null = null;
let prepKnownShare: number | null = null;

type EditDraft = { tr: string; colloquial: string; literal: string; level: string; type: string; breakdown: Entry[] };
let queue: Card[] = [], revealed = false, selected = -1, lastRenderedCardId: number | null = null;
let editing = false, confirmDelete = false, editSaving = false, editError = '', editBdOpen = false;
let editDraft: EditDraft = { tr: '', colloquial: '', literal: '', level: 'A1', type: 'statement', breakdown: [] };
let total: number | null = 0, dueLeft = 0, state: 'loading' | 'ready' | 'error' = 'loading';
let generation = 0, inFlight: AbortController | null = null, loading = false, exhausted = false, cursor = 0, debounce = 0, dirty = false;
let stale = false, recheck = false;
const knownSet = new Set<string>();

const box = outbox(localStorage);
const pending: Answer[] = box.all();
const answered = new Map<number, number>(pending.map(a => [a.id, Infinity]));
let sending = false, dropped = 0, acks = 0, saving = false;

let episodesCtrl: ReturnType<typeof createEpisodesController>;
let chatCtrl: ReturnType<typeof createChatController>;
let sprintCtrl: ReturnType<typeof createSprintController>;

function syncUrl(push = false) {
  const epState = episodesCtrl?.getState();
  const nextSearch = serializeUrlState({
    view,
    filters,
    xray: xrayOn,
    prepEp,
    readerEp: epState ? epState.ep : null,
    readerGloss: epState ? epState.glossMode : 'unknown',
    lesson: openLessonPage,
  }, DEFAULTS);
  if (window.location.search === nextSearch) return;
  const nextUrl = window.location.pathname + nextSearch;
  if (push) history.pushState(null, '', nextUrl);
  else history.replaceState(null, '', nextUrl);
}

const player = createClipPlayer(() => {
  if (view === 'cards') render(false);
  else if (view === 'episodes') episodesCtrl?.rerender();
  else if (view === 'sprint') sprintCtrl?.rerender();
});

// == Review sync outbox & card queue ============================================================

function syncStatus(failing = false) {
  $('sync').textContent = failing ? `Not saved yet: ${pending.length} ${pending.length === 1 ? 'answer' : 'answers'}. Retrying…` : dropped ? `${dropped} ${dropped === 1 ? 'answer' : 'answers'} couldn't be saved.` : '';
}

async function flush() {
  if (sending) return;
  sending = true;
  let wait = 1000;
  while (pending.length) {
    const a = pending[0];
    try {
      const res = await fetch('/api/review', { method: 'POST', body: JSON.stringify(a), headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', keepalive: true });
      if (!res.ok && res.status !== 400 && res.status !== 404) throw new Error(String(res.status));
      if (res.ok) {
        const ack = (await res.json()) as { last: number; knownWords?: number };
        answered.set(a.id, ack.last);
        if (ack.knownWords != null) {
          const meta = getMeta();
          store(META_KEY, { ...meta, knownWords: ack.knownWords });
          paintOrderHint(meta.knownWords);
        }
      } else { dropped++; answered.delete(a.id); }
      box.remove(a); pending.shift(); acks++; wait = 1000;
      syncStatus();
      if (!pending.length && recheck) void load(false);
    } catch {
      syncStatus(true);
      await sleep(wait);
      wait = Math.min(wait * 2, 30_000);
    }
  }
  sending = false;
  if (saving) { saving = false; advance(); }
}

function answer(result: 'again' | 'known') {
  const c = queue[0];
  if (!c || saving) return;
  player.stop();
  const seen = c.review?.last ?? 0;
  const a: Answer = { id: c.id, result, seen };
  if (result === 'known' && c.breakdown?.length) {
    for (const lem of extractLemmas(c.breakdown)) knownSet.add(lem);
  }
  answered.set(c.id, Infinity);
  pending.push(a);
  saving = !box.add(a);
  void flush();
  if (saving) render(false); else advance();
}

function clearEditState() {
  editing = false; confirmDelete = false; editSaving = false; editError = ''; editBdOpen = false;
}

function advance() {
  const c = queue.shift();
  saving = false; revealed = false; selected = -1; clearEditState();
  if (c?.review) dueLeft = Math.max(0, dueLeft - 1);
  if (!prepEp) {
    if (!queue.length) exhausted = false;
    if (queue.length <= LOW_WATER) void load(false);
  }
  render(true);
}

function invalidate() {
  inFlight?.abort(); generation++;
  player.stop();
  loading = false; exhausted = false; recheck = false; cursor = 0;
  queue = []; revealed = false; selected = -1; saving = false; clearEditState();
}
const setStale = (on: boolean) => { stale = on; $('card').classList.toggle('stale', on); };

function syncKnownFromCards(cards: Card[]) {
  for (const c of cards) {
    if (!c.unknownLemmas || !c.breakdown) continue;
    const unk = new Set(c.unknownLemmas);
    for (const lem of extractLemmas(c.breakdown)) {
      if (!unk.has(lem)) knownSet.add(lem);
    }
  }
}

async function startPrep(ep: number, push = true) {
  prepEp = ep;
  prepKnownShare = null;
  setView('cards', { skipUrl: true });
  syncUrl(push);
  invalidate();
  state = 'loading';
  render(false);
  try {
    const res = await fetch(`/api/episode/${ep}/prep?limit=20`, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(String(res.status));
    const data = (await res.json()) as { ep: number; totalLines: number; knownWordShare: number; cards: Card[] };
    prepKnownShare = Math.round(data.knownWordShare * 100);
    syncKnownFromCards(data.cards);
    queue = data.cards;
    total = data.cards.length;
    dueLeft = 0;
    exhausted = true;
    state = 'ready';
    render(true);
  } catch {
    state = 'error';
    render(false);
  }
}

function exitPrep(openEp?: number) {
  const backEp = openEp ?? prepEp;
  prepEp = null;
  prepKnownShare = null;
  if (openEp != null) {
    episodesCtrl.open(backEp ?? undefined);
    setView('episodes', { push: true });
  } else {
    syncUrl(true);
    void load(true);
  }
}

async function load(replace: boolean) {
  if (prepEp != null) return;
  if (replace) invalidate();
  else if (loading || exhausted) return;
  const mine = generation, ctl = new AbortController();
  inFlight = ctl; loading = true;
  if (!queue.length && !stale) { state = 'loading'; render(false); }
  try {
    let waiting = false;
    for (;;) {
      const q = new URLSearchParams({
        levels: filters.levels.join(','),
        types: filters.types.join(','),
        sort: filters.sort,
        limit: String(BATCH),
      });
      if (filters.ep) q.set('ep', filters.ep);
      else if (filters.watchedOnly) q.set('maxEp', String(filters.watchedMax));
      if (filters.len) q.set('len', filters.len);
      if (filters.tag) q.set('tag', filters.tag);
      if (filters.sort === 'shuffle' && cursor) q.set('after', String(cursor));
      if (filters.sort === 'smart' && queue.length) q.set('exclude', queue.map(c => c.id).slice(0, 50).join(','));
      const acksBefore = acks, cursorBefore = cursor;
      const res = await fetch(`/api/cards?${q}`, { signal: ctl.signal, credentials: 'same-origin' });
      if (!res.ok) throw new Error(String(res.status));
      const r = (await res.json()) as { cards: Card[]; due: number; total: number | null };
      if (mine !== generation) return;
      syncKnownFromCards(r.cards);
      const have = new Set(queue.map(c => c.id));
      const fresh = r.cards.filter(c => {
        if (have.has(c.id)) return false;
        if (answered.has(c.id) && (c.review?.last ?? 0) < answered.get(c.id)!) { waiting = true; return false; }
        return true;
      });
      if (filters.sort === 'shuffle') {
        for (const c of r.cards) if (!c.review) cursor = Math.max(cursor, c.id);
      }
      total = r.total; dueLeft = r.due; state = 'ready';
      if (!fresh.length) {
        if (filters.sort === 'shuffle' && cursor > cursorBefore) continue;
        if (waiting && !pending.length && acks !== acksBefore) { waiting = false; cursor = 0; continue; }
        recheck = waiting && pending.length > 0;
      }
      exhausted = !fresh.length;
      const front = queue[0]?.id;
      queue.push(...fresh);
      loading = false; setStale(false);
      render(queue[0]?.id !== front);
      return;
    }
  } catch {
    if (mine !== generation || ctl.signal.aborted) return;
    loading = false; setStale(false);
    if (!queue.length) { state = 'error'; render(false); }
  }
}

function filtersChanged(skipUrl = false) {
  prepEp = null;
  prepKnownShare = null;
  store(FILTERS_KEY, filters);
  if (!skipUrl) syncUrl(false);
  paintFilters();
  invalidate();
  setStale(true);
  $('match').textContent = 'Counting…';
  const quiet = !debounce;
  clearTimeout(debounce);
  debounce = window.setTimeout(() => { debounce = 0; if (dirty) void load(true); dirty = false; }, DEBOUNCE_MS);
  if (quiet) void load(true); else dirty = true;
}

// ---- Rendering ----
const clock = (ms: number) => { const s = Math.floor(ms / 1000), h = Math.floor(s / 3600); return `${h ? `${h}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}` : Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const days = (d: number) => (d < 1.5 ? '1 day' : d < 45 ? `${Math.round(d)} days` : d < 540 ? `${Math.round(d / 30)} months` : `${Math.round(d / 365)} years`);
const getMeta = (): Meta => stored<Meta>(META_KEY, { episodes: [], levels: {}, types: {}, tags: {}, media: null });

function wordInfo(c: Card, tr: Piece[], lit: Piece[]): (Entry | null)[] {
  const n = tr.filter(p => p.word).length;
  if (c.breakdown?.length === n) return c.breakdown;
  if (lit.filter(p => p.word).length === n) return lit.filter(p => p.word).map(p => ({ w: '', meaning: p.word }));
  return Array(n).fill(null);
}

function wordCard(word: string, e: Entry): string {
  const lemma = normalizeLemma(e.base || e.w || word);
  const isKnown = lemma ? knownSet.has(lemma) : false;
  const x = explain(word, e.parts ?? '', e.base ?? '');
  const from = e.base && e.base.toLocaleLowerCase('tr') !== word.toLocaleLowerCase('tr') ? `<span class="base">from <i lang="tr">${esc(e.base)}</i></span>` : '';
  const row = (cls: string, text: string, meaning: string) => `<li class="${cls}"><b lang="tr">${esc(text)}</b><span>${esc(meaning)}</span></li>`;
  const split = x.split ? `<ul class="split">${row('root', x.split.root, x.split.rootMeaning)}${x.split.endings.map(g => row('end', g.text, g.meaning)).join('')}</ul>` : '';
  const knowBtn = lemma
    ? `<button class="know-word-btn${isKnown ? ' on' : ''}" type="button" data-lemma="${esc(lemma)}" data-known="${isKnown ? '0' : '1'}">${isKnown ? 'Known word ✓' : 'Know word'}</button>`
    : '';
  const askBtn = `<button class="ask-word-btn" type="button" data-act="ask-word" data-ask="${esc(word)}">Ask</button>`;
  return `<div class="wordcard" id="wordcard">
      <div class="head"><strong lang="tr">${esc(word)}</strong>${from}<span class="word-actions">${knowBtn}${askBtn}</span></div>
      <p class="meaning">${esc(e.meaning)}</p>${split}${x.text ? `<p class="parts">${esc(x.text)}</p>` : ''}${x.note ? `<p class="parts note-line">${esc(x.note)}</p>` : ''}</div>`;
}

async function toggleLemma(lemma: string, known: boolean) {
  if (known) knownSet.add(lemma);
  else knownSet.delete(lemma);
  for (const c of queue) {
    if (!c.breakdown) continue;
    const lemmas = extractLemmas(c.breakdown);
    c.unknownLemmas = lemmas.filter(l => !knownSet.has(l));
    c.knownCount = lemmas.length - c.unknownLemmas.length;
  }
  render(false);
  try {
    const res = await fetch('/api/lemma', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ lemma, known }),
    });
    if (res.ok) {
      const data = (await res.json()) as { knownWords?: number };
      const meta = getMeta();
      if (data.knownWords != null) {
        store(META_KEY, { ...meta, knownWords: data.knownWords });
        paintOrderHint(data.knownWords);
      }
    }
  } catch { /* optimistic update stays */ }
}

// == Flashcard rendering, word cards & inline edit ===============================================

function activeFilterChips(): { key: string; label: string; accent?: boolean }[] {
  const chips: { key: string; label: string; accent?: boolean }[] = [];
  if (filters.tag) chips.push({ key: 'tag', label: GRAMMAR_BY_ID[filters.tag].chip, accent: true });
  if (filters.len) {
    const map: Record<string, string> = { short: 'Short 1–4', medium: 'Medium 5–9', long: 'Long 10+' };
    chips.push({ key: 'len', label: map[filters.len] ?? filters.len });
  }
  if (filters.levels.join(',') !== DEFAULTS.levels.join(',')) {
    chips.push({ key: 'levels', label: filters.levels.join(' · ') });
  }
  if (filters.ep) chips.push({ key: 'ep', label: `Episode ${filters.ep}` });
  else if (filters.watchedOnly) chips.push({ key: 'watched', label: `Watched ≤ ${filters.watchedMax}` });
  if (filters.types.join(',') !== DEFAULTS.types.join(',')) chips.push({ key: 'types', label: `Types (${filters.types.length})` });
  if (filters.sort === 'shuffle') chips.push({ key: 'sort', label: 'Shuffle' });
  if (filters.autoplay) chips.push({ key: 'autoplay', label: 'Auto-play' });
  return chips;
}

function paintBars() {
  const prepBar = $('prep-bar');
  if (prepEp != null) {
    prepBar.hidden = false;
    const share = prepKnownShare != null ? ` · ~${prepKnownShare}% known words` : '';
    prepBar.innerHTML = `<span>Pre-Watch Prep: <strong>Episode ${prepEp}</strong> · ${queue.length} left${share}</span><span class="bar-actions"><button class="link" type="button" id="prep-open-ep">Open Episode ${prepEp}</button><button class="link" type="button" id="prep-exit">Exit prep</button></span>`;
  } else {
    prepBar.hidden = true;
    prepBar.innerHTML = '';
  }

  const bar = $('active-chips');
  if (prepEp != null) { bar.hidden = true; bar.innerHTML = ''; return; }
  const chips = activeFilterChips();
  if (!chips.length) { bar.hidden = true; bar.innerHTML = ''; return; }
  bar.hidden = false;
  const lessonLink = filters.tag
    ? `<button class="link" type="button" data-open-lesson="${esc(filters.tag)}">Read lesson</button>`
    : '';
  const levelContext = chips.every(c => c.key !== 'levels')
    ? `<button class="filter-chip" type="button" data-open-filters>${esc(filters.levels.join('–'))}</button>`
    : '';
  bar.innerHTML = chips.map(ch =>
    `<button class="filter-chip${ch.accent ? ' accent' : ''}" type="button" data-clear="${esc(ch.key)}"><span>${esc(ch.label)}</span><span class="x" aria-hidden="true">×</span></button>`
  ).join('') + levelContext + lessonLink + '<button class="link" type="button" data-clear="all">Reset</button>';
}

function toggleXray() {
  xrayOn = !xrayOn;
  store(XRAY_KEY, xrayOn);
  syncUrl(false);
  if (view === 'cards') render(false);
  else if (view === 'episodes') episodesCtrl.rerender();
}

function render(entering: boolean, justRevealed = false) {
  paintBars();
  const el = $('card'), c = queue[0], meta = getMeta();
  const nextCardId = c?.id ?? null;
  if (lastRenderedCardId !== null && nextCardId !== lastRenderedCardId) {
    clearEditState();
    chatCtrl?.reset();
  }
  lastRenderedCardId = nextCardId;
  if (state === 'ready') {
    if (prepEp != null) {
      $('summary').textContent = `Prep Ep ${prepEp} · ${queue.length} left`;
    } else if (total === null) {
      $('summary').textContent = `Up to Ep ${filters.watchedMax}${dueLeft ? ` · ${num(dueLeft)} due` : ''}`;
      $('match').innerHTML = `Showing episodes <b>1–${filters.watchedMax}</b>`;
    } else {
      $('summary').textContent = `${num(total)} ${total === 1 ? 'sentence' : 'sentences'}${dueLeft ? ` · ${num(dueLeft)} due` : ''}`;
      $('match').innerHTML = `<b>${num(total)}</b> ${total === 1 ? 'sentence matches' : 'sentences match'}`;
    }
  } else {
    $('summary').textContent = '';
  }

  el.classList.toggle('enter', entering);
  if (!c) {
    if (prepEp != null && state === 'ready') {
      el.innerHTML = `<div class="note"><p>You finished Pre-Watch Prep for Episode ${prepEp}.</p><div class="row-actions"><button class="primary" type="button" data-act="prep-open">Read Episode ${prepEp}</button><button class="ghost" type="button" data-act="prep-exit">Back to main deck</button></div></div>`;
      return;
    }
    el.innerHTML = recheck ? '<p class="note">Saving your answers…</p>' : state === 'loading' || loading ? '<p class="note">Loading…</p>'
      : state === 'error' ? '<div class="note"><p>Couldn\'t load cards. Check your connection.</p><button class="ghost" data-act="retry">Try again</button></div>'
      : (total === 0 || (total === null && !dueLeft)) ? '<div class="note"><p>No sentences match these filters.</p><button class="ghost" data-act="reset">Reset filters</button></div>'
      : '<div class="note"><p>You\'ve answered every card that is ready for these filters. Cards you marked Again come back after a minute.</p><button class="ghost" data-act="retry">Check again</button></div>';
    return;
  }

  const tr = pieces(c.tr), lit = pieces(c.literal), info = wordInfo(c, tr, lit);
  const aligned = lit.filter(p => p.word).length === info.length;
  const preferredEp = prepEp ?? (filters.ep ? Number(filters.ep) : undefined);
  const mediaOcc = pickOcc(c.occ, meta.media ?? null, preferredEp);
  const [ep, start, end] = mediaOcc ?? c.occ[0] ?? [c.eps[0], 0, 2000];
  const more = c.eps.length > 1 ? ` · +${c.eps.length - 1} more ${c.eps.length === 2 ? 'episode' : 'episodes'}` : '';

  const xrayToks = xrayOn ? xraySentence(c.tr, c.breakdown?.length === tr.filter(p => p.word).length ? c.breakdown : null, filters.tag || undefined) : null;
  const xrayMap = xrayToks ? new Map(xrayToks.filter(t => t.wordIndex >= 0).map(t => [t.wordIndex, t])) : null;

  let i = -1;
  const sentence = tr.map(p => {
    if (!p.word) return esc(p.pre);
    i++;
    const gloss = revealed && info[i] ? `<span class="gloss">${esc(info[i]!.meaning)}</span>` : '';
    const xt = xrayMap?.get(i);
    const labelHtml = xt && xt.endingsText
      ? `${esc(xt.root)}<span class="xray-end${xt.isTarget ? ' xray-target' : ''}">${esc(xt.endingsText)}</span>`
      : esc(p.word);
    const lemma = info[i] ? normalizeLemma(info[i]!.base || info[i]!.w || p.word) : '';
    const isUnknown = lemma ? !knownSet.has(lemma) : false;
    const cls = `w${i === selected ? ' on' : ''}${isUnknown && !xrayOn ? ' is-new' : ''}`;
    const word = info[i] ? `<button class="${cls}" data-word="${i}" aria-expanded="${i === selected}">${labelHtml}</button>` : labelHtml;
    return `<span class="pair"><span class="tok">${esc(p.pre)}${word}${esc(p.post)}</span>${gloss}</span>`;
  }).join(' ');

  const plain = c.breakdown?.length === info.length;
  const s = info[selected], word = tr.filter(p => p.word)[selected]?.word;
  const wordcard = !s || !word ? '' : wordCard(word, s);
  let j = -1;
  const literal = lit.map(p => (p.word && aligned ? `<span class="c${++j === selected ? ' on' : ''}" data-word="${j}">${esc(p.pre + p.word + p.post)}</span>` : esc(p.pre + p.word + p.post))).join(' ');
  const next = c.review && c.review.interval > 0 ? c.review.interval * 2.5 : 1;
  const size = c.tr.length > 160 ? ' longer' : c.tr.length > 70 ? ' long' : '';
  const tagsHtml = revealed && c.tags?.length
    ? `<div class="tag-chips">${c.tags.map(t => `<button class="tag-chip" type="button" data-open-lesson="${esc(t)}">${esc(GRAMMAR_BY_ID[t].chip)}</button>`).join('')}</div>`
    : '';

  const unkList = c.breakdown
    ? extractLemmas(c.breakdown).filter(l => !knownSet.has(l))
    : (c.unknownLemmas ?? []);
  const i1Pill = c.breakdown
    ? (unkList.length === 1
      ? '<span class="i1-pill match">i+1 · 1 new</span>'
      : unkList.length === 0
        ? '<span class="i1-pill known">All known</span>'
        : `<span class="i1-pill" title="Fewest unknown words available for your current filters">${unkList.length} new</span>`)
    : '';

  let mediaHtml = '';
  if (mediaOcc && meta.media) {
    const f = spriteFrame(mediaOcc, meta.media);
    const clipId = `card-${c.id}-${ep}-${start}`;
    const slowId = `card-slow-${c.id}-${ep}-${start}`;
    const pst = player.state();
    const playBusy = pst.id === clipId && pst.status === 'loading';
    const playOn = pst.id === clipId && pst.status === 'playing';
    const slowBusy = pst.id === slowId && pst.status === 'loading';
    const slowOn = pst.id === slowId && pst.status === 'playing';
    mediaHtml = `<div class="scene-box">
      <div class="scene-frame" style="background-image:url('${esc(f.url)}');background-size:${f.bgSize};background-position:${f.bgPos}" aria-label="Scene from Episode ${ep} at ${f.timeLabel}">
        <div class="scene-actions">
          <button class="play-pill${playOn ? ' playing' : ''}" type="button" data-act="play">${playBusy ? 'Loading…' : playOn ? '■ Stop' : '▶ Play'}</button>
          <button class="play-pill slow${slowOn ? ' playing' : ''}" type="button" data-act="play-slow">${slowBusy ? '…' : slowOn ? '■' : '0.8×'}</button>
        </div>
      </div>
    </div>`;
  }

  if (editing) {
    const bdRows = editDraft.breakdown.map((entry, idx) => `
      <div class="edit-bd-row">
        <input type="text" placeholder="Word" aria-label="Word" lang="tr" data-bd-idx="${idx}" data-bd-field="w" value="${esc(entry.w)}">
        <input type="text" placeholder="Root" aria-label="Root" lang="tr" data-bd-idx="${idx}" data-bd-field="base" value="${esc(entry.base ?? '')}">
        <input type="text" placeholder="Meaning" aria-label="Meaning" data-bd-idx="${idx}" data-bd-field="meaning" value="${esc(entry.meaning ?? '')}">
        <input type="text" placeholder="Parts" aria-label="Parts" data-bd-idx="${idx}" data-bd-field="parts" value="${esc(entry.parts ?? '')}">
        <button type="button" class="ghost edit-bd-del" data-act="bd-remove" data-bd-idx="${idx}" aria-label="Remove word" ${editSaving ? 'disabled' : ''}>×</button>
      </div>`).join('');
    el.innerHTML = `
      <div class="meta">
        <span class="badge">${esc(c.level)}</span>
        <span>${esc(c.type)}</span>
        <span>Episode ${esc(ep)} · ${clock(start)}${more}</span>
        <button class="edit-card-btn on" type="button" data-act="edit-cancel" aria-pressed="true" ${editSaving ? 'disabled' : ''}>Editing</button>
        <span class="status">${c.review ? 'Review' : 'New'}</span>
      </div>
      <form class="card-edit" id="card-edit">
        <label class="edit-field">
          <span>Turkish</span>
          <textarea id="edit-tr" name="tr" rows="2" lang="tr" required ${editSaving ? 'disabled' : ''}>${esc(editDraft.tr)}</textarea>
        </label>
        <label class="edit-field">
          <span>Natural English</span>
          <textarea id="edit-colloquial" name="colloquial" rows="2" required ${editSaving ? 'disabled' : ''}>${esc(editDraft.colloquial)}</textarea>
        </label>
        <label class="edit-field">
          <span>Literal gloss</span>
          <textarea id="edit-literal" name="literal" rows="2" required ${editSaving ? 'disabled' : ''}>${esc(editDraft.literal)}</textarea>
        </label>
        <div class="edit-grid">
          <label class="edit-field">
            <span>Level</span>
            <select id="edit-level" name="level" ${editSaving ? 'disabled' : ''}>${LEVELS.map(lv => `<option value="${lv}"${editDraft.level === lv ? ' selected' : ''}>${lv}</option>`).join('')}</select>
          </label>
          <label class="edit-field">
            <span>Type</span>
            <select id="edit-type" name="type" ${editSaving ? 'disabled' : ''}>${TYPES.map(tp => `<option value="${tp}"${editDraft.type === tp ? ' selected' : ''}>${tp}</option>`).join('')}</select>
          </label>
        </div>
        <details class="edit-bd"${editBdOpen ? ' open' : ''}>
          <summary>Word breakdown (${editDraft.breakdown.length} ${editDraft.breakdown.length === 1 ? 'word' : 'words'})</summary>
          <div class="edit-bd-list">
            ${bdRows || '<p class="edit-bd-empty">No word breakdown entries.</p>'}
            <button type="button" class="ghost edit-bd-add" data-act="bd-add" ${editSaving ? 'disabled' : ''}>+ Add word</button>
          </div>
        </details>
        ${editError ? `<p class="edit-error" role="alert">${esc(editError)}</p>` : ''}
        <div class="edit-actions">
          <div class="edit-danger">
            ${confirmDelete
              ? `<button type="button" class="edit-del-confirm" data-act="edit-delete-confirm" ${editSaving ? 'disabled' : ''}>${editSaving ? 'Deleting…' : 'Confirm delete'}</button><button type="button" class="ghost" data-act="edit-delete-cancel" ${editSaving ? 'disabled' : ''}>Keep</button>`
              : `<button type="button" class="edit-del-btn" data-act="edit-delete" ${editSaving ? 'disabled' : ''}>Delete card</button>`}
          </div>
          <div class="edit-save-group">
            <button type="button" class="ghost" data-act="edit-cancel" ${editSaving ? 'disabled' : ''}>Cancel</button>
            <button type="submit" class="primary" ${editSaving ? 'disabled' : ''}>${editSaving ? 'Saving…' : 'Save'}</button>
          </div>
        </div>
      </form>`;
    return;
  }

  el.innerHTML = `
    <div class="meta">
      <span class="badge">${esc(c.level)}</span>
      <span>${esc(c.type)}</span>
      <span>Episode ${esc(ep)} · ${clock(start)}${more}</span>
      ${i1Pill}
      <button class="xray-btn${xrayOn ? ' on' : ''}" type="button" data-act="xray" aria-pressed="${xrayOn}">X-Ray</button>
      <button class="edit-card-btn" type="button" data-act="edit-card" aria-pressed="false">Edit</button>
      <span class="status">${c.review ? 'Review' : 'New'}</span>
    </div>
    ${mediaHtml}
    <p class="tr${size}${revealed ? ' glossed' : ''}" lang="tr">${sentence}</p>
    ${wordcard}
    ${tagsHtml}
    <div class="layers">
      ${revealed && !plain ? `<div class="layer${justRevealed ? ' in' : ''}"><h2>Literal, word for word</h2><p class="literal">${literal}</p></div>` : ''}
      ${revealed ? `<div class="layer${justRevealed ? ' in' : ''}"><h2>Natural English</h2><p class="english">${esc(c.colloquial)}</p></div>` : ''}
    </div>
    <div class="actions">${saving ? '<button class="reveal" disabled>Saving your answer…</button>' : !revealed
      ? `<button class="reveal" data-act="reveal">Show answer</button>`
      : `<button class="again" data-act="again">Again<small>in 1 minute</small></button><button class="known" data-act="known">Know it<small>in ${days(next)}</small></button>`}</div>`;

  if (entering && mediaOcc) {
    if (filters.autoplay) void player.play(`card-${c.id}-${ep}-${start}`, ep, start, end, 1);
    else player.warm(ep, start, end);
  }
}

function reveal() {
  if (queue[0] && !revealed) { revealed = true; render(false, true); }
}
function select(i: number) {
  selected = i === selected ? -1 : i;
  render(false);
}

function enterEdit() {
  const c = queue[0];
  if (!c) return;
  player.stop();
  editing = true;
  confirmDelete = false;
  editSaving = false;
  editError = '';
  editBdOpen = false;
  editDraft = {
    tr: c.tr,
    colloquial: c.colloquial,
    literal: c.literal,
    level: c.level,
    type: c.type,
    breakdown: c.breakdown ? c.breakdown.map(e => ({ ...e })) : [],
  };
  render(false);
  setTimeout(() => {
    const trInput = document.getElementById('edit-tr') as HTMLTextAreaElement | null;
    trInput?.focus();
  }, 20);
}

function syncEditDraftFromDom() {
  const form = document.getElementById('card-edit') as HTMLFormElement | null;
  if (!form) return;
  const trEl = document.getElementById('edit-tr') as HTMLTextAreaElement | null;
  const colEl = document.getElementById('edit-colloquial') as HTMLTextAreaElement | null;
  const litEl = document.getElementById('edit-literal') as HTMLTextAreaElement | null;
  const lvlEl = document.getElementById('edit-level') as HTMLSelectElement | null;
  const typEl = document.getElementById('edit-type') as HTMLSelectElement | null;
  const detEl = form.querySelector<HTMLDetailsElement>('.edit-bd');
  if (detEl) editBdOpen = detEl.open;
  if (trEl) editDraft.tr = trEl.value;
  if (colEl) editDraft.colloquial = colEl.value;
  if (litEl) editDraft.literal = litEl.value;
  if (lvlEl) editDraft.level = lvlEl.value;
  if (typEl) editDraft.type = typEl.value;
  for (const inp of form.querySelectorAll<HTMLInputElement>('[data-bd-idx][data-bd-field]')) {
    const idx = Number(inp.dataset.bdIdx);
    const field = inp.dataset.bdField as keyof Entry;
    if (editDraft.breakdown[idx]) {
      editDraft.breakdown[idx][field] = inp.value;
    }
  }
}

async function saveCardEdit() {
  const c = queue[0];
  if (!c || editSaving) return;
  syncEditDraftFromDom();
  const tr = editDraft.tr.trim();
  const colloquial = editDraft.colloquial.trim();
  const literal = editDraft.literal.trim();
  if (!tr || !colloquial || !literal) {
    editError = 'Turkish, natural English, and literal gloss cannot be empty.';
    render(false);
    return;
  }
  const cleanBd: Entry[] = [];
  for (const row of editDraft.breakdown) {
    const w = (row.w ?? '').trim();
    const base = (row.base ?? '').trim();
    const meaning = (row.meaning ?? '').trim();
    const parts = (row.parts ?? '').trim();
    if (!w && !base && !meaning && !parts) continue;
    if (!w) {
      editError = 'Every word breakdown row needs a Turkish word.';
      editBdOpen = true;
      render(false);
      return;
    }
    const entry: Entry = { w };
    if (base) entry.base = base;
    if (meaning) entry.meaning = meaning;
    if (parts) entry.parts = parts;
    cleanBd.push(entry);
  }

  editSaving = true;
  editError = '';
  confirmDelete = false;
  render(false);
  try {
    const res = await fetch(`/api/cards/${c.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({
        tr,
        colloquial,
        literal,
        level: editDraft.level,
        type: editDraft.type,
        breakdown: cleanBd.length ? cleanBd : null,
      }),
    });
    if (!res.ok) throw new Error(String(res.status));
    const data = (await res.json()) as { card: Card };
    if (queue[0]?.id === c.id) {
      queue[0] = data.card;
      syncKnownFromCards([data.card]);
      clearEditState();
      selected = -1;
      render(false);
      void refreshMeta();
    }
  } catch {
    if (queue[0]?.id === c.id) {
      editSaving = false;
      editError = 'Could not save changes. Please check your inputs and try again.';
      render(false);
    }
  }
}

async function deleteCurrentCard() {
  const c = queue[0];
  if (!c || editSaving) return;
  editSaving = true;
  editError = '';
  render(false);
  try {
    const res = await fetch(`/api/cards/${c.id}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    });
    if (!res.ok && res.status !== 404) throw new Error(String(res.status));
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i].id === c.id) {
        box.remove(pending[i]);
        pending.splice(i, 1);
      }
    }
    answered.delete(c.id);
    if (queue[0]?.id === c.id) {
      queue.shift();
      if (total != null) total = Math.max(0, total - 1);
      if (c.review) dueLeft = Math.max(0, dueLeft - 1);
      revealed = false;
      selected = -1;
      clearEditState();
      if (!prepEp) {
        if (!queue.length) exhausted = false;
        if (queue.length <= LOW_WATER) void load(false);
      }
      render(true);
      void refreshMeta();
    }
  } catch {
    if (queue[0]?.id === c.id) {
      editSaving = false;
      editError = 'Could not delete card. Please try again.';
      render(false);
    }
  }
}

// ---- Lessons & Drawer ----
// == Views, grammar lessons & filter drawer =====================================================

function highlightMark(tr: string, mark: string): string {
  const idx = tr.indexOf(mark);
  if (idx < 0 || !mark) return esc(tr);
  return `${esc(tr.slice(0, idx))}<mark>${esc(tr.slice(idx, idx + mark.length))}</mark>${esc(tr.slice(idx + mark.length))}`;
}

function lessonHtml(tag: GrammarTagId, mode: 'drawer' | 'page'): string {
  const l = LESSONS[tag], done = studied.has(tag);
  const topBtn = mode === 'drawer'
    ? `<button class="ghost close-btn" type="button" data-close-drawer>Close</button>`
    : `<button class="ghost close-btn" type="button" data-back-lessons>All lessons</button>`;
  const tableHtml = l.table ? `<div class="lesson-sec"><h3>Quick reference</h3><table class="lesson-table"><thead><tr>${l.table.headers.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${l.table.rows.map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : '';
  const watchHtml = l.watchFor?.length ? `<div class="lesson-box"><h3>Watch out for</h3>${l.watchFor.map(w => `<p>${esc(w)}</p>`).join('')}</div>` : '';
  return `<div class="lesson-doc">
    <div class="lesson-head">
      <div><span class="ending-tag" lang="tr">${esc(l.ending)}</span><h2>${esc(l.title)}</h2></div>
      ${topBtn}
    </div>
    <div class="lesson-body">${l.rule.map(p => `<p>${esc(p)}</p>`).join('')}</div>
    ${watchHtml}
    ${tableHtml}
    <div class="lesson-sec"><h3>Examples from the show</h3>${l.examples.map(ex => `<div class="lesson-ex"><p class="tr-line" lang="tr">${highlightMark(ex.tr, ex.mark)}</p><p class="en-line">${esc(ex.en)}</p><p class="why-line">${esc(ex.why)}</p></div>`).join('')}</div>
    <div class="lesson-cta">
      <button class="primary" type="button" data-practice-tag="${esc(tag)}" data-practice-len="short">Practice short phrases</button>
      <button class="ghost" type="button" data-practice-tag="${esc(tag)}" data-practice-len="">Practice all sentences</button>
      <button class="ghost" type="button" data-toggle-studied="${esc(tag)}">${done ? 'Studied ✓' : 'Mark studied'}</button>
    </div>
  </div>`;
}

function paintLessons() {
  const el = $('lessons-view'), meta = getMeta();
  if (openLessonPage) {
    el.innerHTML = lessonHtml(openLessonPage, 'page');
    return;
  }
  const counts = meta.tags ?? {};
  el.innerHTML = GROUPS.map(group => {
    const items = GRAMMAR_TAGS.filter(t => t.group === group);
    return `<section class="lesson-group"><h2>${esc(group)}</h2><div class="lesson-grid">${items.map(t => {
      const l = LESSONS[t.id], count = counts[t.id], done = studied.has(t.id);
      return `<button class="lesson-card" type="button" data-lesson-card="${esc(t.id)}">
        <div class="lc-top"><span class="ending-pill" lang="tr">${esc(t.ending)}</span>${done ? '<span class="studied-pill">Studied</span>' : ''}</div>
        <h3>${esc(l.title)}</h3>
        <p>${esc(l.summary)}</p>
        ${count != null ? `<span class="lc-count">${num(count)} sentences</span>` : ''}
      </button>`;
    }).join('')}</div></section>`;
  }).join('');
}

function setView(next: ViewName, opts: { push?: boolean; skipUrl?: boolean } = {}) {
  const push = opts.push ?? true;
  if (view !== next) player.stop();
  view = next;
  $('cards-view').hidden = next !== 'cards';
  $('episodes-view').hidden = next !== 'episodes';
  $('sprint-view').hidden = next !== 'sprint';
  $('lessons-view').hidden = next !== 'lessons';
  $('filters-toggle').hidden = next !== 'cards';
  $('summary').hidden = next !== 'cards';
  for (const t of ['cards', 'episodes', 'sprint', 'lessons'] as const) {
    $(`tab-${t}`).setAttribute('aria-current', next === t ? 'page' : 'false');
  }
  if (next !== 'cards') {
    document.body.classList.remove('filters-open');
    $('filters-toggle').setAttribute('aria-expanded', 'false');
  }
  if (next !== 'sprint') sprintCtrl?.leave();
  if (next === 'lessons') paintLessons();
  if (next === 'episodes') episodesCtrl?.open();
  if (next === 'sprint') sprintCtrl?.open();
  if (!opts.skipUrl) syncUrl(push);
}

function openDrawer(tag: GrammarTagId) {
  if (chatCtrl?.isOpen()) chatCtrl.close();
  drawerTag = tag;
  const el = $('lesson-drawer');
  el.innerHTML = lessonHtml(tag, 'drawer');
  el.setAttribute('aria-hidden', 'false');
  document.body.classList.add('drawer-open');
}

function closeDrawer() {
  drawerTag = null;
  $('lesson-drawer').setAttribute('aria-hidden', 'true');
  document.body.classList.remove('drawer-open');
  sprintCtrl?.setPaused(false);
}

function practiceGrammar(tag: GrammarTagId, len: 'short' | '') {
  closeDrawer();
  openLessonPage = null;
  prepEp = null;
  filters = {
    ...filters,
    tag,
    len,
    ep: '',
    levels: [...LEVELS],
    types: TYPES.filter(t => t !== 'fragment'),
  };
  setView('cards', { push: true, skipUrl: true });
  filtersChanged();
}

function toggleStudied(tag: GrammarTagId) {
  if (studied.has(tag)) studied.delete(tag); else studied.add(tag);
  store(STUDIED_KEY, [...studied]);
  if (drawerTag === tag) $('lesson-drawer').innerHTML = lessonHtml(tag, 'drawer');
  if (view === 'lessons') paintLessons();
}

// ---- Filters ----
const pill = (type: string, name: string, value: string, label: string, count: string, on: boolean) =>
  `<label class="pill"><input type="${type}" name="${name}" value="${value}"${on ? ' checked' : ''}><span>${label}${count ? `<small>${count}</small>` : ''}</span></label>`;

function paintOrderHint(knownWords = getMeta().knownWords ?? 0) {
  const hint = $('order-hint');
  if (filters.sort === 'shuffle') {
    hint.textContent = 'Random order across matching cards.';
  } else if (!knownWords) {
    hint.textContent = '0 words known yet — mark cards Know it or tap words to unlock 1-new-word (i+1) cards. Showing fewest new words for now.';
  } else {
    hint.textContent = `${num(knownWords)} ${knownWords === 1 ? 'word' : 'words'} known · prioritizes 1 new word (i+1) or the fewest matching your filters.`;
  }
}

function paintFilters(meta: Meta = getMeta()) {
  paintOrderHint(meta.knownWords ?? 0);
  const short = (n?: number) => (n == null ? '' : n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));
  for (const el of $('sort-mode').querySelectorAll<HTMLInputElement>('input[name=sort]')) {
    el.checked = el.value === filters.sort;
  }
  $('levels').innerHTML = LEVELS.map(v => pill('checkbox', 'level', v, v, '', filters.levels.includes(v))).join('');
  $('types').innerHTML = TYPES.map(v => pill('checkbox', 'type', v, v[0].toUpperCase() + v.slice(1), '', filters.types.includes(v))).join('');
  $('lens').innerHTML = LENS.map(([v, label, range]) => pill('radio', 'len', v, label, range, filters.len === v)).join('');
  const count = activeFilterChips().length;
  const toggleBtn = $('filters-toggle');
  toggleBtn.textContent = count ? `Filters (${count})` : 'Filters';
  toggleBtn.classList.toggle('has-active', count > 0);
  const tagEl = $<HTMLSelectElement>('tag');
  const tagCounts = meta.tags ?? {};
  tagEl.innerHTML = '<option value="">All grammar</option>' + GRAMMAR_TAGS.map(t => `<option value="${t.id}">${esc(t.label)}${tagCounts[t.id] != null ? ` · ${short(tagCounts[t.id])}` : ''}</option>`).join('');
  tagEl.value = filters.tag;
  const eps = meta.episodes.length ? meta.episodes : filters.ep ? [[Number(filters.ep), 0] as [number, number]] : [];
  const ep = $<HTMLSelectElement>('ep');
  ep.innerHTML = '<option value="">All episodes</option>' + eps.map(([e, n]) => `<option value="${e}">Episode ${e}${n ? ` · ${num(n)}` : ''}</option>`).join('');
  ep.value = filters.ep;
  const watchedChk = $<HTMLInputElement>('watched-only'), watchedMax = $<HTMLInputElement>('watched-max');
  watchedChk.checked = filters.watchedOnly;
  watchedMax.value = String(filters.watchedMax);
  watchedChk.disabled = Boolean(filters.ep);
  watchedMax.disabled = Boolean(filters.ep) || !filters.watchedOnly;
  watchedChk.closest('.watched-row')?.classList.toggle('disabled', Boolean(filters.ep));
  $<HTMLInputElement>('autoplay-audio').checked = filters.autoplay;
  $('filters-reset').hidden = JSON.stringify(filters) === JSON.stringify(DEFAULTS);
}

function readFilters() {
  const checked = (name: string) => [...$('filters').querySelectorAll<HTMLInputElement>(`input[name=${name}]:checked`)].map(i => i.value);
  const levels = checked('level'), types = checked('type');
  const rawTag = $<HTMLSelectElement>('tag').value;
  const rawMax = Number($<HTMLInputElement>('watched-max').value);
  const watchedMax = Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= 104 ? rawMax : filters.watchedMax;
  const sort = checked('sort')[0] === 'shuffle' ? 'shuffle' : 'smart';
  filters = {
    levels: levels.length ? levels : filters.levels,
    types: types.length ? types : filters.types,
    ep: $<HTMLSelectElement>('ep').value,
    len: checked('len')[0] ?? '',
    tag: isGrammarTag(rawTag) ? rawTag : '',
    watchedOnly: $<HTMLInputElement>('watched-only').checked,
    watchedMax,
    sort,
    autoplay: $<HTMLInputElement>('autoplay-audio').checked,
  };
  filtersChanged();
}

function stepEpisode(by: number) {
  const ep = $<HTMLSelectElement>('ep'), i = ep.selectedIndex + by;
  if (i < 0 || i >= ep.options.length) return;
  ep.selectedIndex = i;
  readFilters();
}

async function refreshMeta() {
  try {
    const res = await fetch('/api/meta', { credentials: 'same-origin' });
    if (!res.ok) return;
    const m = (await res.json()) as Meta;
    const meta: Meta = {
      episodes: m.episodes,
      levels: m.levels,
      types: m.types,
      tags: m.tags ?? {},
      media: m.media ?? null,
      knownWords: m.knownWords ?? 0,
    };
    if (JSON.stringify(meta) === localStorage.getItem(META_KEY)) return;
    store(META_KEY, meta);
    paintFilters(meta);
    if (view === 'cards') render(false);
    else if (view === 'lessons') paintLessons();
    else if (view === 'episodes') episodesCtrl.rerender();
  } catch { /* cached counts stay */ }
}

function handleLessonAction(e: Event) {
  const t = e.target as HTMLElement;
  const cardBtn = t.closest<HTMLElement>('[data-lesson-card]');
  if (cardBtn && isGrammarTag(cardBtn.dataset.lessonCard)) { openLessonPage = cardBtn.dataset.lessonCard; syncUrl(true); paintLessons(); return; }
  if (t.closest('[data-back-lessons]')) { openLessonPage = null; syncUrl(true); paintLessons(); return; }
  if (t.closest('[data-close-drawer]')) { closeDrawer(); return; }
  const prac = t.closest<HTMLElement>('[data-practice-tag]');
  if (prac && isGrammarTag(prac.dataset.practiceTag)) { practiceGrammar(prac.dataset.practiceTag, prac.dataset.practiceLen === 'short' ? 'short' : ''); return; }
  const stud = t.closest<HTMLElement>('[data-toggle-studied]');
  if (stud && isGrammarTag(stud.dataset.toggleStudied)) { toggleStudied(stud.dataset.toggleStudied); return; }
}

function playCurrentCard(rate = 1) {
  const c = queue[0], meta = getMeta();
  if (!c) return;
  const pref = prepEp ?? (filters.ep ? Number(filters.ep) : undefined);
  const occ = pickOcc(c.occ, meta.media ?? null, pref);
  if (!occ) return;
  const id = `${rate < 1 ? 'card-slow' : 'card'}-${c.id}-${occ[0]}-${occ[1]}`;
  void player.play(id, occ[0], occ[1], occ[2], rate);
}

// == Ask AI context & application bootstrap =====================================================

function getScreenContext(): ChatContextPayload {
  if (view === 'episodes') return episodesCtrl.getContext();
  if (view === 'sprint') return sprintCtrl.getContext();
  if (view === 'lessons') {
    return {
      view: 'lessons',
      openLesson: openLessonPage ? LESSONS[openLessonPage] : null,
      studiedTags: [...studied],
    };
  }
  const c = queue[0];
  if (!c) return { view: 'cards', state, total, prepEp, filters };
  const tr = pieces(c.tr);
  const lit = pieces(c.literal);
  const info = wordInfo(c, tr, lit);
  const trWords = tr.filter(p => p.word).map(p => p.word);
  const preferredEp = prepEp ?? (filters.ep ? Number(filters.ep) : undefined);
  const meta = getMeta();
  const mediaOcc = pickOcc(c.occ, meta.media ?? null, preferredEp);
  const [ep, startMs] = mediaOcc ?? c.occ[0] ?? [c.eps[0], 0];
  const selEntry = selected >= 0 ? info[selected] : null;
  return {
    view: 'cards',
    card: {
      tr: c.tr,
      level: c.level,
      type: c.type,
      episode: ep,
      time: clock(startMs),
      alsoInEpisodes: c.eps.length > 1 ? c.eps : undefined,
      status: c.review ? 'review' : 'new',
      revealed,
      colloquial: c.colloquial,
      literal: c.literal,
      tags: (c.tags ?? []).map(t => ({ id: t, label: GRAMMAR_BY_ID[t]?.label })),
      words: info.map((e, idx) => ({
        word: trWords[idx] ?? e?.w ?? '',
        base: e?.base,
        meaning: e?.meaning,
        parts: e?.parts,
        known: e ? knownSet.has(normalizeLemma(e.base || e.w || trWords[idx] || '')) : undefined,
      })),
      selectedWord: selEntry
        ? {
            index: selected,
            word: trWords[selected] ?? selEntry.w,
            base: selEntry.base,
            meaning: selEntry.meaning,
            parts: selEntry.parts,
          }
        : null,
    },
    prepEp,
    filters,
    openLesson: drawerTag ? LESSONS[drawerTag] : null,
  };
}

function start() {
  episodesCtrl = createEpisodesController({
    container: $('episodes-view'),
    player,
    getMeta: () => { const m = getMeta(); return { episodes: m.episodes, media: m.media ?? null }; },
    getWatchedMax: () => filters.watchedMax,
    getXray: () => xrayOn,
    onToggleXray: toggleXray,
    onStartPrep: ep => { void startPrep(ep); },
    onMarkWatched: ep => {
      filters = { ...filters, watchedMax: ep };
      store(FILTERS_KEY, filters);
      paintFilters();
    },
    onOpenLesson: openDrawer,
    onToggleLemma: toggleLemma,
    onStateChange: (_ep, _gloss, push) => syncUrl(push),
    knownSet,
  });

  sprintCtrl = createSprintController({
    container: $('sprint-view'),
    player,
    getMedia: () => getMeta().media ?? null,
    getMaxEp: () => (filters.watchedOnly ? filters.watchedMax : null),
    onOpenLesson: openDrawer,
  });

  const open = (on: boolean) => {
    if (on && chatCtrl?.isOpen() && window.innerWidth < 1000) chatCtrl.close();
    document.body.classList.toggle('filters-open', on);
    $('filters-toggle').setAttribute('aria-expanded', String(on));
  };
  chatCtrl = createChatController({
    drawerEl: $('chat-drawer'),
    toggleBtn: $<HTMLButtonElement>('chat-toggle'),
    getContext: getScreenContext,
    onOpenChange(on) {
      document.body.classList.toggle('chat-open', on);
      if (on) {
        if (drawerTag) closeDrawer();
        if (window.innerWidth < 1000 && document.body.classList.contains('filters-open')) open(false);
      }
    },
  });
  $('tab-cards').onclick = () => setView('cards');
  $('tab-episodes').onclick = () => setView('episodes');
  $('tab-sprint').onclick = () => setView('sprint');
  $('tab-lessons').onclick = () => setView('lessons');
  $('filters-toggle').onclick = () => open(!document.body.classList.contains('filters-open'));
  $('filters-done').onclick = () => open(false);
  $('chat-toggle').onclick = () => chatCtrl.toggle();
  $('backdrop').onclick = () => { if (drawerTag) closeDrawer(); else if (chatCtrl.isOpen()) chatCtrl.close(); else open(false); };
  $('filters-reset').onclick = () => { filters = structuredClone(DEFAULTS); filtersChanged(); };
  $('ep-prev').onclick = () => stepEpisode(-1);
  $('ep-next').onclick = () => stepEpisode(1);
  $('filters').addEventListener('change', readFilters);
  $('filters').addEventListener('click', e => { if (e.detail > 0 && e.target instanceof HTMLInputElement && e.target.type !== 'number') e.target.blur(); });

  $('prep-bar').addEventListener('click', e => {
    const t = e.target as HTMLElement;
    if (t.closest('#prep-open-ep')) exitPrep(prepEp ?? undefined);
    else if (t.closest('#prep-exit')) exitPrep();
  });

  $('active-chips').addEventListener('click', e => {
    const t = e.target as HTMLElement;
    const openBtn = t.closest<HTMLElement>('[data-open-lesson]');
    if (openBtn && isGrammarTag(openBtn.dataset.openLesson)) { openDrawer(openBtn.dataset.openLesson); return; }
    if (t.closest('[data-open-filters]')) { open(true); return; }
    const clr = t.closest<HTMLElement>('[data-clear]')?.dataset.clear;
    if (!clr) return;
    if (clr === 'all') filters = structuredClone(DEFAULTS);
    else if (clr === 'tag') filters = { ...filters, tag: '' };
    else if (clr === 'len') filters = { ...filters, len: '' };
    else if (clr === 'levels') filters = { ...filters, levels: [...DEFAULTS.levels] };
    else if (clr === 'ep') filters = { ...filters, ep: '' };
    else if (clr === 'watched') filters = { ...filters, watchedOnly: false };
    else if (clr === 'types') filters = { ...filters, types: [...DEFAULTS.types] };
    else if (clr === 'sort') filters = { ...filters, sort: 'smart' };
    else if (clr === 'autoplay') filters = { ...filters, autoplay: false };
    filtersChanged();
  });

  $('lessons-view').addEventListener('click', handleLessonAction);
  $('lesson-drawer').addEventListener('click', handleLessonAction);

  $('card').addEventListener('submit', e => {
    if ((e.target as HTMLElement)?.id === 'card-edit') {
      e.preventDefault();
      void saveCardEdit();
    }
  });

  $('card').addEventListener('click', e => {
    const t = e.target as HTMLElement, w = t.closest<HTMLElement>('[data-word]'), actEl = t.closest<HTMLElement>('[data-act]'), act = actEl?.dataset.act;
    const chip = t.closest<HTMLElement>('[data-open-lesson]');
    const lem = t.closest<HTMLElement>('[data-lemma]');
    if (act === 'edit-card') enterEdit();
    else if (act === 'edit-cancel') { clearEditState(); render(false); }
    else if (act === 'edit-delete') { syncEditDraftFromDom(); confirmDelete = true; editError = ''; render(false); }
    else if (act === 'edit-delete-cancel') { syncEditDraftFromDom(); confirmDelete = false; render(false); }
    else if (act === 'edit-delete-confirm') void deleteCurrentCard();
    else if (act === 'bd-add') { syncEditDraftFromDom(); editBdOpen = true; editDraft.breakdown.push({ w: '', base: '', meaning: '', parts: '' }); render(false); }
    else if (act === 'bd-remove') {
      syncEditDraftFromDom();
      const idx = Number(actEl?.dataset.bdIdx);
      if (Number.isInteger(idx) && idx >= 0) editDraft.breakdown.splice(idx, 1);
      editBdOpen = true;
      render(false);
    }
    else if (editing || t.closest('.card-edit')) return;
    else if (chip && isGrammarTag(chip.dataset.openLesson)) openDrawer(chip.dataset.openLesson);
    else if (act === 'ask-word') {
      const w = t.closest<HTMLElement>('[data-ask]')?.dataset.ask;
      if (w) chatCtrl.ask(`Explain "${w}" in this sentence.`);
    }
    else if (lem) void toggleLemma(lem.dataset.lemma!, lem.dataset.known === '1');
    else if (w) select(Number(w.dataset.word));
    else if (act === 'play') playCurrentCard(1);
    else if (act === 'play-slow') playCurrentCard(0.8);
    else if (act === 'xray') toggleXray();
    else if (act === 'again' || act === 'known') answer(act);
    else if (act === 'retry') void load(true);
    else if (act === 'reset') $('filters-reset').click();
    else if (act === 'prep-open') exitPrep(prepEp ?? undefined);
    else if (act === 'prep-exit') exitPrep();
    else if (act === 'reveal' || (!t.closest('.wordcard') && !t.closest('.tag-chips') && !t.closest('.scene-box') && !t.closest('.xray-btn') && !t.closest('.edit-card-btn') && getSelection()?.isCollapsed !== false)) reveal();
  });

  document.addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target as HTMLElement;
    if (e.key === 'Escape') {
      if (drawerTag) closeDrawer();
      else if (editing) { clearEditState(); render(false); }
      else if (chatCtrl.isOpen()) chatCtrl.close();
      else if (document.body.classList.contains('filters-open')) open(false);
      else if (selected >= 0) select(selected);
      return;
    }
    if (drawerTag || t.closest('select, input, textarea')) return;
    if (e.key.toLowerCase() === 'c' && !t.closest('button')) { e.preventDefault(); chatCtrl.toggle(); return; }
    if (view === 'sprint' && sprintCtrl.handleKey(e)) return;
    if (view !== 'cards' || !queue[0] || editing) return;
    const k = e.key.toLowerCase();
    if ((e.key === ' ' || e.key === 'Enter') && !t.closest('button')) { e.preventDefault(); reveal(); }
    else if (e.key === '1') answer('again');
    else if (e.key === '2') answer('known');
    else if (k === 'a') { e.preventDefault(); playCurrentCard(1); }
    else if (k === 's') { e.preventDefault(); playCurrentCard(0.8); }
    else if (k === 'x') { e.preventDefault(); toggleXray(); }
    else if (k === 'e') { e.preventDefault(); enterEdit(); }
    else if (k === 'f') { e.preventDefault(); open(!document.body.classList.contains('filters-open')); }
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const n = pieces(queue[0].tr).filter(p => p.word).length, by = e.key === 'ArrowRight' ? 1 : -1;
      const tappable = wordInfo(queue[0], pieces(queue[0].tr), pieces(queue[0].literal))[0];
      if (!tappable) return;
      e.preventDefault();
      const i = selected < 0 ? (by > 0 ? 0 : n - 1) : selected + by;
      if (i >= 0 && i < n) { selected = i; render(false); }
    }
  });

  function applyFromUrl(initial: boolean) {
    const u = parseUrlState(window.location.search, DEFAULTS, { filters, xray: xrayOn });
    const prevKey = JSON.stringify(filters);
    const prevPrep = prepEp;
    filters = u.filters;
    xrayOn = u.xray;
    openLessonPage = u.lesson;
    prepEp = u.prepEp;
    paintFilters();

    if (u.view === 'cards') {
      setView('cards', { skipUrl: true });
      if (prepEp != null) {
        if (initial || prevPrep !== prepEp) void startPrep(prepEp, false);
      } else if (initial || prevKey !== JSON.stringify(filters) || prevPrep != null) {
        void load(true);
      } else {
        render(false);
      }
    } else if (u.view === 'episodes') {
      setView('episodes', { skipUrl: true });
      episodesCtrl.applyState(u.readerEp, u.readerGloss);
    } else if (u.view === 'lessons') {
      setView('lessons', { skipUrl: true });
      paintLessons();
    } else {
      setView('sprint', { skipUrl: true });
    }
  }

  window.addEventListener('popstate', () => {
    if (drawerTag) closeDrawer();
    if (document.body.classList.contains('filters-open')) open(false);
    applyFromUrl(false);
  });

  if (hasUrlAppParams(window.location.search)) {
    applyFromUrl(true);
  } else {
    paintFilters();
    syncUrl(false);
    void load(true);
  }
  void refreshMeta();
  void flush();
}
start();
