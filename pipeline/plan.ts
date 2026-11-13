// Pure helpers for translate.ts: which sentences to send, in what order, and reading the ChatGPT weekly meter.
import type { Item } from './llm';

export type Sentence = { id: number; tr: string; occ: [number, number, number][] };
export type Batch = { name: string; items: Item[] };

// Never-translated sentences first, then rows from models outside keepModels (redo), each in episode and subtitle order.
// keepModels undefined means every stored row counts as done.
export function planBatches(all: Sentence[], done: Map<number, string>, en: Record<string, [number, number, string][]>,
  opts: { size: number; keepModels?: string[]; episodes?: number[] }): Batch[] {
  const groups = [new Map<number, (Sentence & { at: number })[]>(), new Map<number, (Sentence & { at: number })[]>()];
  for (const s of all) {
    const model = done.get(s.id);
    const group = model === undefined ? 0 : opts.keepModels && !opts.keepModels.includes(model) ? 1 : -1;
    if (group < 0) continue;
    // Each sentence belongs to the episode where it first appears.
    const [ep, at] = s.occ[0];
    if (opts.episodes && !opts.episodes.includes(ep)) continue;
    const byEp = groups[group];
    (byEp.get(ep) ?? byEp.set(ep, []).get(ep)!).push({ ...s, at });
  }
  const batches: Batch[] = [];
  groups.forEach((byEp, g) => {
    for (const ep of [...byEp.keys()].sort((a, b) => a - b)) {
      const list = byEp.get(ep)!.sort((a, b) => a.at - b.at);
      for (let i = 0; i < list.length; i += opts.size) {
        const items = list.slice(i, i + opts.size).map((s, j) => {
          const [, start, end] = s.occ[0];
          const ctx = (en[ep] ?? []).filter(c => c[1] > start - 1500 && c[0] < end + 1500).map(c => c[2]).join(' / ');
          return { n: j + 1, id: s.id, tr: s.tr, en: ctx || undefined };
        });
        batches.push({ name: `ep${String(ep).padStart(3, '0')}-${g ? 'r' : ''}${i / opts.size + 1}-${items[0].id}`, items });
      }
    }
  });
  return batches;
}

// GET https://chatgpt.com/backend-api/wham/usage → weekly used share as a fraction (0.18 for 18%).
export function parseChatgptUsage(body: unknown): number {
  const pct = (body as any)?.rate_limit?.primary_window?.used_percent;
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0) throw new Error('ChatGPT usage response has no primary_window.used_percent');
  return pct / 100;
}
