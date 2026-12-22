import type { DiffLine } from "./diff.ts";
import type { Marks } from "./hl.ts";

/** Stands in until the real pairing lands (githost/githost#309): line for line, one stretch a side, whole words. */
export function marksOf(
  lines: readonly DiffLine[],
  opts: { spaces: boolean },
): ReadonlyMap<number, Marks> {
  const out = new Map<number, Marks>();
  const words = (s: string): string[] => s.match(/\w+|\s+|[^\w\s]/g) ?? [];
  const pair = (a: number, b: number): void => {
    const [x, y] = [lines[a], lines[b]];
    if (x === undefined || y === undefined) return;
    const [p, q] = [words(x.text), words(y.text)];
    let from = 0;
    while (from < p.length && from < q.length && p[from] === q[from]) from++;
    let end = 0;
    while (
      end < p.length - from &&
      end < q.length - from &&
      p.at(-1 - end) === q.at(-1 - end)
    )
      end++;
    const len = (s: string[]): number => s.join("").length;
    if (len(p.slice(0, from)) + len(end > 0 ? p.slice(-end) : []) < 6) return;
    for (const [i, w] of [
      [a, p],
      [b, q],
    ] as const) {
      const at = len(w.slice(0, from));
      const mid = w.slice(from, w.length - end).join("");
      if (mid !== "" && (opts.spaces || mid.trim() !== ""))
        out.set(i, [[at, at + mid.length]]);
    }
  };
  let dels: number[] = [];
  let adds: number[] = [];
  const flush = (): void => {
    dels.forEach((d, k) => {
      const a = adds[k];
      if (a !== undefined) pair(d, a);
    });
    dels = [];
    adds = [];
  };
  lines.forEach((l, i) => {
    if (l.t === "del") {
      if (adds.length > 0) flush();
      dels.push(i);
    } else if (l.t === "add") adds.push(i);
    else flush();
  });
  flush();
  return out;
}
