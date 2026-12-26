// Which of an agent's pushes were one job (githost#1114). A person asked for one thing and was told it's done, so what they
// check is all that was done for it. Agents push in steps, and often tidy up after the push that closes the issue: led to
// the last push, a reader would see one deleted file, and the rule that's gone would be in the push before it.
import { closingReferences } from "@githost/lib/closing-words";

export interface Pushed {
  readonly old: string;
  readonly new: string;
  readonly at: number;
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
  /** Its pushes, oldest first, as far back as the last that closed another issue. */
  readonly steps: readonly Step<C>[];
  /** Which of them the commit is in. */
  readonly mine: number;
  /** Which of them says what they're for; undefined when none does, and `steps` is then the commit's own push. */
  readonly names: number | undefined;
  /** What it closes, as `owner/name#3`. */
  readonly closes: readonly string[];
  /** The pushes beside it that nothing says are for the same thing, by the commit each ends at. */
  readonly beside: readonly string[];
}

/** The issues a message closes, as `owner/name#3`. */
export const closes = (message: string, repo: string): string[] =>
  closingReferences(message).map(
    (r) => `${(r.repo ?? repo).toLowerCase()}#${String(r.number)}`,
  );

/**
 * The job that commit `oid` is part of; undefined when `oid` isn't in `commits`. `run`: pushes with nothing between them,
 * oldest first. `commits`: theirs, newest first.
 *
 * A job is the push that closes an issue, those before it, and the tidying after it, up to the next that closes another.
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
      closes: [...new Set(own.flatMap((c) => closes(c.message, repo)))],
    };
  });
  const mine = all.findIndex((s) => s.commits.some((c) => c.oid === oid));
  if (mine < 0) return undefined;
  const next = all.findIndex((s, i) => i >= mine && s.closes.length > 0);
  const names =
    next >= 0
      ? next
      : all.findLastIndex((s, i) => i < mine && s.closes.length > 0);
  if (names < 0)
    return {
      steps: all.slice(mine, mine + 1),
      mine: 0,
      names: undefined,
      closes: [],
      beside: run.filter((_, i) => i !== mine).map((p) => p.new),
    };
  const ours = all[names]?.closes ?? [];
  const another = (s: { readonly closes: readonly string[] }): boolean =>
    s.closes.length > 0 && !s.closes.some((n) => ours.includes(n));
  const from = all.findLastIndex((s, i) => i < names && another(s)) + 1;
  const after = all.findIndex((s, i) => i > names && another(s));
  return {
    steps: all.slice(from, after < 0 ? undefined : after),
    mine: mine - from,
    names: names - from,
    closes: ours,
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
