import { describe, expect, it } from 'bun:test';
import { createChatController } from '../src/client/chat-ui';

class MockClassList {
  private set = new Set<string>();
  toggle(cls: string, force?: boolean) {
    if (force === undefined) {
      if (this.set.has(cls)) { this.set.delete(cls); return false; }
      this.set.add(cls); return true;
    }
    if (force) this.set.add(cls); else this.set.delete(cls);
    return force;
  }
  add(cls: string) { this.set.add(cls); }
  remove(cls: string) { this.set.delete(cls); }
  contains(cls: string) { return this.set.has(cls); }
}

class MockEl {
  innerHTML = '';
  textContent = '';
  placeholder = '';
  title = '';
  type = '';
  value = '';
  hidden = false;
  scrollHeight = 40;
  scrollTop = 0;
  offsetTop = 0;
  focusCalls = 0;
  style: Record<string, string> = {};
  attrs: Record<string, string> = {};
  classList = new MockClassList();
  listeners = new Map<string, Array<(e: any) => void>>();
  childrenMap = new Map<string, MockEl>();

  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  addEventListener(type: string, fn: (e: any) => void) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  emit(type: string, ev: any = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn({ preventDefault() {}, target: this, ...ev });
  }
  focus() { this.focusCalls++; }
  requestSubmit() { this.emit('submit'); }
  querySelector(sel: string): MockEl | null {
    return this.childrenMap.get(sel) ?? null;
  }
  querySelectorAll(_sel: string): MockEl[] {
    return [];
  }
}

function makeChatDom() {
  const newBtn = new MockEl();
  const closeBtn = new MockEl();
  const messagesEl = new MockEl();
  const formEl = new MockEl();
  const inputEl = new MockEl();
  const sendBtn = new MockEl();
  const drawerEl = new MockEl();
  drawerEl.childrenMap.set('.chat-new', newBtn);
  drawerEl.childrenMap.set('.close-x', closeBtn);
  drawerEl.childrenMap.set('#chat-messages', messagesEl);
  drawerEl.childrenMap.set('.chat-form', formEl);
  drawerEl.childrenMap.set('.chat-input', inputEl);
  drawerEl.childrenMap.set('.chat-send', sendBtn);
  const toggleBtn = new MockEl();
  return { drawerEl, toggleBtn, newBtn, messagesEl, inputEl };
}

describe('createChatController reset behavior', () => {
  it('clears turns on reset() without closing drawer or stealing focus, and aborts in-flight streams cleanly', async () => {
    const dom = makeChatDom();
    const origFetch = globalThis.fetch;
    let rejectFetch!: (err: unknown) => void;
    let aborted = false;

    globalThis.fetch = ((_url: string, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
        rejectFetch(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      });
      return new Promise<Response>((_res, rej) => { rejectFetch = rej; });
    }) as unknown as typeof fetch;

    try {
      let openState = false;
      const ctrl = createChatController({
        drawerEl: dom.drawerEl as unknown as HTMLElement,
        toggleBtn: dom.toggleBtn as unknown as HTMLButtonElement,
        getContext: () => ({ view: 'cards', card: { tr: 'Ben geliyorum.' } }),
        onOpenChange: on => { openState = on; },
      });

      ctrl.ask('Explain this sentence.');
      expect(openState).toBe(true);
      expect(ctrl.isOpen()).toBe(true);
      expect(dom.messagesEl.innerHTML).toContain('Explain this sentence.');
      expect(dom.newBtn.hidden).toBe(false);

      const focusBeforeReset = dom.inputEl.focusCalls;
      ctrl.reset();
      await Promise.resolve();
      await Promise.resolve();

      expect(aborted).toBe(true);
      expect(ctrl.isOpen()).toBe(true);
      expect(openState).toBe(true);
      expect(dom.messagesEl.innerHTML).toContain('Ask about anything on screen.');
      expect(dom.newBtn.hidden).toBe(true);
      expect(dom.inputEl.focusCalls).toBe(focusBeforeReset);

      // Explicit New button click resets with focus.
      ctrl.ask('Another question');
      dom.newBtn.emit('click');
      await Promise.resolve();
      expect(dom.messagesEl.innerHTML).toContain('Ask about anything on screen.');
      expect(dom.inputEl.focusCalls).toBeGreaterThan(focusBeforeReset);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
