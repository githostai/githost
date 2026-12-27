// Which of an agent's pushes were one job (githost#1114). A person asked for one thing and was told it's done, so what they
// check is all that was done for it. Agents push in steps, and often tidy up after the push that closes the issue: led to
// the last push, a reader would see one deleted file, and the rule that's gone would be in the push before it.
import type * as Goal from "@githost/auth/goal";
import { closingReferences } from "@githost/lib/closing-words";
import { onlyRef } from "../status-refs.ts";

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
  /** Which of them says what they're for; undefined when none does. */
  readonly names: number | undefined;
  /** No commit says what it's for: it's what was pushed under the goal the agent had. With neither, `steps` is the commit's own push. */
  readonly byGoal: boolean;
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

/** A goal as whoever set it gave it, for a reader who may read the agent's goals. */
export interface GoalSaid {
  readonly by: number;
  readonly at: number;
  /** Undefined where it was only an issue's name. */
  readonly words: string | undefined;
  /** The brief under it; undefined where there's none, or this reader isn't given it. */
  readonly body: string | undefined;
  /** Its issue in another repository: never shown before that issue is read as the viewer. */
  readonly elsewhere:
    | { readonly repo: string; readonly number: number }
    | undefined;
}

/** The goal an agent had at some time. */
export interface GoalThen {
  /**
   * The same for two times when it was at the same thing: its issue, or else which goal it was. Only for telling one from
   * another: it can hold the name of a repository that the viewer may not see, so it never reaches a page or a log.
   */
  readonly key: string;
  readonly said: GoalSaid;
  /**
   * As `owner/name#3`; undefined where it was set in words, or its issue is in another repository: whoever may read the
   * agent's goals may not be able to read that one, and mustn't be told its name.
   */
  readonly issue: string | undefined;
}

/**
 * Which setting of `then` its agent says is done and nobody has answered, by what was done last with its goals (`acts`,
 * newest first): undefined where it isn't that, or it has had another goal since, so nobody answers the wrong one. Nor
 * where that goal was called not yet after `pushed`, the job's last push: what waits now is something pushed since, and
 * Done here would end the goal with nobody having seen it.
 */
export function claimed(
  acts: readonly Goal.ActShown[],
  then: GoalThen | undefined,
  pushed: number,
): number | undefined {
  const [last] = acts;
  if (then === undefined || last?.kind !== "claim") return undefined;
  const set = acts.find((a) => a.kind === "set" && a.at === then.said.at);
  if (set?.version !== last.version) return undefined;
  const turnedDown = acts.some(
    (a) =>
      a.kind === "call" &&
      a.verdict === "not_yet" &&
      a.version === last.version &&
      a.at >= pushed,
  );
  return turnedDown ? undefined : last.version;
}

/**
 * The goal an agent had at `at`, from the acts on its goals, newest first. Undefined where it had none, it had been called
 * done, or these acts don't go back that far. `repo`: the one whose page it's for.
 */
export function goalAt(
  acts: readonly Goal.ActShown[],
  at: number,
  repo: string,
): GoalThen | undefined {
  for (const act of acts) {
    if (act.at > at) continue;
    if (act.kind === "call" && act.verdict === "done") return undefined;
    // Called not yet, whatever was said before, it's still the goal it was set as.
    if (act.kind === "call") {
      const set = acts.find(
        (a) => a.kind === "set" && a.version === act.version,
      );
      return set?.kind === "set" ? goalOf(set, repo) : undefined;
    }
    if (act.kind === "set") return goalOf(act, repo);
  }
  return undefined;
}

const DAY_MS = 86_400_000;

/**
 * How many whole days a goal had stood at a push, where it was one or more. Of the last 300 commits on githost's own
 * main, 46 named no request. Some 18 of them were pushed under a goal about something else, each over a day old (#1130).
 */
export function daysStanding(set: number, pushed: number): number | undefined {
  const days = Math.floor((pushed - set) / DAY_MS);
  return days >= 1 ? days : undefined;
}

function goalOf(
  { seq, by, at, goal }: Extract<Goal.ActShown, { readonly kind: "set" }>,
  repo: string,
): GoalThen | undefined {
  if (goal === null) return undefined;
  const sentence = goal.sentence?.trim() ?? "";
  // Set as `owner/name#3` and nothing else, by a person or through the API, it has no issue beside its words.
  const only = onlyRef(sentence);
  const issue =
    goal.issue ??
    (only === null ? null : { repository: only.repo, number: only.number });
  const key =
    issue === null
      ? `goal ${String(seq)}`
      : `${issue.repository.toLowerCase()}#${String(issue.number)}`;
  const here = issue?.repository.toLowerCase() === repo.toLowerCase();
  const body = goal.body?.trim() ?? "";
  return {
    key,
    issue: here ? key : undefined,
    said: {
      by,
      at,
      words: sentence === "" || only !== null ? undefined : sentence,
      body: body === "" ? undefined : body,
      elsewhere:
        issue === null || here
          ? undefined
          : { repo: issue.repository, number: issue.number },
    },
  };
}

/**
 * The job that commit `oid` is part of; undefined when `oid` isn't in `commits`. `run`: pushes with nothing between them,
 * oldest first. `commits`: theirs, newest first.
 *
 * A job is the push that names an issue, those before it, and the tidying after it, up to the next that names another, or
 * that names none and was made under another goal. Where none names one, the goal at the time says what it's for.
 */
export function jobOf<C extends Told>(
  run: readonly Pushed[],
  commits: readonly C[],
  oid: string,
  repo: string,
  goalThen: (at: number) => GoalThen | undefined = () => undefined,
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
      goal: goalThen(push.at),
      issues: [...new Set(own.flatMap((c) => issuesOf(c.message, repo)))],
    };
  });
  const mine = all.findIndex((s) => s.commits.some((c) => c.oid === oid));
  if (mine < 0) return undefined;
  const goal = all[mine]?.goal;
  const elsewhere = (s: { readonly goal: GoalThen | undefined }): boolean =>
    s.goal?.key !== goal?.key;
  // Under another goal, what a push names says nothing of this one.
  const start = all.findLastIndex((s, i) => i < mine && elsewhere(s)) + 1;
  const stop = all.findIndex((s, i) => i > mine && elsewhere(s));
  const end = stop < 0 ? all.length : stop;
  const next = all.findIndex(
    (s, i) => i >= mine && i < end && s.issues.length > 0,
  );
  const named =
    next >= 0
      ? next
      : all.findLastIndex(
          (s, i) => i >= start && i < mine && s.issues.length > 0,
        );
  const byGoal = named < 0 && goal !== undefined;
  const names = byGoal ? mine : named;
  if (names < 0)
    return {
      steps: all.slice(mine, mine + 1),
      mine: 0,
      names: undefined,
      byGoal,
      issues: [],
      beside: run.filter((_, i) => i !== mine && i >= start && i < end),
    };
  const ours = !byGoal
    ? (all[names]?.issues ?? [])
    : goal.issue === undefined
      ? []
      : [goal.issue];
  const another = (s: (typeof all)[number]): boolean =>
    s.issues.length > 0
      ? !s.issues.some((n) => ours.includes(n))
      : elsewhere(s);
  const from = all.findLastIndex((s, i) => i < names && another(s)) + 1;
  const after = all.findIndex((s, i) => i > names && another(s));
  return {
    steps: all.slice(from, after < 0 ? undefined : after),
    mine: mine - from,
    names: byGoal ? undefined : names - from,
    byGoal,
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

/**
 * Whether a comparison shows everything that the pushes from `first` on did: it listed every file they changed, and it
 * started where the branch stood before them. After a forced push it starts where the two part, and what the push threw
 * away is on neither side of it (githost#1142). `first`: undefined where that push isn't known.
 */
export const showsAll = (
  compared: { readonly listed: boolean; readonly from: string | null },
  first: Pick<Pushed, "old"> | undefined,
): boolean => compared.listed && compared.from === first?.old;
