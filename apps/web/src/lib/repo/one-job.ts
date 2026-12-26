// Which of an agent's pushes were one job (githost#1114). A person asked for one thing and was told it's done, so what they
// check is all that was done for it. Agents push in steps, and often tidy up after the push that closes the issue: led to
// the last push, a reader would see one deleted file, and the rule that's gone would be in the push before it.
import { closingReferences } from "@githost/lib/closing-words";

export interface Pushed {
  readonly old: string;
  readonly new: string;
  readonly at: number;
  /** Its newest commit's first line, where that's known. */
  readonly title: string | null;
}
interface Told {
  readonly oid: string;
  readonly message: string;
}
/** A push, and its commits, newest first. */
export interface Step<C> {
  readonly push: Pushed;
  readonly commits: readonly C[];
}
export interface Job<C> {
  /** Its pushes, oldest first, as far back as the last for another issue. */
  readonly steps: readonly Step<C>[];
  /** Which of them the commit is in. */
  readonly mine: number;
  /** Which of them says what they're for; undefined when none does, and `steps` is then the commit's own push. */
  readonly names: number | undefined;
  /** The issues it's for, as `owner/name#3`. */
  readonly issues: readonly string[];
  /** The pushes beside it that nothing says are for the same thing, oldest first. */
  readonly beside: readonly Pushed[];
}

/** "Refs #3", "Part of owner/name#3" or a subject's "(#3)": what a commit is for, without closing it. */
const NAMED =
  /(?:\b(?:refs?|references|re|for|part of|addresses)\b:?\s+|\()((?:[\w-]+\/[\w.-]+)?)#(\d{1,9})\b/gi;

/** The issues a message says it's for, as `owner/name#3`: those it closes, or else those it refers to. */
export function issuesOf(message: string, repo: string): string[] {
  const closed = closingReferences(message);
  const found =
    closed.length > 0
      ? closed.map((r) => ({ in: r.repo ?? repo, number: r.number }))
      : [...message.matchAll(NAMED)].map(([, where = "", number]) => ({
          in: where === "" ? repo : where,
          number: Number(number),
        }));
  return [
    ...new Set(found.map((r) => `${r.in.toLowerCase()}#${String(r.number)}`)),
  ];
}

/**
 * The job that commit `oid` is part of; undefined when `oid` isn't in `commits`. `run`: pushes with nothing between them,
 * oldest first. `commits`: theirs, newest first.
 *
 * A job is the push that names an issue, those before it, and the tidying after it, up to the next that names another.
 */
export function jobOf<C extends Told>(
  run: readonly Pushed[],
  commits: readonly C[],
  oid: string,
  repo: string,
): Job<C> | undefined {
  // The log goes back from the newest, and a push's commits start at its own tip.
  const held: C[][] = run.map(() => []);
  let at = run.length - 1;
  for (const c of commits) {
    const starts = run.findIndex((p) => p.new === c.oid);
    if (starts >= 0) at = starts;
    held[at]?.push(c);
  }
  const all = run.map((push, i) => {
    const own = held[i] ?? [];
    return {
      push,
      commits: own,
      issues: [...new Set(own.flatMap((c) => issuesOf(c.message, repo)))],
    };
  });
  const mine = all.findIndex((s) => s.commits.some((c) => c.oid === oid));
  if (mine < 0) return undefined;
  const next = all.findIndex((s, i) => i >= mine && s.issues.length > 0);
  const names =
    next >= 0
      ? next
      : all.findLastIndex((s, i) => i < mine && s.issues.length > 0);
  if (names < 0)
    return {
      steps: all.slice(mine, mine + 1),
      mine: 0,
      names: undefined,
      issues: [],
      beside: run.filter((_, i) => i !== mine),
    };
  const ours = all[names]?.issues ?? [];
  const another = (s: { readonly issues: readonly string[] }): boolean =>
    s.issues.length > 0 && !s.issues.some((n) => ours.includes(n));
  const from = all.findLastIndex((s, i) => i < names && another(s)) + 1;
  const after = all.findIndex((s, i) => i > names && another(s));
  return {
    steps: all.slice(from, after < 0 ? undefined : after),
    mine: mine - from,
    names: names - from,
    issues: ours,
    beside: [],
  };
}

/**
 * The job's pushes since it was asked for: one before that was for something else, and may have made the very page whose
 * rule is gone, which would then look new. `asked`: when; undefined where that isn't known, and it starts at the commit's
 * own push, or the one that says what it's for.
 */
export function since<C>(
  { steps, mine, names }: Job<C>,
  asked: number | undefined,
): readonly Step<C>[] {
  const sure = Math.min(mine, names ?? mine);
  const first =
    asked === undefined ? sure : steps.findIndex((s) => s.push.at >= asked);
  return steps.slice(first < 0 ? sure : Math.min(first, sure));
}
