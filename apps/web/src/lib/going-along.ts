// Which other changes go online with a merged one (githost#1136): what's put online is the whole default branch, so
// whoever asks for theirs is shown what else is merged there and waiting. Pure.
import type { Commit } from "./api.ts";

type Step = Pick<Commit, "oid" | "parents" | "message">;

/** What the change's merge is known by. */
export interface Mine {
  readonly number: number;
  readonly commit: string;
}

/** One of the other changes: what to call it, and its pull request, or its commit where it came in without one. */
export interface Along {
  readonly title: string;
  readonly commit: string;
  readonly pull: number | null;
}

/** What one step of the branch did, in its own words: its pull request's title, or the commit's own first line. */
function alongOf({ oid, message }: Step): Along {
  const [first = "", ...rest] = message.split("\n");
  const pull = /^Merge pull request #(\d+)[: ]| \(#(\d+)\)$/.exec(first);
  const number = pull?.[1] ?? pull?.[2];
  const as = (title: string): Along => ({
    title,
    commit: oid,
    pull: number === undefined ? null : Number(number),
  });
  const ours = /^Merge pull request #\d+: (.+)$/.exec(first)?.[1];
  if (ours !== undefined) return as(ours);
  // As github.com words it: the title is the next line that has any.
  const theirs = /^Merge pull request #\d+ from /.test(first)
    ? rest.find((line) => line.trim() !== "")
    : undefined;
  return as((theirs ?? first).trim().replace(/ \(#\d+\)$/, ""));
}

/** A merge, or a squash that names it: one step has the whole of it. A rebase puts each of its commits on the branch. */
const wholeOf = (step: Step, mine: Mine): boolean =>
  step.parents.length > 1 ||
  step.message.split("\n")[0]?.endsWith(`(#${String(mine.number)})`) === true;

/**
 * The other changes among `commits`, which the branch at `head` has and what's online hasn't: the newest
 * first, one for each step the branch took. "gone" where `mine` isn't among them, so there's nothing to ask for.
 * Undefined where they can't be told apart: not every commit is there, or it was merged as several.
 */
export function goingAlong(
  commits: readonly Step[],
  total: number,
  head: string,
  mine: Mine,
): readonly Along[] | "gone" | undefined {
  if (total > commits.length) return undefined;
  const byOid = new Map(commits.map((c) => [c.oid, c]));
  const own = byOid.get(mine.commit);
  if (own === undefined) return "gone";
  if (!wholeOf(own, mine)) return undefined;
  const steps: Step[] = [];
  for (
    let step = byOid.get(head);
    step !== undefined;
    step = byOid.get(step.parents[0] ?? "")
  )
    steps.push(step);
  // It came in with another merge, as part of that one: the steps don't say what else did.
  if (!steps.includes(own)) return undefined;
  return steps.filter((s) => s !== own).map(alongOf);
}
