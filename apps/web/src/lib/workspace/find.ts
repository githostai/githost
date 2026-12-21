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

/** Where the letters fall from `from` on, taking each one's first place, then drawn together from the end. */
function place(
  low: string,
  letters: string,
  from: number,
): number[] | undefined {
  let end = from;
  for (const c of letters) {
    const i = low.indexOf(c, end);
    if (i < 0) return undefined;
    end = i + 1;
  }
  const at: number[] = [];
  let i = end - 1;
  for (let k = letters.length - 1; k >= 0; k--) {
    i = low.lastIndexOf(letters.charAt(k), i);
    at.unshift(i);
    i -= 1;
  }
  return at;
}

/** Each word after the one before it: a space is where a folder's name ends and the next part begins. */
function placeAll(
  low: string,
  words: readonly string[],
  from: number,
): number[] | undefined {
  const all: number[] = [];
  for (const w of words) {
    const at = place(low, w, (all.at(-1) ?? from - 1) + 1);
    if (at === undefined) return undefined;
    all.push(...at);
  }
  return all;
}

function score(path: string, at: readonly number[]): number {
  const name = path.lastIndexOf("/") + 1;
  let n = 0;
  at.forEach((i, k) => {
    n += 1;
    if (i >= name) n += 4;
    if (starts(path, i)) n += 6;
    if (k > 0 && at[k - 1] === i - 1) n += 5;
  });
  // The whole name, or how it begins, over the same letters in a longer one.
  if (at[0] === name) n += 8;
  return n - path.length / 50;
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
  const found: { path: string; at: readonly number[]; n: number }[] = [];
  for (const path of files) {
    const low = path.toLowerCase();
    const name = path.lastIndexOf("/") + 1;
    // In its name alone where it fits there, which is what people type; else anywhere in the path.
    const at = placeAll(low, words, name) ?? placeAll(low, words, 0);
    if (at === undefined) continue;
    const lately = recent.indexOf(path);
    found.push({
      path,
      at,
      n: score(path, at) + (lately < 0 ? 0 : 3 - Math.min(lately, 5) / 2),
    });
  }
  return found
    .sort((a, b) => (b.n === a.n ? a.path.localeCompare(b.path) : b.n - a.n))
    .slice(0, most)
    .map(({ path, at }) => ({ path, at }));
}
