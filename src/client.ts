// The study UI: Turkish sentence → word by word and literal → natural English → Again / Know it, plus grammar tags and reading lessons.
import { GRAMMAR_BY_ID, GRAMMAR_TAGS, isGrammarTag, type GrammarGroup, type GrammarTagId } from './grammar';
import { LESSONS } from './lessons';
import { outbox, type Answer } from './outbox';
import { explain } from './parts';
import { pieces, type Piece } from './words';

type Entry = { w: string; base?: string; meaning?: string; parts?: string };
type Card = { id: number; tr: string; literal: string; colloquial: string; level: string; type: string; words: number; eps: number[]; occ: [number, number, number][]; n_occ: number; breakdown: Entry[] | null; tags?: GrammarTagId[]; review: null | { due: number; interval: number; reps: number; last: number } };
type Meta = { episodes: [number, number][]; levels: Record<string, number>; types: Record<string, number>; tags?: Record<string, number> };
type Filters = { levels: string[]; types: string[]; ep: string; len: string; tag: GrammarTagId | ''; watchedOnly: boolean; watchedMax: number };

const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
const TYPES = ['statement', 'question', 'imperative', 'exclamation', 'interjection', 'fragment'];
const LENS: [string, string, string][] = [['', 'Any', ''], ['short', 'Short phrases', '1–4'], ['medium', 'Medium', '5–9'], ['long', 'Long', '10+']];
const GROUPS: readonly GrammarGroup[] = ['Noun endings', 'Verbs, wants, and ability', 'Connecting clauses'];
const DEFAULTS: Filters = { levels: ['A1', 'A2'], types: TYPES.filter(t => t !== 'fragment'), ep: '', len: '', tag: '', watchedOnly: false, watchedMax: 63 };
const FILTERS_KEY = 'cumle.filters', META_KEY = 'cumle.meta', STUDIED_KEY = 'cumle.studied';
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
  };
}

let filters = loadFilters();
let studied = new Set<string>(stored<string[]>(STUDIED_KEY, []));
let view: 'cards' | 'lessons' = 'cards';
let openLessonPage: GrammarTagId | null = null;
let drawerTag: GrammarTagId | null = null;

let queue: Card[] = [], step = 0, selected = -1;
let total: number | null = 0, dueLeft = 0, state: 'loading' | 'ready' | 'error' = 'loading';
let generation = 0, inFlight: AbortController | null = null, loading = false, exhausted = false, cursor = 0, debounce = 0, dirty = false;
let stale = false, recheck = false;

const box = outbox(localStorage);
const pending: Answer[] = box.all();
const answered = new Map<number, number>(pending.map(a => [a.id, Infinity]));
let sending = false, dropped = 0, acks = 0, saving = false;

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
      if (res.ok) answered.set(a.id, ((await res.json()) as { last: number }).last); else { dropped++; answered.delete(a.id); }
      box.remove(a); pending.shift(); acks++; wait = 1000;
      syncStatus();
      if (saving && queue[0]?.id === a.id) advance();
      if (recheck && !pending.length) { recheck = false; exhausted = false; cursor = 0; void load(false); }
    } catch {
      syncStatus(true);
      await sleep(wait); wait = Math.min(wait * 2, 30_000);
    }
  }
  sending = false;
}

function answer(result: 'again' | 'known') {
  const c = queue[0];
  if (!c || step < 2 || saving) return;
  const a: Answer = { id: c.id, result, seen: c.review?.last ?? 0 };
  pending.push(a); answered.set(c.id, Infinity);
  saving = !box.add(a);
  void flush();
  if (saving) render(false); else advance();
}

function advance() {
  const c = queue.shift();
  saving = false; step = 0; selected = -1;
  if (c?.review) dueLeft = Math.max(0, dueLeft - 1);
  if (!queue.length) exhausted = false;
  if (queue.length <= LOW_WATER) void load(false);
  render(true);
}

function invalidate() {
  inFlight?.abort(); generation++;
  loading = false; exhausted = false; recheck = false; cursor = 0;
  queue = []; step = 0; selected = -1; saving = false;
}
const setStale = (on: boolean) => { stale = on; $('card').classList.toggle('stale', on); };

async function load(replace: boolean) {
  if (replace) invalidate();
  else if (loading || exhausted) return;
  const mine = generation, ctl = new AbortController();
  inFlight = ctl; loading = true;
  if (!queue.length && !stale) { state = 'loading'; render(false); }
  try {
    let waiting = false;
    for (;;) {
      const q = new URLSearchParams({ levels: filters.levels.join(','), types: filters.types.join(','), limit: String(BATCH) });
      if (filters.ep) q.set('ep', filters.ep);
      else if (filters.watchedOnly) q.set('maxEp', String(filters.watchedMax));
      if (filters.len) q.set('len', filters.len);
      if (filters.tag) q.set('tag', filters.tag);
      if (cursor) q.set('after', String(cursor));
      const acksBefore = acks, cursorBefore = cursor;
      const res = await fetch(`/api/cards?${q}`, { signal: ctl.signal, credentials: 'same-origin' });
      if (!res.ok) throw new Error(String(res.status));
      const r = (await res.json()) as { cards: Card[]; due: number; total: number | null };
      if (mine !== generation) return;
      const have = new Set(queue.map(c => c.id));
      const fresh = r.cards.filter(c => {
        if (have.has(c.id)) return false;
        if (answered.has(c.id) && (c.review?.last ?? 0) < answered.get(c.id)!) { waiting = true; return false; }
        return true;
      });
      for (const c of r.cards) if (!c.review) cursor = Math.max(cursor, c.id);
      total = r.total; dueLeft = r.due; state = 'ready';
      if (!fresh.length) {
        if (cursor > cursorBefore) continue;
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

function filtersChanged() {
  store(FILTERS_KEY, filters);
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

function wordInfo(c: Card, tr: Piece[], lit: Piece[]): (Entry | null)[] {
  const n = tr.filter(p => p.word).length;
  if (c.breakdown?.length === n) return c.breakdown;
  if (lit.filter(p => p.word).length === n) return lit.filter(p => p.word).map(p => ({ w: '', meaning: p.word }));
  return Array(n).fill(null);
}

function wordCard(word: string, e: Entry): string {
  const x = explain(word, e.parts ?? '', e.base ?? '');
  const from = e.base && e.base.toLocaleLowerCase('tr') !== word.toLocaleLowerCase('tr') ? `<span class="base">from <i lang="tr">${esc(e.base)}</i></span>` : '';
  const row = (cls: string, text: string, meaning: string) => `<li class="${cls}"><b lang="tr">${esc(text)}</b><span>${esc(meaning)}</span></li>`;
  const split = x.split ? `<ul class="split">${row('root', x.split.root, x.split.rootMeaning)}${x.split.endings.map(g => row('end', g.text, g.meaning)).join('')}</ul>` : '';
  return `<div class="wordcard" id="wordcard">
      <div class="head"><strong lang="tr">${esc(word)}</strong>${from}</div>
      <p class="meaning">${esc(e.meaning)}</p>${split}${x.text ? `<p class="parts">${esc(x.text)}</p>` : ''}${x.note ? `<p class="parts note-line">${esc(x.note)}</p>` : ''}</div>`;
}

function paintGrammarBar() {
  const bar = $('grammar-bar');
  if (!filters.tag) { bar.hidden = true; bar.innerHTML = ''; return; }
  const meta = GRAMMAR_BY_ID[filters.tag];
  bar.hidden = false;
  bar.innerHTML = `<span>Grammar: <strong>${esc(meta.label)}</strong></span><span class="bar-actions"><button class="link" type="button" data-open-lesson="${esc(meta.id)}">Read lesson</button><button class="link" type="button" id="clear-tag">Clear</button></span>`;
}

function render(entering: boolean, revealed = false) {
  paintGrammarBar();
  const el = $('card'), c = queue[0];
  if (state === 'ready') {
    if (total === null) {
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
    el.innerHTML = recheck ? '<p class="note">Saving your answers…</p>' : state === 'loading' || loading ? '<p class="note">Loading…</p>'
      : state === 'error' ? '<div class="note"><p>Couldn\'t load cards. Check your connection.</p><button class="ghost" data-act="retry">Try again</button></div>'
      : (total === 0 || (total === null && !dueLeft)) ? '<div class="note"><p>No sentences match these filters.</p><button class="ghost" data-act="reset">Reset filters</button></div>'
      : '<div class="note"><p>You\'ve answered every card that is ready for these filters. Cards you marked Again come back after a minute.</p><button class="ghost" data-act="retry">Check again</button></div>';
    return;
  }
  const tr = pieces(c.tr), lit = pieces(c.literal), info = wordInfo(c, tr, lit);
  const aligned = lit.filter(p => p.word).length === info.length;
  const [ep, start] = c.occ[0] ?? [c.eps[0], 0];
  const more = c.eps.length > 1 ? ` · +${c.eps.length - 1} more ${c.eps.length === 2 ? 'episode' : 'episodes'}` : '';
  let i = -1;
  const sentence = tr.map(p => {
    if (!p.word) return esc(p.pre);
    i++;
    const gloss = step >= 1 && info[i] ? `<span class="gloss">${esc(info[i]!.meaning)}</span>` : '';
    const word = info[i] ? `<button class="w${i === selected ? ' on' : ''}" data-word="${i}" aria-expanded="${i === selected}">${esc(p.word)}</button>` : esc(p.word);
    return `<span class="pair"><span class="tok">${esc(p.pre)}${word}${esc(p.post)}</span>${gloss}</span>`;
  }).join(' ');
  const plain = c.breakdown?.length === info.length;
  const s = info[selected], word = tr.filter(p => p.word)[selected]?.word;
  const wordcard = !s || !word ? '' : wordCard(word, s);
  let j = -1;
  const literal = lit.map(p => (p.word && aligned ? `<span class="c${++j === selected ? ' on' : ''}" data-word="${j}">${esc(p.pre + p.word + p.post)}</span>` : esc(p.pre + p.word + p.post))).join(' ');
  const next = c.review && c.review.interval > 0 ? c.review.interval * 2.5 : 1;
  const size = c.tr.length > 160 ? ' longer' : c.tr.length > 70 ? ' long' : '';
  const tagsHtml = step >= 1 && c.tags?.length
    ? `<div class="tag-chips">${c.tags.map(t => `<button class="tag-chip" type="button" data-open-lesson="${esc(t)}">${esc(GRAMMAR_BY_ID[t].chip)}</button>`).join('')}</div>`
    : '';
  el.innerHTML = `
    <div class="meta"><span class="badge">${esc(c.level)}</span><span>${esc(c.type)}</span><span>Episode ${esc(ep)} · ${clock(start)}${more}</span><span class="status">${c.review ? 'Review' : 'New'}</span></div>
    <p class="tr${size}${step >= 1 ? ' glossed' : ''}" lang="tr">${sentence}</p>
    ${wordcard}
    ${tagsHtml}
    <div class="layers">
      ${step >= 1 && !plain ? `<div class="layer${revealed && step === 1 ? ' in' : ''}"><h2>Literal, word for word</h2><p class="literal">${literal}</p></div>` : ''}
      ${step >= 2 ? `<div class="layer${revealed ? ' in' : ''}"><h2>Natural English</h2><p class="english">${esc(c.colloquial)}</p></div>` : ''}
    </div>
    <div class="actions">${saving ? '<button class="reveal" disabled>Saving your answer…</button>' : step < 2
      ? `<button class="reveal" data-act="reveal">${step === 0 ? 'Show word by word' : 'Show natural English'}</button>`
      : `<button class="again" data-act="again">Again<small>in 1 minute</small></button><button class="known" data-act="known">Know it<small>in ${days(next)}</small></button>`}</div>`;
}

function reveal() {
  if (queue[0] && step < 2) { step++; render(false, true); }
}
function select(i: number) {
  selected = i === selected ? -1 : i;
  render(false);
}

// ---- Lessons & Drawer ----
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
  const el = $('lessons-view'), meta = stored<Meta>(META_KEY, { episodes: [], levels: {}, types: {}, tags: {} });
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

function setView(next: 'cards' | 'lessons') {
  view = next;
  $('cards-view').hidden = next !== 'cards';
  $('lessons-view').hidden = next !== 'lessons';
  $('filters-toggle').hidden = next !== 'cards';
  $('summary').hidden = next !== 'cards';
  $('tab-cards').setAttribute('aria-current', next === 'cards' ? 'page' : 'false');
  $('tab-lessons').setAttribute('aria-current', next === 'lessons' ? 'page' : 'false');
  if (next === 'lessons') {
    document.body.classList.remove('filters-open');
    $('filters-toggle').setAttribute('aria-expanded', 'false');
    paintLessons();
  }
}

function openDrawer(tag: GrammarTagId) {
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
}

function practiceGrammar(tag: GrammarTagId, len: 'short' | '') {
  closeDrawer();
  openLessonPage = null;
  filters = {
    ...filters,
    tag,
    len,
    ep: '',
    levels: [...LEVELS],
    types: TYPES.filter(t => t !== 'fragment'),
  };
  setView('cards');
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
  `<label class="pill"><input type="${type}" name="${name}" value="${value}"${on ? ' checked' : ''}><span>${label}<small>${count}</small></span></label>`;

function paintFilters(meta: Meta = stored<Meta>(META_KEY, { episodes: [], levels: {}, types: {}, tags: {} })) {
  const short = (n?: number) => (n == null ? '' : n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));
  $('levels').innerHTML = LEVELS.map(v => pill('checkbox', 'level', v, v, short(meta.levels[v]), filters.levels.includes(v))).join('');
  $('types').innerHTML = TYPES.map(v => pill('checkbox', 'type', v, v[0].toUpperCase() + v.slice(1), short(meta.types[v]), filters.types.includes(v))).join('');
  $('lens').innerHTML = LENS.map(([v, label, range]) => pill('radio', 'len', v, label, range, filters.len === v)).join('');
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
  $('filters-reset').hidden = JSON.stringify(filters) === JSON.stringify(DEFAULTS);
}

function readFilters() {
  const checked = (name: string) => [...$('filters').querySelectorAll<HTMLInputElement>(`input[name=${name}]:checked`)].map(i => i.value);
  const levels = checked('level'), types = checked('type');
  const rawTag = $<HTMLSelectElement>('tag').value;
  const rawMax = Number($<HTMLInputElement>('watched-max').value);
  const watchedMax = Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= 104 ? rawMax : filters.watchedMax;
  filters = {
    levels: levels.length ? levels : filters.levels,
    types: types.length ? types : filters.types,
    ep: $<HTMLSelectElement>('ep').value,
    len: checked('len')[0] ?? '',
    tag: isGrammarTag(rawTag) ? rawTag : '',
    watchedOnly: $<HTMLInputElement>('watched-only').checked,
    watchedMax,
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
    const m = (await res.json()) as Meta, meta: Meta = { episodes: m.episodes, levels: m.levels, types: m.types, tags: m.tags ?? {} };
    if (JSON.stringify(meta) === localStorage.getItem(META_KEY)) return;
    store(META_KEY, meta);
    paintFilters(meta);
    if (view === 'lessons') paintLessons();
  } catch { /* cached counts stay */ }
}

function handleLessonAction(e: Event) {
  const t = e.target as HTMLElement;
  const cardBtn = t.closest<HTMLElement>('[data-lesson-card]');
  if (cardBtn && isGrammarTag(cardBtn.dataset.lessonCard)) { openLessonPage = cardBtn.dataset.lessonCard; paintLessons(); return; }
  if (t.closest('[data-back-lessons]')) { openLessonPage = null; paintLessons(); return; }
  if (t.closest('[data-close-drawer]')) { closeDrawer(); return; }
  const prac = t.closest<HTMLElement>('[data-practice-tag]');
  if (prac && isGrammarTag(prac.dataset.practiceTag)) { practiceGrammar(prac.dataset.practiceTag, prac.dataset.practiceLen === 'short' ? 'short' : ''); return; }
  const stud = t.closest<HTMLElement>('[data-toggle-studied]');
  if (stud && isGrammarTag(stud.dataset.toggleStudied)) { toggleStudied(stud.dataset.toggleStudied); return; }
}

function start() {
  const open = (on: boolean) => { document.body.classList.toggle('filters-open', on); $('filters-toggle').setAttribute('aria-expanded', String(on)); };
  $('tab-cards').onclick = () => setView('cards');
  $('tab-lessons').onclick = () => setView('lessons');
  $('filters-toggle').onclick = () => open(!document.body.classList.contains('filters-open'));
  $('filters-done').onclick = () => open(false);
  $('backdrop').onclick = () => { if (drawerTag) closeDrawer(); else open(false); };
  $('filters-reset').onclick = () => { filters = structuredClone(DEFAULTS); filtersChanged(); };
  $('ep-prev').onclick = () => stepEpisode(-1);
  $('ep-next').onclick = () => stepEpisode(1);
  $('filters').addEventListener('change', readFilters);
  $('filters').addEventListener('click', e => { if (e.detail > 0 && e.target instanceof HTMLInputElement && e.target.type !== 'number') e.target.blur(); });

  $('grammar-bar').addEventListener('click', e => {
    const t = e.target as HTMLElement;
    const openBtn = t.closest<HTMLElement>('[data-open-lesson]');
    if (openBtn && isGrammarTag(openBtn.dataset.openLesson)) openDrawer(openBtn.dataset.openLesson);
    else if (t.closest('#clear-tag')) { filters = { ...filters, tag: '' }; filtersChanged(); }
  });

  $('lessons-view').addEventListener('click', handleLessonAction);
  $('lesson-drawer').addEventListener('click', handleLessonAction);

  $('card').addEventListener('click', e => {
    const t = e.target as HTMLElement, w = t.closest<HTMLElement>('[data-word]'), act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
    const chip = t.closest<HTMLElement>('[data-open-lesson]');
    if (chip && isGrammarTag(chip.dataset.openLesson)) openDrawer(chip.dataset.openLesson);
    else if (w) select(Number(w.dataset.word));
    else if (act === 'again' || act === 'known') answer(act);
    else if (act === 'retry') void load(true);
    else if (act === 'reset') $('filters-reset').click();
    else if (act === 'reveal' || (!t.closest('.wordcard') && !t.closest('.tag-chips') && getSelection()?.isCollapsed !== false)) reveal();
  });

  document.addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target as HTMLElement;
    if (e.key === 'Escape') {
      if (drawerTag) closeDrawer();
      else if (document.body.classList.contains('filters-open')) open(false);
      else if (selected >= 0) select(selected);
      return;
    }
    if (drawerTag || view !== 'cards' || t.closest('select, input') || !queue[0]) return;
    if ((e.key === ' ' || e.key === 'Enter') && !t.closest('button')) { e.preventDefault(); reveal(); }
    else if (e.key === '1') answer('again');
    else if (e.key === '2') answer('known');
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const n = pieces(queue[0].tr).filter(p => p.word).length, by = e.key === 'ArrowRight' ? 1 : -1;
      const tappable = wordInfo(queue[0], pieces(queue[0].tr), pieces(queue[0].literal))[0];
      if (!tappable) return;
      e.preventDefault();
      const i = selected < 0 ? (by > 0 ? 0 : n - 1) : selected + by;
      if (i >= 0 && i < n) { selected = i; render(false); }
    }
  });

  paintFilters();
  void load(true);
  void refreshMeta();
  void flush();
}
start();
