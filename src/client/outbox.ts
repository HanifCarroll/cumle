// Answers waiting for the server, one storage entry each (keyed by card id and the review version answered against),
// so two tabs never overwrite each other's entries: a tab adds its own and removes only the one the server acknowledged.
export type Answer = { id: number; result: 'again' | 'known'; seen: number };
type Store = { readonly length: number; key(i: number): string | null; getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void };

const PREFIX = 'cumle.answer.';
const key = (a: Answer) => `${PREFIX}${a.id}.${a.seen}`;

export function outbox(store: Store) {
  return {
    // False when the answer could not be persisted (storage full or blocked): the caller must not treat it as safe.
    add(a: Answer): boolean {
      try { store.setItem(key(a), JSON.stringify(a)); return store.getItem(key(a)) !== null; } catch { return false; }
    },
    remove(a: Answer) {
      try { store.removeItem(key(a)); } catch { /* nothing was stored */ }
    },
    // Every stored answer, including ones left by a tab that was closed before they were sent.
    all(): Answer[] {
      const found: Answer[] = [];
      let keys: string[] = [];
      try { keys = Array.from({ length: store.length }, (_, i) => store.key(i) ?? '').filter(k => k.startsWith(PREFIX)); } catch { /* unreadable storage: nothing to resend */ }
      for (const k of keys) {
        try {
          const a = JSON.parse(store.getItem(k) ?? 'null') as Answer | null;
          if (a && Number.isSafeInteger(a.id) && Number.isSafeInteger(a.seen) && (a.result === 'again' || a.result === 'known') && key(a) === k) found.push(a);
        } catch { /* a malformed entry is skipped */ }
      }
      return found;
    },
  };
}
