// 60-second contrast Sprint drill controller and best-score persistence.
import { GRAMMAR_BY_ID, type GrammarTagId } from '../shared/grammar';
import { pickOcc, type ClipPlayer, type MediaMeta } from './media-player';
import { SPRINT_MODES, type SprintMode, type SprintQuestion } from '../shared/sprint';
import { pieces } from '../shared/words';

const BEST_KEY = 'cumle.sprint.best';
const SPRINT_SECONDS = 60;

type BestScore = { score: number; total: number; seconds: number };
type AnswerRecord = { q: SprintQuestion; picked: number; correct: boolean };

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

function loadBest(): Partial<Record<SprintMode, BestScore>> {
  try { return JSON.parse(localStorage.getItem(BEST_KEY) ?? '{}') ?? {}; } catch { return {}; }
}
function saveBest(mode: SprintMode, rec: BestScore) {
  const all = loadBest();
  const prev = all[mode];
  if (!prev || rec.score > prev.score || (rec.score === prev.score && rec.seconds < prev.seconds)) {
    all[mode] = rec;
    try { localStorage.setItem(BEST_KEY, JSON.stringify(all)); } catch { /* ignore */ }
    return true;
  }
  return false;
}

export type SprintDeps = {
  container: HTMLElement;
  player: ClipPlayer;
  getMedia: () => MediaMeta | null;
  getMaxEp: () => number | null;
  onOpenLesson: (tag: GrammarTagId) => void;
};

export function createSprintController(deps: SprintDeps) {
  let phase: 'menu' | 'loading' | 'active' | 'done' | 'error' = 'menu';
  let mode: SprintMode = 'mixed';
  let questions: SprintQuestion[] = [];
  let idx = 0;
  let results: AnswerRecord[] = [];
  let feedback: { picked: number; correct: boolean } | null = null;
  let timeLeft = SPRINT_SECONDS;
  let paused = false;
  let isNewBest = false;
  let tickTimer = 0;
  let advanceTimer = 0;

  function stopTimers() {
    clearInterval(tickTimer);
    clearTimeout(advanceTimer);
    tickTimer = 0;
    advanceTimer = 0;
  }

  function startClock() {
    stopTimers();
    tickTimer = window.setInterval(() => {
      if (paused || phase !== 'active') return;
      timeLeft = Math.max(0, timeLeft - 1);
      const timerEl = deps.container.querySelector<HTMLElement>('.sprint-sec');
      const barEl = deps.container.querySelector<HTMLElement>('.sprint-bar-fill');
      if (timerEl) timerEl.textContent = `${timeLeft}s`;
      if (barEl) barEl.style.width = `${(timeLeft / SPRINT_SECONDS) * 100}%`;
      if (timeLeft <= 0) finishSprint();
    }, 1000);
  }

  function finishSprint() {
    stopTimers();
    deps.player.stop();
    phase = 'done';
    const score = results.filter(r => r.correct).length;
    const elapsed = Math.max(1, SPRINT_SECONDS - timeLeft);
    isNewBest = questions.length > 0 && saveBest(mode, { score, total: questions.length, seconds: elapsed });
    render();
  }

  function nextQuestion() {
    clearTimeout(advanceTimer);
    feedback = null;
    if (idx + 1 >= questions.length) {
      finishSprint();
    } else {
      idx++;
      render();
    }
  }

  function pickChoice(choiceIdx: number) {
    if (phase !== 'active' || feedback) return;
    const q = questions[idx];
    if (!q) return;
    const correct = choiceIdx === q.correctIndex;
    results.push({ q, picked: choiceIdx, correct });
    feedback = { picked: choiceIdx, correct };
    render();
    if (correct) {
      advanceTimer = window.setTimeout(() => {
        if (!paused && phase === 'active' && feedback) nextQuestion();
      }, 950);
    }
  }

  async function startMode(nextMode: SprintMode) {
    stopTimers();
    deps.player.stop();
    mode = nextMode;
    phase = 'loading';
    questions = [];
    results = [];
    idx = 0;
    feedback = null;
    timeLeft = SPRINT_SECONDS;
    isNewBest = false;
    render();
    try {
      const p = new URLSearchParams({ mode: nextMode, count: '10' });
      const maxEp = deps.getMaxEp();
      if (maxEp) p.set('maxEp', String(maxEp));
      const res = await fetch(`/api/sprint?${p}`, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { mode: SprintMode; questions: SprintQuestion[] };
      questions = data.questions;
      if (!questions.length) throw new Error('empty');
      phase = 'active';
      render();
      startClock();
    } catch {
      phase = 'error';
      render();
    }
  }

  function formatSentence(q: SprintQuestion): string {
    const toks = pieces(q.tr);
    let wi = -1;
    return toks.map(p => {
      if (!p.word) return esc(p.pre);
      const cur = ++wi;
      const hi = cur === q.targetWordIndex ? `<mark class="sprint-mark">${esc(p.word)}</mark>` : esc(p.word);
      return `${esc(p.pre)}${hi}${esc(p.post)}`;
    }).join(' ');
  }

  function render() {
    const best = loadBest();
    if (phase === 'menu') {
      deps.container.innerHTML = `<div class="sprint-menu">
        <div class="sprint-intro">
          <h2>60-Second Recognition Sprints</h2>
          <p>Train split-second reading reflexes on Turkish endings. Pick a drill, tap the right meaning before the clock runs out.</p>
        </div>
        <div class="lesson-grid">${SPRINT_MODES.map(m => {
          const b = best[m.id];
          return `<button class="lesson-card sprint-mode-card" type="button" data-sprint-start="${esc(m.id)}">
            <div class="lc-top"><span class="ending-pill">60s · 10 cards</span>${b ? `<span class="studied-pill">Best ${b.score}/${b.total} · ${b.seconds}s</span>` : ''}</div>
            <h3>${esc(m.title)}</h3>
            <p>${esc(m.subtitle)}</p>
          </button>`;
        }).join('')}</div>
      </div>`;
      return;
    }

    if (phase === 'loading') {
      deps.container.innerHTML = '<div class="card"><p class="note">Preparing sprint…</p></div>';
      return;
    }
    if (phase === 'error') {
      deps.container.innerHTML = `<div class="card"><div class="note"><p>Couldn’t load sprint cards for these settings.</p><div class="row-actions"><button class="primary" type="button" data-sprint-start="${esc(mode)}">Try again</button><button class="ghost" type="button" data-sprint-menu>All drills</button></div></div></div>`;
      return;
    }

    if (phase === 'done') {
      const score = results.filter(r => r.correct).length;
      const elapsed = Math.max(1, SPRINT_SECONDS - timeLeft);
      const missed = results.filter(r => !r.correct);
      const meta = SPRINT_MODES.find(m => m.id === mode)!;
      deps.container.innerHTML = `<div class="card sprint-done">
        <div class="meta"><span>${esc(meta.title)}</span>${isNewBest ? '<span class="i1-pill">New personal best!</span>' : ''}</div>
        <h2 class="sprint-score">${score} / ${questions.length}</h2>
        <p class="sprint-sub">${results.length} answered in ${elapsed}s</p>
        ${missed.length ? `<div class="sprint-review"><h3>Review what tripped you up</h3>${missed.map(r => `
          <div class="lesson-ex">
            <p class="tr-line" lang="tr">${formatSentence(r.q)}</p>
            <p class="en-line">${esc(r.q.colloquial)}</p>
            <p class="why-line">${esc(r.q.explainLine)} · <button class="link" type="button" data-open-lesson="${esc(r.q.tag)}">${esc(GRAMMAR_BY_ID[r.q.tag].chip)} lesson</button></p>
          </div>`).join('')}</div>` : '<p class="sprint-perfect">Clean sweep! Zero misses.</p>'}
        <div class="row-actions">
          <button class="primary" type="button" data-sprint-start="${esc(mode)}">Play again</button>
          <button class="ghost" type="button" data-sprint-menu>Switch drill</button>
        </div>
      </div>`;
      return;
    }

    const q = questions[idx];
    const media = deps.getMedia();
    const occ = pickOcc(q.occ, media);
    const clipId = `sprint-${idx}-${q.id}`;
    const playing = deps.player.activeId() === clipId;
    const playBtn = occ ? `<button class="play-mini${playing ? ' playing' : ''}" type="button" data-sprint-play>${playing ? '■ Stop' : '▶ Listen'}</button>` : '';
    const streak = (() => { let s = 0; for (let k = results.length - 1; k >= 0 && results[k].correct; k--) s++; return s; })();

    deps.container.innerHTML = `<div class="card sprint-card">
      <div class="sprint-bar"><div class="sprint-bar-fill" style="width:${(timeLeft / SPRINT_SECONDS) * 100}%"></div></div>
      <div class="meta">
        <span>${idx + 1} / ${questions.length}</span>
        ${streak >= 2 ? `<span class="i1-pill">${streak} streak</span>` : ''}
        <span class="sprint-sec">${timeLeft}s</span>
        <button class="link" type="button" data-sprint-menu>Quit</button>
      </div>
      <div class="sprint-qrow">
        <p class="sprint-prompt">${esc(q.prompt)}</p>
        ${playBtn}
      </div>
      <p class="tr sprint-tr" lang="tr">${formatSentence(q)}</p>
      <div class="sprint-choices">${q.choices.map((ch, ci) => {
        let cls = 'sprint-choice';
        if (feedback) {
          if (ci === q.correctIndex) cls += ' right';
          else if (ci === feedback.picked) cls += ' wrong';
        }
        return `<button class="${cls}" type="button" data-sprint-choice="${ci}"${feedback ? ' disabled' : ''}><kbd>${ci + 1}</kbd><span>${esc(ch)}</span></button>`;
      }).join('')}</div>
      ${feedback ? `<div class="sprint-fb ${feedback.correct ? 'ok' : 'no'}">
        <p class="fb-exp">${esc(q.explainLine)}</p>
        <p class="fb-en">“${esc(q.colloquial)}”</p>
        <div class="fb-actions">
          <button class="link" type="button" data-open-lesson="${esc(q.tag)}">Read ${esc(GRAMMAR_BY_ID[q.tag].chip)} lesson</button>
          <button class="primary" type="button" data-sprint-next>${idx + 1 >= questions.length ? 'See score' : 'Next →'}</button>
        </div>
      </div>` : ''}
    </div>`;
  }

  deps.container.addEventListener('click', e => {
    const t = e.target as HTMLElement;
    const startBtn = t.closest<HTMLElement>('[data-sprint-start]');
    if (startBtn) { void startMode(startBtn.dataset.sprintStart as SprintMode); return; }
    if (t.closest('[data-sprint-menu]')) { stopTimers(); deps.player.stop(); phase = 'menu'; render(); return; }
    const choiceBtn = t.closest<HTMLElement>('[data-sprint-choice]');
    if (choiceBtn) { pickChoice(Number(choiceBtn.dataset.sprintChoice)); return; }
    if (t.closest('[data-sprint-next]')) { nextQuestion(); return; }
    if (t.closest('[data-sprint-play]')) {
      const q = questions[idx];
      const occ = q ? pickOcc(q.occ, deps.getMedia()) : null;
      if (occ) void deps.player.play(`sprint-${idx}-${q.id}`, occ[0], occ[1], occ[2], 1);
      return;
    }
    const lessonBtn = t.closest<HTMLElement>('[data-open-lesson]');
    if (lessonBtn) {
      paused = true;
      deps.onOpenLesson(lessonBtn.dataset.openLesson as GrammarTagId);
    }
  });

  return {
    open: render,
    rerender: render,
    getContext() {
      const q = phase === 'active' ? questions[idx] : null;
      const score = results.filter(r => r.correct).length;
      return {
        view: 'sprint' as const,
        phase,
        mode,
        questionIndex: idx + 1,
        totalQuestions: questions.length,
        answered: results.length,
        score,
        timeLeft,
        currentQuestion: q ? {
          tr: q.tr,
          colloquial: q.colloquial,
          tag: q.tag,
          prompt: q.prompt,
          choices: q.choices,
          targetWordIndex: q.targetWordIndex,
        } : null,
        feedback,
      };
    },
    setPaused(next: boolean) { paused = next; },
    leave() { stopTimers(); deps.player.stop(); phase = 'menu'; },
    handleKey(e: KeyboardEvent): boolean {
      if (phase !== 'active') return false;
      if (!feedback && (e.key === '1' || e.key === '2')) {
        e.preventDefault();
        pickChoice(Number(e.key) - 1);
        return true;
      }
      if (feedback && (e.key === ' ' || e.key === 'Enter')) {
        e.preventDefault();
        nextQuestion();
        return true;
      }
      return false;
    },
  };
}
