// The study UI: Turkish sentence → word by word and literal → natural English → Again / Know it.
import { outbox, type Answer } from './outbox';
import { explain } from './parts';
import { pieces, type Piece } from './words';

type Entry = { w: string; base?: string; meaning?: string; parts?: string };
type Card = { id: number; tr: string; literal: string; colloquial: string; level: string; type: string; words: number; eps: number[]; occ: [number, number, number][]; n_occ: number; breakdown: Entry[] | null; review: null | { due: number; interval: number; reps: number; last: number } };
type Meta = { episodes: [number, number][]; levels: Record<string, number>; types: Record<string, number> };
type Filters = { levels: string[]; types: string[]; ep: string; len: string };

const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
const TYPES = ['statement', 'question', 'imperative', 'exclamation', 'interjection', 'fragment'];
const LENS: [string, string, string][] = [['', 'Any', ''], ['short', 'Short', '1–4'], ['medium', 'Medium', '5–9'], ['long', 'Long', '10+']];
const DEFAULTS: Filters = { levels: ['A1', 'A2'], types: TYPES.filter(t => t !== 'fragment'), ep: '', len: '' };
const FILTERS_KEY = 'cumle.filters', META_KEY = 'cumle.meta';
const BATCH = 20, LOW_WATER = 6, DEBOUNCE_MS = 150;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const num = (n: number) => n.toLocaleString('en-US');
const stored = <T>(key: string, fallback: T): T => { try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback; } catch { return fallback; } };
const store = (key: string, value: unknown) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode: keep going without persistence */ } };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function loadFilters(): Filters {
  const f = stored<Partial<Filters>>(FILTERS_KEY, {});
  const pick = (v: unknown, allowed: string[], fallback: string[]) => { const a = Array.isArray(v) ? allowed.filter(x => v.includes(x)) : []; return a.length ? a : fallback; };
  return {
    levels: pick(f.levels, LEVELS, DEFAULTS.levels), types: pick(f.types, TYPES, DEFAULTS.types),
    ep: /^[1-9]\d{0,2}$/.test(String(f.ep)) ? String(f.ep) : '', len: LENS.some(l => l[0] === f.len) ? f.len! : '',
  };
}

let filters = loadFilters();
let queue: Card[] = [], step = 0, selected = -1;
let total = 0, dueLeft = 0, state: 'loading' | 'ready' | 'error' = 'loading';
// One generation per filter change: a response from an older generation is ignored.
let generation = 0, inFlight: AbortController | null = null, loading = false, exhausted = false, cursor = 0, debounce = 0, dirty = false;
// stale: the filters changed and the card on screen is from the old ones (dimmed, not answerable) until the new cards arrive.
// recheck: the last page was all cards whose answers are still being saved; load again once they are.
let stale = false, recheck = false;

// ---- Answers: shown as done at once, sent in the background, kept in localStorage until the server has them. ----
const box = outbox(localStorage);
// This tab's unsent answers, plus any a closed tab left behind. Another open tab may send the same one; `seen` makes that harmless.
const pending: Answer[] = box.all();
// id → the review version the server holds after our answer (Infinity while unsent), so a card fetched before the answer landed is dropped.
const answered = new Map<number, number>(pending.map(a => [a.id, Infinity]));
// saving: the answer to the card on screen could not be stored, so the card stays until the server has it.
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
      // `seen` makes the write apply once, so sending it again after a lost response is safe.
      const res = await fetch('/api/review', { method: 'POST', body: JSON.stringify(a), headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', keepalive: true });
      // 400 and 404 can never succeed on a retry; anything else (offline, 5xx, an expired Access session) is retried.
      if (!res.ok && res.status !== 400 && res.status !== 404) throw new Error(String(res.status));
      if (res.ok) answered.set(a.id, ((await res.json()) as { last: number }).last); else { dropped++; answered.delete(a.id); }
      pending.shift(); box.remove(a); acks++;
      wait = 1000; syncStatus();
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
  // An answer that is not stored would be lost if the tab closed, so the card waits for the server instead.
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

// ---- Cards ----
// Drops the cards on hand and any request for them. Answers already given keep saving.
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
  // After a filter change the old card stays dimmed until the new one arrives, instead of flashing "Loading…".
  if (!queue.length && !stale) { state = 'loading'; render(false); }
  try {
    // Whether any page of this load held a card that was skipped because its answer is newer than the copy the server sent.
    let waiting = false;
    for (;;) {
      const q = new URLSearchParams({ levels: filters.levels.join(','), types: filters.types.join(','), limit: String(BATCH) });
      if (filters.ep) q.set('ep', filters.ep);
      if (filters.len) q.set('len', filters.len);
      if (cursor) q.set('after', String(cursor));
      const acksBefore = acks, cursorBefore = cursor;
      const res = await fetch(`/api/cards?${q}`, { signal: ctl.signal, credentials: 'same-origin' });
      if (!res.ok) throw new Error(String(res.status));
      const r = (await res.json()) as { cards: Card[]; due: number; total: number };
      if (mine !== generation) return;
      const have = new Set(queue.map(c => c.id));
      const fresh = r.cards.filter(c => {
        if (have.has(c.id)) return false;
        // Answered here, and this copy is older than that answer: showing it would ask the same thing twice.
        if (answered.has(c.id) && (c.review?.last ?? 0) < answered.get(c.id)!) { waiting = true; return false; }
        return true;
      });
      for (const c of r.cards) if (!c.review) cursor = Math.max(cursor, c.id);
      total = r.total; dueLeft = r.due; state = 'ready';
      if (!fresh.length) {
        // Nothing usable in this page is not the same as nothing left. New cards were skipped: the next page may have more.
        if (cursor > cursorBefore) continue;
        // Cards were skipped for an answer that has since been saved: the server now has it, so ask again.
        if (waiting && !pending.length && acks !== acksBefore) { waiting = false; cursor = 0; continue; }
        // Cards were skipped for answers still being saved: flush() loads again, from the start, when they are.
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
  // The old cards and any request for them are dropped now, not when the next request starts, so a late response
  // for filters that are no longer set can never show a card, and the dimmed card can't be answered.
  invalidate();
  setStale(true);
  $('match').textContent = 'Counting…';
  // The first change after a pause loads at once; changes that follow within the debounce window are coalesced into one request.
  const quiet = !debounce;
  clearTimeout(debounce);
  debounce = window.setTimeout(() => { debounce = 0; if (dirty) void load(true); dirty = false; }, DEBOUNCE_MS);
  if (quiet) void load(true); else dirty = true;
}

// ---- Rendering ----
const clock = (ms: number) => { const s = Math.floor(ms / 1000), h = Math.floor(s / 3600); return `${h ? `${h}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}` : Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const days = (d: number) => (d < 1.5 ? '1 day' : d < 45 ? `${Math.round(d)} days` : d < 540 ? `${Math.round(d / 30)} months` : `${Math.round(d / 365)} years`);

// What a tap on word i shows: its breakdown entry, else its chunk of the literal gloss when the counts line up, else nothing.
function wordInfo(c: Card, tr: Piece[], lit: Piece[]): (Entry | null)[] {
  const n = tr.filter(p => p.word).length;
  if (c.breakdown?.length === n) return c.breakdown;
  if (lit.filter(p => p.word).length === n) return lit.filter(p => p.word).map(p => ({ w: '', meaning: p.word }));
  return Array(n).fill(null);
}

// The tapped word: its dictionary form and meaning, then the word cut into its root and endings with what each ending adds.
// When the endings can't be matched to the word, the model's note is shown as a sentence instead.
function wordCard(word: string, e: Entry): string {
  const x = explain(word, e.parts ?? '', e.base ?? '');
  const from = e.base && e.base.toLocaleLowerCase('tr') !== word.toLocaleLowerCase('tr') ? `<span class="base">from <i lang="tr">${esc(e.base)}</i></span>` : '';
  const row = (cls: string, text: string, meaning: string) => `<li class="${cls}"><b lang="tr">${esc(text)}</b><span>${esc(meaning)}</span></li>`;
  const split = x.split ? `<ul class="split">${row('root', x.split.root, x.split.rootMeaning)}${x.split.endings.map(g => row('end', g.text, g.meaning)).join('')}</ul>` : '';
  return `<div class="wordcard" id="wordcard">
      <div class="head"><strong lang="tr">${esc(word)}</strong>${from}</div>
      <p class="meaning">${esc(e.meaning)}</p>${split}${x.text ? `<p class="parts">${esc(x.text)}</p>` : ''}${x.note ? `<p class="parts note-line">${esc(x.note)}</p>` : ''}</div>`;
}

function render(entering: boolean, revealed = false) {
  const el = $('card'), c = queue[0];
  $('summary').textContent = state === 'ready' ? `${num(total)} ${total === 1 ? 'sentence' : 'sentences'}${dueLeft ? ` · ${num(dueLeft)} due` : ''}` : '';
  if (state === 'ready') $('match').innerHTML = `<b>${num(total)}</b> ${total === 1 ? 'sentence matches' : 'sentences match'}`;
  el.classList.toggle('enter', entering);
  if (!c) {
    el.innerHTML = recheck ? '<p class="note">Saving your answers…</p>' : state === 'loading' || loading ? '<p class="note">Loading…</p>'
      : state === 'error' ? '<div class="note"><p>Couldn\'t load cards. Check your connection.</p><button class="ghost" data-act="retry">Try again</button></div>'
      : total === 0 ? '<div class="note"><p>No sentences match these filters.</p><button class="ghost" data-act="reset">Reset filters</button></div>'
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
  // A card with a breakdown shows each word's meaning under it and nothing else: no hyphenated gloss line, no grammar codes.
  const plain = c.breakdown?.length === info.length;
  const s = info[selected], word = tr.filter(p => p.word)[selected]?.word;
  const wordcard = !s || !word ? '' : wordCard(word, s);
  let j = -1;
  const literal = lit.map(p => (p.word && aligned ? `<span class="c${++j === selected ? ' on' : ''}" data-word="${j}">${esc(p.pre + p.word + p.post)}</span>` : esc(p.pre + p.word + p.post))).join(' ');
  const next = c.review && c.review.interval > 0 ? c.review.interval * 2.5 : 1;
  const size = c.tr.length > 160 ? ' longer' : c.tr.length > 70 ? ' long' : '';
  el.innerHTML = `
    <div class="meta"><span class="badge">${esc(c.level)}</span><span>${esc(c.type)}</span><span>Episode ${esc(ep)} · ${clock(start)}${more}</span><span class="status">${c.review ? 'Review' : 'New'}</span></div>
    <p class="tr${size}${step >= 1 ? ' glossed' : ''}" lang="tr">${sentence}</p>
    ${wordcard}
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

// ---- Filters ----
const pill = (type: string, name: string, value: string, label: string, count: string, on: boolean) =>
  `<label class="pill"><input type="${type}" name="${name}" value="${value}"${on ? ' checked' : ''}><span>${label}<small>${count}</small></span></label>`;

function paintFilters(meta: Meta = stored<Meta>(META_KEY, { episodes: [], levels: {}, types: {} })) {
  const short = (n?: number) => (n == null ? '' : n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));
  $('levels').innerHTML = LEVELS.map(v => pill('checkbox', 'level', v, v, short(meta.levels[v]), filters.levels.includes(v))).join('');
  $('types').innerHTML = TYPES.map(v => pill('checkbox', 'type', v, v[0].toUpperCase() + v.slice(1), short(meta.types[v]), filters.types.includes(v))).join('');
  $('lens').innerHTML = LENS.map(([v, label, range]) => pill('radio', 'len', v, label, range, filters.len === v)).join('');
  const eps = meta.episodes.length ? meta.episodes : filters.ep ? [[Number(filters.ep), 0] as [number, number]] : [];
  const ep = $<HTMLSelectElement>('ep');
  ep.innerHTML = '<option value="">All episodes</option>' + eps.map(([e, n]) => `<option value="${e}">Episode ${e}${n ? ` · ${num(n)}` : ''}</option>`).join('');
  ep.value = filters.ep;
  $('filters-reset').hidden = JSON.stringify(filters) === JSON.stringify(DEFAULTS);
}

function readFilters() {
  const checked = (name: string) => [...$('filters').querySelectorAll<HTMLInputElement>(`input[name=${name}]:checked`)].map(i => i.value);
  // Unchecking the last level or type keeps it: an empty group would have to mean "all", which reads wrong.
  const levels = checked('level'), types = checked('type');
  filters = { levels: levels.length ? levels : filters.levels, types: types.length ? types : filters.types, ep: $<HTMLSelectElement>('ep').value, len: checked('len')[0] ?? '' };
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
    const m = (await res.json()) as Meta, meta: Meta = { episodes: m.episodes, levels: m.levels, types: m.types };
    if (JSON.stringify(meta) === localStorage.getItem(META_KEY)) return;
    store(META_KEY, meta);
    paintFilters(meta);
  } catch { /* the cached counts stay */ }
}

function start() {
  const open = (on: boolean) => { document.body.classList.toggle('filters-open', on); $('filters-toggle').setAttribute('aria-expanded', String(on)); };
  $('filters-toggle').onclick = () => open(!document.body.classList.contains('filters-open'));
  $('filters-done').onclick = $('backdrop').onclick = () => open(false);
  $('filters-reset').onclick = () => { filters = structuredClone(DEFAULTS); filtersChanged(); };
  $('ep-prev').onclick = () => stepEpisode(-1);
  $('ep-next').onclick = () => stepEpisode(1);
  $('filters').addEventListener('change', readFilters);
  // After a mouse click on a filter, give the keyboard back to the card so Space reveals instead of toggling the filter again.
  $('filters').addEventListener('click', e => { if (e.detail > 0 && e.target instanceof HTMLInputElement) e.target.blur(); });

  $('card').addEventListener('click', e => {
    const t = e.target as HTMLElement, w = t.closest<HTMLElement>('[data-word]'), act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
    if (w) select(Number(w.dataset.word));
    else if (act === 'again' || act === 'known') answer(act);
    else if (act === 'retry') void load(true);
    else if (act === 'reset') $('filters-reset').click();
    // A tap anywhere else on the card reveals the next step, unless it was a text selection or a tap on the word card.
    else if (act === 'reveal' || (!t.closest('.wordcard') && getSelection()?.isCollapsed !== false)) reveal();
  });
  document.addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target as HTMLElement;
    if (e.key === 'Escape') { if (document.body.classList.contains('filters-open')) open(false); else if (selected >= 0) select(selected); return; }
    if (t.closest('select, input') || !queue[0]) return;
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
