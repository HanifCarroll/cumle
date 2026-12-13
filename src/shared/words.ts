// Splits a sentence the way the breakdown pipeline does (pipeline/words.ts on branch breakdown-pipeline): a word is a
// whitespace-separated piece with the punctuation around it removed. Pieces with no letter or digit are not words.
// Inner punctuation stays (Leyla'nın, e-posta). Breakdown entry i belongs to word i.
export type Piece = { pre: string; word: string; post: string };

export function pieces(text: string): Piece[] {
  return text.split(/\s+/).filter(Boolean).map(p => {
    const m = p.match(/^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/u)!;
    return { pre: m[1], word: m[2], post: m[3] };
  });
}

export const words = (text: string) => pieces(text).map(p => p.word).filter(Boolean);
