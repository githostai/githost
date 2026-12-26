// The first part of a long text, cut between two paragraphs, and how many words are past it: what a page shows of words
// it can't show whole, saying so, since a reader who isn't told takes the part for all of it.

/** Most requests are under 3,000 characters: of 285 issues here, 97% were (githost#1095). */
const MOST = 4000;

const FENCE = /^ {0,3}(?:```|~~~)/gm;

const wordsIn = (text: string): number => text.match(/\S+/g)?.length ?? 0;

export function opening(
  body: string,
  most = MOST,
): { readonly text: string; readonly left: number } {
  if (body.length <= most) return { text: body, left: 0 };
  const start = body.slice(0, most);
  // Between paragraphs, else lines, else words; near enough to `most` that little is given up.
  const cuts = [/\r?\n[ \t]*\r?\n/g, /\r?\n/g, /\s/g].map(
    (at) => [...start.matchAll(at)].at(-1)?.index ?? 0,
  );
  const cut = cuts.find((at) => at >= most / 2) ?? most;
  const kept = start.slice(0, cut);
  const left = wordsIn(body.slice(cut));
  // A block of code that was open is closed, so what follows on the page isn't read as code.
  const fences = [...kept.matchAll(FENCE)];
  const last = fences.at(-1);
  return {
    text:
      last !== undefined && fences.length % 2 === 1
        ? `${kept}\n${last[0]}`
        : kept,
    left,
  };
}
