// Episode Reader chronological dialogue controller with inline glosses, audio, and 20-card Pre-Watch Prep.
import { GRAMMAR_BY_ID, isGrammarTag, type BreakdownEntry, type GrammarTagId } from '../shared/grammar';
import { pickOcc, spriteFrame, type ClipPlayer, type MediaMeta, type OccTuple } from './media-player';
import { explain } from '../shared/parts';
import { normalizeLemma } from '../shared/vocab';
import { pieces } from '../shared/words';
import { xraySentence } from '../shared/xray';

export type EpisodeLine = {
  id: number;
  tr: string;
  literal: string;
  colloquial: string;
  level: string;
  type: string;
  words: number;
  eps: number[];
  occ: OccTuple[];
  breakdown: BreakdownEntry[] | null;
  tags?: GrammarTagId[];
  unknownLemmas?: string[];
  startMs: number;
  endMs: number;
  review: null | { due: number; interval: number; reps: number; last: number };
};

import type { GlossMode } from './url-state';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const clock = (ms: number) => {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600);
  return `${h ? `${h}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}` : Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export type EpisodeDeps = {
  container: HTMLElement;
  player: ClipPlayer;
  getMeta: () => { episodes: [number, number][]; media: MediaMeta | null };
  getWatchedMax: () => number;
  getXray: () => boolean;
  onToggleXray: () => void;
  onStartPrep: (ep: number) => void;
  onMarkWatched: (ep: number) => void;
  onOpenLesson: (tag: GrammarTagId) => void;
  onToggleLemma: (lemma: string, known: boolean) => Promise<void>;
  onStateChange?: (ep: number, gloss: GlossMode, push: boolean) => void;
  knownSet: Set<string>;
};

export function createEpisodesController(deps: EpisodeDeps) {
  let ep = Math.min(104, deps.getWatchedMax() + 1);
  let offset = 0;
  let total = 0;
  let lines: EpisodeLine[] = [];
  let loading = false;
  let error = false;
  let glossMode: GlossMode = 'unknown';
  let openTranslations = new Set<number>();
  let selectedWord: { lineIdx: number; wordIdx: number } | null = null;
  let readabilityPct: number | null = null;

  async function fetchEpisode(targetEp: number, targetOffset: number, append = false) {
    loading = true;
    error = false;
    if (!append) render();
    try {
      const res = await fetch(`/api/episode/${targetEp}?offset=${targetOffset}&limit=60`, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as {
        ep: number;
        total: number;
        offset: number;
        lines: EpisodeLine[];
        knownLemmas: string[];
      };
      for (const l of data.knownLemmas) deps.knownSet.add(l);
      ep = data.ep;
      total = data.total;
      offset = data.offset;
      lines = append ? [...lines, ...data.lines] : data.lines;
      if (!append) {
        selectedWord = null;
        openTranslations.clear();
      }
      // Compute readable word percentage across currently loaded lines using knownSet.
      let totalWords = 0, knownWords = 0;
      for (const line of lines) {
        for (const entry of line.breakdown ?? []) {
          const lem = normalizeLemma(entry.base || entry.w);
          if (!lem) continue;
          totalWords++;
          if (deps.knownSet.has(lem)) knownWords++;
        }
      }
      readabilityPct = totalWords ? Math.round((knownWords / totalWords) * 100) : null;
      loading = false;
      render();
    } catch {
      loading = false;
      error = true;
      render();
    }
  }

  function wordCardHtml(word: string, e: BreakdownEntry): string {
    const lemma = normalizeLemma(e.base || e.w);
    const isKnown = lemma ? deps.knownSet.has(lemma) : false;
    const x = explain(word, e.parts ?? '', e.base ?? '');
    const from = e.base && e.base.toLocaleLowerCase('tr') !== word.toLocaleLowerCase('tr') ? `<span class="base">from <i lang="tr">${esc(e.base)}</i></span>` : '';
    const row = (cls: string, text: string, meaning: string) => `<li class="${cls}"><b lang="tr">${esc(text)}</b><span>${esc(meaning)}</span></li>`;
    const split = x.split ? `<ul class="split">${row('root', x.split.root, x.split.rootMeaning)}${x.split.endings.map(g => row('end', g.text, g.meaning)).join('')}</ul>` : '';
    const knowBtn = lemma ? `<button class="know-word-btn${isKnown ? ' on' : ''}" type="button" data-ep-lemma="${esc(lemma)}" data-known="${isKnown ? '0' : '1'}">${isKnown ? 'Known word ✓' : 'Mark word known'}</button>` : '';
    return `<div class="wordcard ep-wordcard">
      <div class="head"><strong lang="tr">${esc(word)}</strong>${from}${knowBtn}</div>
      <p class="meaning">${esc(e.meaning)}</p>${split}${x.text ? `<p class="parts">${esc(x.text)}</p>` : ''}${x.note ? `<p class="parts note-line">${esc(x.note)}</p>` : ''}</div>`;
  }

  function render() {
    const meta = deps.getMeta();
    const epOptions = (meta.episodes.length ? meta.episodes : Array.from({ length: 104 }, (_, i) => [i + 1, 0] as [number, number]))
      .map(([n]) => `<option value="${n}"${n === ep ? ' selected' : ''}>Episode ${n}</option>`)
      .join('');
    const hasMedia = Boolean(meta.media?.episodes?.includes(ep));
    const xrayOn = deps.getXray();
    const watchedMax = deps.getWatchedMax();
    const activeClip = deps.player.activeId();

    const controls = `<div class="ep-head">
      <div class="ep-head-row">
        <div class="ep-picker">
          <button class="ghost" type="button" data-ep-step="-1" aria-label="Previous episode"${ep <= 1 ? ' disabled' : ''}>‹</button>
          <select id="ep-reader-select" aria-label="Episode">${epOptions}</select>
          <button class="ghost" type="button" data-ep-step="1" aria-label="Next episode"${ep >= 104 ? ' disabled' : ''}>›</button>
        </div>
        <button class="primary" type="button" data-ep-prep="${ep}">Prep Ep ${ep} (20 cards)</button>
        <button class="ghost${ep <= watchedMax ? ' active-pill' : ''}" type="button" data-ep-watched="${ep}">${ep <= watchedMax ? `Watched (≤${watchedMax})` : `Mark Ep ${ep} watched`}</button>
      </div>
      <div class="ep-subrow">
        <div class="seg" role="group" aria-label="Inline glosses">
          <button type="button" class="${glossMode === 'unknown' ? 'on' : ''}" data-ep-gloss="unknown">Unknown glosses</button>
          <button type="button" class="${glossMode === 'all' ? 'on' : ''}" data-ep-gloss="all">All</button>
          <button type="button" class="${glossMode === 'off' ? 'on' : ''}" data-ep-gloss="off">Off</button>
        </div>
        <button class="ghost${xrayOn ? ' active-pill' : ''}" type="button" data-ep-xray>X-Ray${xrayOn ? ' · On' : ''}</button>
        <span class="ep-stat">${total ? `${total.toLocaleString('en-US')} lines` : ''}${readabilityPct != null ? ` · ~${readabilityPct}% known words` : ''}${hasMedia ? ' · Audio ready' : ''}</span>
      </div>
      <div class="ep-jumps">
        <span>Jump:</span>
        <button class="link" type="button" data-ep-jump="0">Start</button>
        <button class="link" type="button" data-ep-jump="0.25">25%</button>
        <button class="link" type="button" data-ep-jump="0.5">50%</button>
        <button class="link" type="button" data-ep-jump="0.75">75%</button>
      </div>
    </div>`;

    let body = '';
    if (loading && !lines.length) {
      body = '<p class="note">Loading episode dialogue…</p>';
    } else if (error && !lines.length) {
      body = '<div class="note"><p>Couldn’t load episode lines.</p><button class="ghost" type="button" data-ep-reload>Try again</button></div>';
    } else if (!lines.length) {
      body = '<p class="note">No dialogue indexed for this episode yet.</p>';
    } else {
      const listHtml = lines.map((line, li) => {
        const toks = pieces(line.tr);
        const wordCount = toks.filter(p => p.word).length;
        const aligned = line.breakdown && line.breakdown.length === wordCount ? line.breakdown : null;
        const xTokens = xrayOn ? xraySentence(line.tr, aligned) : null;
        const xByIdx = xTokens ? new Map(xTokens.filter(t => t.wordIndex >= 0).map(t => [t.wordIndex, t])) : null;
        let wi = -1;

        const wordsHtml = toks.map(p => {
          if (!p.word) return esc(p.pre);
          const idx = ++wi;
          const entry = aligned ? aligned[idx] : null;
          const lemma = entry ? normalizeLemma(entry.base || entry.w) : '';
          const known = lemma ? deps.knownSet.has(lemma) : true;
          const showGloss = entry?.meaning && (glossMode === 'all' || (glossMode === 'unknown' && !known));
          const xt = xByIdx?.get(idx);
          const inner = xt && xt.endingsText
            ? `${esc(xt.root)}<span class="xray-end">${esc(xt.endingsText)}</span>`
            : esc(p.word);
          const isSel = selectedWord?.lineIdx === li && selectedWord?.wordIdx === idx;
          const btn = entry
            ? `<button class="ep-w${isSel ? ' on' : ''}${!known ? ' is-new' : ''}" type="button" data-ep-word="${li}:${idx}">${inner}</button>`
            : inner;
          const glossHtml = showGloss ? `<span class="ep-gloss">${esc(entry!.meaning)}</span>` : '';
          return `<span class="ep-tok"><span>${esc(p.pre)}${btn}${esc(p.post)}</span>${glossHtml}</span>`;
        }).join(' ');

        const clipId = `ep-${ep}-${li}-${line.id}`;
        const playing = activeClip === clipId;
        const mediaOcc = hasMedia ? pickOcc([[ep, line.startMs, line.endMs]], meta.media, ep) : null;
        const playBtn = mediaOcc
          ? `<button class="play-mini${playing ? ' playing' : ''}" type="button" data-ep-play="${li}" aria-label="${playing ? 'Stop audio' : 'Play line audio'}">${playing ? '■' : '▶'}</button>`
          : '';
        const frameHtml = playing && mediaOcc && meta.media
          ? (() => {
              const f = spriteFrame(mediaOcc, meta.media);
              return `<div class="ep-thumb" style="background-image:url('${esc(f.url)}');background-size:${f.bgSize};background-position:${f.bgPos}"></div>`;
            })()
          : '';

        const selEntry = selectedWord?.lineIdx === li && aligned ? aligned[selectedWord.wordIdx] : null;
        const selWordText = selectedWord?.lineIdx === li ? toks.filter(p => p.word)[selectedWord.wordIdx]?.word : null;
        const wcHtml = selEntry && selWordText ? wordCardHtml(selWordText, selEntry) : '';

        const trOpen = openTranslations.has(line.id);
        const chipsHtml = trOpen && line.tags?.length
          ? `<div class="tag-chips">${line.tags.map(t => `<button class="tag-chip" type="button" data-open-lesson="${esc(t)}">${esc(GRAMMAR_BY_ID[t].chip)}</button>`).join('')}</div>`
          : '';

        return `<article class="ep-line" data-line-idx="${li}">
          <div class="ep-line-top">
            ${playBtn}
            <span class="ep-time">${clock(line.startMs)}</span>
            <span class="ep-lvl">${esc(line.level)}</span>
            <button class="link ep-tr-btn" type="button" data-ep-trans="${line.id}">${trOpen ? 'Hide English' : 'English'}</button>
          </div>
          ${frameHtml}
          <p class="ep-tr" lang="tr">${wordsHtml}</p>
          ${wcHtml}
          ${trOpen ? `<p class="ep-en">${esc(line.colloquial)}</p>${chipsHtml}` : ''}
        </article>`;
      }).join('');

      const moreBtn = lines.length < total
        ? `<div class="ep-more"><button class="ghost" type="button" data-ep-more${loading ? ' disabled' : ''}>${loading ? 'Loading…' : `Load next 60 (${total - lines.length} remaining)`}</button></div>`
        : '<p class="ep-end">End of episode dialogue.</p>';

      body = `<div class="ep-stream">${listHtml}</div>${moreBtn}`;
    }

    deps.container.innerHTML = controls + body;
  }

  deps.container.addEventListener('change', e => {
    const sel = (e.target as HTMLElement).closest<HTMLSelectElement>('#ep-reader-select');
    if (sel) {
      const next = Number(sel.value);
      deps.player.stop();
      deps.onStateChange?.(next, glossMode, true);
      void fetchEpisode(next, 0);
    }
  });

  deps.container.addEventListener('click', e => {
    const t = e.target as HTMLElement;
    const stepBtn = t.closest<HTMLElement>('[data-ep-step]');
    if (stepBtn) {
      const next = Math.min(104, Math.max(1, ep + Number(stepBtn.dataset.epStep)));
      if (next !== ep) {
        deps.player.stop();
        deps.onStateChange?.(next, glossMode, true);
        void fetchEpisode(next, 0);
      }
      return;
    }
    const prepBtn = t.closest<HTMLElement>('[data-ep-prep]');
    if (prepBtn) {
      deps.player.stop();
      deps.onStartPrep(Number(prepBtn.dataset.epPrep));
      return;
    }
    const watchBtn = t.closest<HTMLElement>('[data-ep-watched]');
    if (watchBtn) {
      deps.onMarkWatched(Number(watchBtn.dataset.epWatched));
      render();
      return;
    }
    const glossBtn = t.closest<HTMLElement>('[data-ep-gloss]');
    if (glossBtn) {
      glossMode = glossBtn.dataset.epGloss as GlossMode;
      deps.onStateChange?.(ep, glossMode, false);
      render();
      return;
    }
    if (t.closest('[data-ep-xray]')) {
      deps.onToggleXray();
      render();
      return;
    }
    const jumpBtn = t.closest<HTMLElement>('[data-ep-jump]');
    if (jumpBtn) {
      const frac = Number(jumpBtn.dataset.epJump);
      const targetOffset = Math.max(0, Math.floor((total || 0) * frac));
      deps.player.stop();
      void fetchEpisode(ep, targetOffset);
      return;
    }
    if (t.closest('[data-ep-more]')) {
      void fetchEpisode(ep, offset + 60, true);
      return;
    }
    if (t.closest('[data-ep-reload]')) {
      void fetchEpisode(ep, offset);
      return;
    }
    const playBtn = t.closest<HTMLElement>('[data-ep-play]');
    if (playBtn) {
      const li = Number(playBtn.dataset.epPlay);
      const line = lines[li];
      if (line) {
        void deps.player.play(`ep-${ep}-${li}-${line.id}`, ep, line.startMs, line.endMs, 1);
      }
      return;
    }
    const lemmaBtn = t.closest<HTMLElement>('[data-ep-lemma]');
    if (lemmaBtn) {
      const lemma = lemmaBtn.dataset.epLemma!;
      const known = lemmaBtn.dataset.known === '1';
      void deps.onToggleLemma(lemma, known).then(() => render());
      return;
    }
    const transBtn = t.closest<HTMLElement>('[data-ep-trans]');
    if (transBtn) {
      const id = Number(transBtn.dataset.epTrans);
      if (openTranslations.has(id)) openTranslations.delete(id);
      else openTranslations.add(id);
      render();
      return;
    }
    const lessonBtn = t.closest<HTMLElement>('[data-open-lesson]');
    if (lessonBtn && isGrammarTag(lessonBtn.dataset.openLesson)) {
      deps.onOpenLesson(lessonBtn.dataset.openLesson);
      return;
    }
    const wordBtn = t.closest<HTMLElement>('[data-ep-word]');
    if (wordBtn) {
      const [liStr, wiStr] = wordBtn.dataset.epWord!.split(':');
      const li = Number(liStr), wi = Number(wiStr);
      selectedWord = selectedWord?.lineIdx === li && selectedWord.wordIdx === wi ? null : { lineIdx: li, wordIdx: wi };
      render();
    }
  });

  return {
    open(targetEp?: number, nextGloss?: GlossMode) {
      if (nextGloss) glossMode = nextGloss;
      const nextEp = targetEp ?? (lines.length ? ep : Math.min(104, deps.getWatchedMax() + 1));
      if (!lines.length || (targetEp != null && targetEp !== ep)) {
        void fetchEpisode(nextEp, 0);
      } else {
        render();
      }
    },
    getState() { return { ep, glossMode }; },
    applyState(nextEp: number | null, nextGloss: GlossMode) {
      glossMode = nextGloss;
      if (nextEp != null && nextEp !== ep) {
        void fetchEpisode(nextEp, 0);
      } else {
        render();
      }
    },
    rerender: render,
    getContext() {
      const containerTop = deps.container.scrollTop;
      const lineEls = [...deps.container.querySelectorAll<HTMLElement>('[data-ep-line-idx]')];
      let firstVisible = 0;
      for (const el of lineEls) {
        if (el.offsetTop + el.offsetHeight >= containerTop) {
          firstVisible = Number(el.dataset.epLineIdx) || 0;
          break;
        }
      }
      const start = Math.max(0, firstVisible - 3);
      const visibleLines = lines.slice(start, start + 18).map((l, idx) => ({
        index: start + idx + 1,
        time: clock(l.startMs),
        tr: l.tr,
        en: l.colloquial,
        breakdown: l.breakdown,
      }));
      const selLine = selectedWord ? lines[selectedWord.lineIdx] : null;
      const selEntry = selLine?.breakdown?.[selectedWord!.wordIdx] ?? null;
      return {
        view: 'episodes' as const,
        ep,
        glossMode,
        totalLines: total,
        readabilityPct,
        selectedWord: selEntry ? { lineTr: selLine?.tr, word: selEntry } : null,
        visibleLines,
      };
    },
  };
}
