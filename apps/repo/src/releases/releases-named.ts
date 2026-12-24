// The issues a release's commits name, read from their messages: what its notes list and what a mod
// hears of when it's published (docs/using/repositories.md, "Releases"; docs/using/mods.md). Pure:
// commits in, numbers out. @githost/rest reads the notes' commits and the repository a mod's, so both
// read their messages here. Which numbers are issues at all is the repository's to say (releases-ops.ts).
import { prose } from "../issues/issues-refs.ts";

/** What's read of a commit. */
interface NamingCommit {
  readonly message: string;
  readonly parents: readonly string[];
}

/**
 * `#n`, `name#n` or `owner/name#n`, not inside a word, a path, a URL or an HTML entity. The name is read so
 * `other#12`, somebody's words for another repository's issue, is never taken for `#12` here.
 */
const NAMED =
  /(?<![\w/#&@.-])(?:(?:([A-Za-z0-9][A-Za-z0-9-]{0,38})\/)?([A-Za-z0-9._-]{1,100}))?#([1-9]\d{0,8})(?![\w#])/g;

/** The numbers `message` names in `owner/name`, once each. */
function numbersIn(message: string, owner: string, name: string): Set<number> {
  const out = new Set<number>();
  for (const [, o, n, number] of prose(message).matchAll(NAMED))
    if (
      (o === undefined || o.toLowerCase() === owner.toLowerCase()) &&
      (n === undefined || n.toLowerCase() === name.toLowerCase())
    )
      out.add(Number(number));
  return out;
}

/**
 * Each number `commits` name in `owner/name`, with the commits that name it, in the order given. A merge
 * counts only for what no other commit names: it says again what the commits it brings say.
 */
function namedIn<C extends NamingCommit>(
  commits: readonly C[],
  owner: string,
  name: string,
): Map<number, C[]> {
  const all = new Map<number, C[]>();
  for (const c of commits)
    for (const n of numbersIn(c.message, owner, name)) {
      const by = all.get(n);
      if (by === undefined) all.set(n, [c]);
      else by.push(c);
    }
  for (const [n, by] of all) {
    const own = by.filter((c) => c.parents.length < 2);
    if (own.length > 0) all.set(n, own);
  }
  return all;
}

/** A commit's subject. */
const subjectOf = (c: NamingCommit): string =>
  (c.message.trimStart().split("\n", 1)[0] ?? "").trim();

export type { NamingCommit };
export { namedIn, subjectOf };
