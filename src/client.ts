// Phone UI: Turkish → tap → literal → tap → colloquial → Again / Know it.
type Card = { id: number; tr: string; literal: string; colloquial: string; level: string; type: string; words: number; eps: number[]; occ: [number, number, number][]; n_occ: number; review: null | { due: number; interval: number; reps: number } };
type Meta = { episodes: [number, number][]; levels: Record<string, number>; types: Record<string, number>; total: number; reviewed: number; due: number };

const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
const TYPES = ['statement', 'question', 'imperative', 'exclamation', 'interjection', 'fragment'];
const KEY = 'cumle.filters';
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

type Filters = { levels: string[]; types: string[]; ep: string; len: string };
let filters: Filters = { levels: ['A1', 'A2'], types: TYPES.filter(t => t !== 'fragment'), ep: '', len: '' };
try { filters = { ...filters, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; } catch { /* keep defaults */ }

let queue: Card[] = [], step = 0, busy = false, dueLeft = 0;
const seen = new Set<number>();

const time = (ms: number) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin' });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json() as Promise<T>;
}

function chips(el: HTMLElement, values: string[], selected: string[], counts: Record<string, number>, name: string) {
  el.innerHTML = values.map(v => `<label><input type="checkbox" name="${name}" value="${v}" ${selected.includes(v) ? 'checked' : ''}>${v} <small>${counts[v] ?? 0}</small></label>`).join('');
}

async function loadMeta() {
  const m = await api<Meta>('/api/meta');
  chips($('levels'), LEVELS, filters.levels, m.levels, 'level');
  chips($('types'), TYPES, filters.types, m.types, 'type');
  $<HTMLSelectElement>('ep').innerHTML = '<option value="">All episodes</option>' + m.episodes.map(([ep, n]) => `<option value="${ep}">Episode ${ep} (${n})</option>`).join('');
  $<HTMLSelectElement>('ep').value = filters.ep;
  $<HTMLSelectElement>('len').value = filters.len;
  $('stats').textContent = `${m.total.toLocaleString()} sentences · ${m.reviewed} seen`;
}

async function refill() {
  const q = new URLSearchParams({ levels: filters.levels.join(','), types: filters.types.join(','), limit: '20' });
  if (filters.ep) q.set('ep', filters.ep);
  if (filters.len) q.set('len', filters.len);
  const r = await api<{ cards: Card[]; due: number }>(`/api/cards?${q}`);
  dueLeft = r.due;
  // A card answered "again" is due in a minute; don't show it twice in a row.
  queue = r.cards.filter(c => !seen.has(c.id) || c.review);
}

function render() {
  const el = $('card');
  const c = queue[0];
  if (!c) { el.innerHTML = '<p class="empty">No cards match these filters. Try more levels or another episode.</p>'; return; }
  const [ep, start] = c.occ[0];
  const more = c.eps.length > 1 ? ` · also in ${c.eps.length - 1} more` : '';
  el.innerHTML = `
    <div class="meta"><span class="badge">${esc(c.level)}</span><span>${esc(c.type)}</span><span>Ep ${ep} · ${time(start)}${more}</span><span>${c.review ? 'review' : 'new'}${dueLeft ? ` · ${dueLeft} due` : ''}</span></div>
    <p class="tr" lang="tr">${esc(c.tr)}</p>
    <div class="reveal" id="reveal" role="button" tabindex="0" aria-label="Reveal next translation">
      ${step >= 1 ? `<div class="layer literal"><h2>Literal</h2><p>${esc(c.literal)}</p></div>` : ''}
      ${step >= 2 ? `<div class="layer"><h2>English</h2><p>${esc(c.colloquial)}</p></div>` : ''}
      ${step < 2 ? `<p class="hint">Tap to reveal ${step === 0 ? 'the literal translation' : 'the natural English'}</p>` : ''}
    </div>
    ${step >= 2 ? '<div class="actions"><button id="again">Again</button><button id="known">Know it</button></div>' : ''}`;
  const reveal = $('reveal');
  const next = () => { if (step < 2) { step++; render(); } };
  reveal.onclick = next;
  reveal.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); next(); } };
  if (step >= 2) {
    $('again').onclick = () => answer('again');
    $('known').onclick = () => answer('known');
  }
}

async function answer(result: 'again' | 'known') {
  if (busy) return;
  const c = queue[0];
  busy = true;
  try {
    await api('/api/review', { method: 'POST', body: JSON.stringify({ id: c.id, result }) });
    seen.add(c.id);
    queue.shift(); step = 0;
    if (queue.length < 3) await refill();
  } catch (e) {
    $('card').insertAdjacentHTML('beforeend', `<p class="error">Couldn't save (${esc(String((e as Error).message))}). Try again.</p>`);
  } finally { busy = false; }
  render();
}

function readFilters(): Filters {
  const form = $<HTMLFormElement>('filters');
  const checked = (name: string) => [...form.querySelectorAll<HTMLInputElement>(`input[name=${name}]:checked`)].map(i => i.value);
  return { levels: checked('level'), types: checked('type'), ep: $<HTMLSelectElement>('ep').value, len: $<HTMLSelectElement>('len').value };
}

async function start() {
  const toggle = $('filters-toggle'), form = $<HTMLFormElement>('filters');
  toggle.onclick = () => { form.hidden = !form.hidden; toggle.setAttribute('aria-expanded', String(!form.hidden)); };
  form.onsubmit = async e => {
    e.preventDefault();
    const f = readFilters();
    if (!f.levels.length) f.levels = LEVELS;
    if (!f.types.length) f.types = TYPES;
    filters = f; localStorage.setItem(KEY, JSON.stringify(f));
    form.hidden = true; toggle.setAttribute('aria-expanded', 'false');
    step = 0; await refill(); render();
  };
  document.addEventListener('keydown', e => {
    if (!form.hidden || !queue[0]) return;
    if (e.key === ' ' && step < 2 && e.target === document.body) { e.preventDefault(); step++; render(); }
    if (step >= 2 && e.key === '1') answer('again');
    if (step >= 2 && e.key === '2') answer('known');
  });
  try { await loadMeta(); await refill(); render(); }
  catch (e) { $('card').innerHTML = `<p class="error">Couldn't load cards (${esc(String((e as Error).message))}).</p>`; }
}
start();
