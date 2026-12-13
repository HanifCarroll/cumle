// Right-docked Ask AI chat drawer controller with SSE streaming and safe reset on navigation.
export type ChatTurn = {
  role: 'user' | 'assistant';
  content: string;
  error?: boolean;
};

export type ChatContextPayload = {
  view: 'cards' | 'episodes' | 'sprint' | 'lessons';
  [k: string]: unknown;
};

export type ChatControllerDeps = {
  drawerEl: HTMLElement;
  toggleBtn: HTMLButtonElement;
  getContext: () => ChatContextPayload;
  onOpenChange: (open: boolean) => void;
};

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

function formatInline(raw: string): string {
  let out = esc(raw);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  return out;
}

export function renderMarkdown(md: string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const html: string[] = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      html.push('</ul>');
      inList = false;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      closeList();
      continue;
    }
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    if (bullet) {
      if (!inList) {
        html.push('<ul>');
        inList = true;
      }
      html.push(`<li>${formatInline(bullet[1])}</li>`);
      continue;
    }
    closeList();
    const heading = line.match(/^#{1,3}\s+(.*)$/);
    if (heading) {
      html.push(`<p><strong>${formatInline(heading[1])}</strong></p>`);
    } else {
      html.push(`<p>${formatInline(line)}</p>`);
    }
  }
  closeList();
  return html.join('');
}

export function createChatController(deps: ChatControllerDeps) {
  let isOpen = false;
  let streaming = false;
  let abortCtrl: AbortController | null = null;
  let turns: ChatTurn[] = [];

  deps.drawerEl.innerHTML = `
    <div class="chat-head">
      <h2>Ask</h2>
      <button type="button" class="link chat-new" hidden>New</button>
      <button type="button" class="ghost close-x" aria-label="Close chat">×</button>
    </div>
    <div id="chat-messages" class="chat-messages" aria-live="polite">
      <p class="chat-empty">Ask about anything on screen.</p>
    </div>
    <form class="chat-form">
      <textarea class="chat-input" rows="1" placeholder="Ask a question…" aria-label="Message DeepSeek"></textarea>
      <button type="submit" class="chat-send" aria-label="Send">↑</button>
    </form>`;

  const newBtn = deps.drawerEl.querySelector<HTMLButtonElement>('.chat-new')!;
  const closeBtn = deps.drawerEl.querySelector<HTMLButtonElement>('.close-x')!;
  const messagesEl = deps.drawerEl.querySelector<HTMLDivElement>('#chat-messages')!;
  const formEl = deps.drawerEl.querySelector<HTMLFormElement>('.chat-form')!;
  const inputEl = deps.drawerEl.querySelector<HTMLTextAreaElement>('.chat-input')!;
  const sendBtn = deps.drawerEl.querySelector<HTMLButtonElement>('.chat-send')!;

  const syncComposer = () => {
    inputEl.placeholder = turns.length ? 'Ask a follow-up…' : 'Ask a question…';
    newBtn.hidden = turns.length === 0;
    messagesEl.classList.toggle('has-msgs', turns.length > 0);
    if (streaming) {
      sendBtn.textContent = '■';
      sendBtn.title = 'Stop';
      sendBtn.setAttribute('aria-label', 'Stop');
      sendBtn.type = 'button';
      sendBtn.classList.add('stop');
    } else {
      sendBtn.textContent = '↑';
      sendBtn.title = 'Send';
      sendBtn.setAttribute('aria-label', 'Send');
      sendBtn.type = 'submit';
      sendBtn.classList.remove('stop');
    }
  };

  const resizeInput = () => {
    inputEl.style.height = 'auto';
    inputEl.style.height = `${Math.min(120, Math.max(40, inputEl.scrollHeight))}px`;
  };

  const renderMessages = () => {
    if (!turns.length) {
      messagesEl.innerHTML = '<p class="chat-empty">Ask about anything on screen.</p>';
      syncComposer();
      return;
    }
    messagesEl.innerHTML = turns
      .map((t, i) => {
        if (t.role === 'user') {
          return `<div class="chat-msg chat-user"><p>${esc(t.content)}</p></div>`;
        }
        const retry = t.error ? ` <button type="button" class="link chat-retry" data-retry="${i}">Retry</button>` : '';
        const body = t.content
          ? renderMarkdown(t.content)
          : (streaming && i === turns.length - 1 ? '<p class="chat-thinking">Thinking…</p>' : '');
        return `<div class="chat-msg chat-assistant${t.error ? ' error' : ''}">${body}${retry}</div>`;
      })
      .join('');
    syncComposer();
  };

  const scrollToReplyTop = () => {
    const assistantEls = messagesEl.querySelectorAll<HTMLElement>('.chat-assistant');
    const latest = assistantEls[assistantEls.length - 1];
    if (!latest) return;
    const top = Math.max(0, latest.offsetTop - 12);
    if (typeof messagesEl.scrollTo === 'function') {
      messagesEl.scrollTo({ top, behavior: 'smooth' });
    } else {
      messagesEl.scrollTop = top;
    }
  };

  const setOpen = (next: boolean) => {
    if (isOpen === next) return;
    isOpen = next;
    deps.drawerEl.setAttribute('aria-hidden', String(!next));
    deps.toggleBtn.setAttribute('aria-expanded', String(next));
    deps.toggleBtn.classList.toggle('has-active', next);
    deps.onOpenChange(next);
    if (next) {
      setTimeout(() => {
        try { inputEl.focus({ preventScroll: true }); } catch { inputEl.focus(); }
      }, 40);
    }
  };

  const sendPrompt = async (promptText: string, reuseLastUser = false) => {
    const text = promptText.trim();
    if (!text || streaming) return;

    if (reuseLastUser && turns.length >= 2 && turns[turns.length - 1].role === 'assistant') {
      turns[turns.length - 1] = { role: 'assistant', content: '', error: false };
    } else {
      turns.push({ role: 'user', content: text });
      turns.push({ role: 'assistant', content: '' });
    }

    streaming = true;
    renderMessages();
    scrollToReplyTop();

    const payloadMessages = turns
      .slice(0, -1)
      .filter(t => !t.error && t.content.trim().length > 0)
      .map(({ role, content }) => ({ role, content }));

    const myCtrl = new AbortController();
    abortCtrl = myCtrl;
    const replyTurn = turns[turns.length - 1];
    const renderLatest = () => {
      const assistantEls = messagesEl.querySelectorAll<HTMLElement>('.chat-assistant');
      const latestEl = assistantEls[assistantEls.length - 1];
      if (!latestEl) return;
      if (replyTurn.error) {
        renderMessages();
        return;
      }
      latestEl.innerHTML = replyTurn.content
        ? renderMarkdown(replyTurn.content)
        : '<p class="chat-thinking">Thinking…</p>';
    };

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          context: deps.getContext(),
          messages: payloadMessages,
          stream: true,
        }),
        signal: abortCtrl.signal,
      });

      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done || abortCtrl !== myCtrl) break;
        buf += decoder.decode(value, { stream: true });
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          nl = buf.indexOf('\n');
          if (!line.startsWith('data:')) continue;
          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') continue;
          try {
            const parsed = JSON.parse(dataStr) as { delta?: string };
            if (typeof parsed.delta === 'string' && parsed.delta.length > 0) {
              replyTurn.content += parsed.delta;
              renderLatest();
            }
          } catch { /* ignore partial frame */ }
        }
      }
      if (abortCtrl === myCtrl && !replyTurn.content.trim()) {
        replyTurn.content = 'No response returned.';
        replyTurn.error = true;
      }
    } catch (err) {
      if (abortCtrl !== myCtrl) return;
      if ((err as { name?: string })?.name === 'AbortError') {
        if (!replyTurn.content.trim()) turns.splice(-1, 1);
      } else {
        replyTurn.content = 'Couldn’t reach DeepSeek right now.';
        replyTurn.error = true;
      }
    } finally {
      if (abortCtrl === myCtrl) {
        streaming = false;
        abortCtrl = null;
        renderMessages();
      }
    }
  };

  const reset = (opts?: { focus?: boolean }) => {
    if (!turns.length && !streaming) return;
    const prevCtrl = abortCtrl;
    abortCtrl = null;
    streaming = false;
    turns = [];
    prevCtrl?.abort();
    renderMessages();
    if (opts?.focus) {
      try { inputEl.focus({ preventScroll: true }); } catch { inputEl.focus(); }
    }
  };

  newBtn.addEventListener('click', () => reset({ focus: true }));

  closeBtn.addEventListener('click', () => setOpen(false));

  messagesEl.addEventListener('click', e => {
    const retryBtn = (e.target as HTMLElement).closest<HTMLElement>('[data-retry]');
    if (!retryBtn || streaming) return;
    const prevUser = [...turns].reverse().find(t => t.role === 'user');
    if (prevUser) void sendPrompt(prevUser.content, true);
  });

  sendBtn.addEventListener('click', () => {
    if (streaming) abortCtrl?.abort();
  });

  formEl.addEventListener('submit', e => {
    e.preventDefault();
    if (streaming) return;
    const text = inputEl.value.trim();
    if (!text) return;
    inputEl.value = '';
    resizeInput();
    void sendPrompt(text);
  });

  inputEl.addEventListener('input', resizeInput);
  inputEl.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      formEl.requestSubmit();
    }
  });

  syncComposer();

  return {
    open() { setOpen(true); },
    close() { setOpen(false); },
    toggle() { setOpen(!isOpen); },
    isOpen: () => isOpen,
    reset(opts?: { focus?: boolean }) { reset(opts); },
    ask(prompt: string) {
      setOpen(true);
      void sendPrompt(prompt);
    },
  };
}
