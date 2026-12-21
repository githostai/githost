// Finding a file by part of its name, as people know it from other editors: the letters in order, with gaps, and the
// best first. The machine gives the names once and this looks through them at every key, so nothing waits on it.

export interface Found {
  readonly path: string;
  /** Which characters of the path matched, to mark them. */
  readonly at: readonly number[];
}

const starts = (path: string, i: number): boolean => {
  if (i === 0) return true;
  const before = path.charAt(i - 1);
  const here = path.charAt(i);
  return (
    /[/_\-. ]/.test(before) || (/[A-Z]/.test(here) && /[a-z0-9]/.test(before))
  );
};

/** Whether the letters are there at all, in order: most paths go here, before the slower look at where they fall best. */
function holds(low: string, letters: string): boolean {
  let end = 0;
  for (const c of letters) {
    end = low.indexOf(c, end) + 1;
    if (end === 0) return false;
  }
  return true;
}

/**
 * Where the letters fall best, and how well: together, at the start of a word, and in the file's own name rather than
 * its folders'. `best[k][i]` is the most the letters up to `k` are worth with the last of them at `i`.
 */
function place(
  path: string,
  low: string,
  letters: string,
): { readonly at: readonly number[]; readonly n: number } {
  const name = path.lastIndexOf("/") + 1;
  const worth = Array.from(
    { length: path.length },
    (_, i) =>
      1 +
      (i >= name ? 4 : 0) +
      (starts(path, i) ? 6 : 0) +
      // How the name begins, over the same letters further on in another.
      (i === name ? 8 : 0),
  );
  const from: number[][] = [];
  let before: number[] = [];
  for (let k = 0; k < letters.length; k++) {
    const best: number[] = [];
    const came: number[] = [];
    let most = k === 0 ? 0 : -Infinity;
    let where = -1;
    for (let i = 0; i < low.length; i++) {
      const next = before[i - 1] ?? -Infinity;
      if (next > most) {
        most = next;
        where = i - 1;
      }
      const together = next + 5;
      const hit = low.charAt(i) === letters.charAt(k);
      best.push(hit ? (worth[i] ?? 0) + Math.max(most, together) : -Infinity);
      came.push(together >= most ? i - 1 : where);
    }
    from.push(came);
    before = best;
  }
  const n = Math.max(...before);
  const at: number[] = [];
  for (let k = letters.length - 1, i = before.indexOf(n); k >= 0; k--) {
    at.unshift(i);
    i = from[k]?.[i] ?? 0;
  }
  return { at, n: n - path.length / 50 };
}

/** The files that hold `asked`'s letters in order, the best `most` of them. `recent` come first among equals. */
export function findFiles(
  files: readonly string[],
  asked: string,
  recent: readonly string[] = [],
  most = 50,
): readonly Found[] {
  const words = asked
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== "");
  if (words.length === 0) {
    const there = new Set(files);
    const first = recent.filter((r) => there.has(r));
    const had = new Set(first);
    return [...first, ...files.filter((f) => !had.has(f))]
      .slice(0, most)
      .map((path) => ({ path, at: [] }));
  }
  const letters = words.join("");
  const found: { path: string; at: readonly number[]; n: number }[] = [];
  for (const path of files) {
    const low = path.toLowerCase();
    if (!holds(low, letters)) continue;
    const { at, n } = place(path, low, letters);
    const lately = recent.indexOf(path);
    found.push({
      path,
      at,
      n: n + (lately < 0 ? 0 : 3 - Math.min(lately, 5) / 2),
    });
  }
  return found
    .sort((a, b) => (b.n === a.n ? a.path.localeCompare(b.path) : b.n - a.n))
    .slice(0, most)
    .map(({ path, at }) => ({ path, at }));
}
