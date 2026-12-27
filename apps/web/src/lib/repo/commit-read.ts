// What a commit's page reads: the commit with its changes, the pull request it landed as, its checks.
import * as GoalClient from "@githost/auth/goal-client";
import { commitChecks, type CommitChecks } from "../ci/read.ts";
import type { CodeReads } from "../code/reads.ts";
import { isGone } from "../cant-act.ts";
import type { Services } from "../services/request.ts";
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "../api-error.ts";
import * as IssuesClient from "@githost/repo/issues-client";
import {
  type AskedFor,
  askedBodies,
  askedIds,
  askedOnPage,
} from "./asked-for.ts";
import type { User } from "../collab.ts";
import { shortRef, subject } from "../format.ts";
import { opening } from "../opening.ts";
import { bodies, onRepo, people, type People } from "./collab.ts";
import { onAccount } from "../account/sessions.ts";
import { readStatusLinks } from "../status-links.ts";
import { type Closing, closingOf, issueOnly, refKey } from "../status-refs.ts";
import {
  claimed,
  daysStanding,
  goalAt,
  type GoalSaid,
  type GoalThen,
  issuesOf,
  jobOf,
  showsAll,
  since,
} from "./one-job.ts";
import { commitPulls, commitPullsOf, readRepo } from "./read.ts";
import { type WordsAtTop, wordsAtTop } from "../words-in-short.ts";
import { pagesLeft } from "./pages-left.ts";
import { broughtBy, type WentOut } from "../went-out.ts";
import { readWentOut } from "./went-out.ts";
import { FILES, type WordsChanged, wordsChanged } from "./words-changed.ts";

/**
 * What somebody would have judged a commit by, had its agent asked first (githost#1114): it put this on the default branch
 * by itself, and no pull request brought it.
 */
export interface StraightIn {
  /** The agent, as `owner/name`. */
  readonly by: string;
  /** "retired" or "revoked", when it is: it won't read what's written to it. */
  readonly gone: string | undefined;
  /** The rest of the job, where it took more than this commit: how many others, "at least" where there may be more, and its ends. */
  readonly job?:
    | {
        readonly others: number;
        readonly atLeast: boolean;
        readonly old: string;
        readonly new: string;
        /** Its commits, oldest first: the first NAMED of them. */
        readonly commits: readonly {
          readonly oid: string;
          readonly title: string;
        }[];
      }
    | undefined;
  /**
   * Its other pushes in that session, by the commit each ended at, and how many more: other work stands between, or
   * nothing says they were for the same thing, so they aren't compared.
   */
  readonly apart: readonly {
    readonly oid: string;
    readonly title: string | null;
  }[];
  readonly apartMore: number;
  /** Undefined where its reader may not read issues, or they can't be read now. */
  readonly asked: AskedFor | undefined;
  /** No commit says what it's for: `asked` is the goal its agent had when it pushed. */
  readonly byGoal: boolean;
  /** That goal, where it wasn't an issue here. Undefined for whoever may not read the agent's goals. */
  readonly goal: AskedByGoal | undefined;
  /** How many whole days old that goal was at the push, where it was a day or more: likely not what this commit is about. */
  readonly goalDays: number | undefined;
  readonly words: WordsChanged | "unread" | undefined;
  /** What that comes to, for the top of the page. */
  readonly top: WordsAtTop | undefined;
  /** Whether what's compared is all the agent did there then, as far as githost knows. */
  readonly whole: boolean;
  /** The comparison can't show all of it: a push was forced, or it changes more files than are listed. */
  readonly missed: boolean;
  /** The commit its pages are seen at: the last of the job. */
  readonly head: string;
  /** The web pages it left changed or new, those likeliest to have lost something first; `pagesMore` where there may be others. */
  readonly pages: readonly string[];
  readonly pagesMore: boolean;
  /** Its agent says the goal it pushed this under is done, and the viewer may say whether it is (githost#1142). */
  readonly answer: Answer | undefined;
}

/** What the viewer's Done or Not yet is for. */
export interface Answer {
  readonly agentId: number;
  readonly sentence: string;
  /** Who set the goal, by login. */
  readonly setBy: string;
  /** Which setting of it, so that one set since isn't answered in its place. */
  readonly version: number;
  /** The goal's issue, where Done can close it too. */
  readonly closing: Closing | undefined;
}

/** A goal set in words, or as another repository's issue, as somebody who may read it sees it. */
export interface AskedByGoal {
  readonly by: User;
  readonly at: number;
  readonly words: string | undefined;
  /** The first part of its brief, and how many more words there are. */
  readonly brief: ReturnType<typeof opening> | undefined;
  /** Its issue in another repository, which this reader can read. */
  readonly issue:
    | { readonly repo: string; readonly number: number; readonly title: string }
    | undefined;
}

export interface CommitRead {
  readonly commit: Awaited<ReturnType<CodeReads["commit"]>>;
  readonly pulls: Awaited<ReturnType<typeof commitPulls>>;
  /** Null when they couldn't be read: the page shows none. */
  readonly checks: CommitChecks | null;
  readonly straightIn?: StraightIn | undefined;
  /** Where it went out, and where githost hasn't seen it go: only for one that's on the default branch. */
  readonly places: readonly WentOut[];
  /** Names whoever put there what's in those, where the commit isn't. */
  readonly placedBy?: People | undefined;
  /** It's on the default branch, and githost has no record of anything it went out to. False where that couldn't be read. */
  readonly unplaced: boolean;
}

/** The commits of a job that are read. */
const PUSHED = 50;
/** The commits of a job that the page names. */
const NAMED = 5;
/** The pushes named beside it. */
const APART = 5;
/** How much of what their messages say is sent to ask what they're for, and how many issues they name. */
const MESSAGE = 2_000;
const CLOSED = 20;
const NOTHING = /^0+$/;
/** The acts on the agent's goals that are read: one for each it was set, and as many more as it was called done and answered. */
const GOAL_ACTS = 50;
/** How much of a goal's brief the page shows: agents' are often long, and the words it was set with stand over it. */
const BRIEF = 800;

/** The goals an agent had: which one at a time, and which setting of it waits for an answer (one-job.ts claimed). */
interface Goals {
  readonly at: (at: number) => GoalThen | undefined;
  readonly claimed: (
    then: GoalThen | undefined,
    pushed: number,
  ) => number | undefined;
}

const NO_GOALS: Goals = { at: () => undefined, claimed: () => undefined };

/**
 * The goals agent `id` had (1 call). None where the reader may not read its sessions, or they can't be read now: the
 * page then goes by what the commits say.
 */
async function goalsThen(
  s: Services,
  id: number | null,
  repo: string,
): Promise<Goals> {
  if (id === null || s.viewerId === null) return NO_GOALS;
  try {
    const { acts } = await onAccount(s, "auth goal history", (a) =>
      GoalClient.goalHistory(
        a,
        { accountId: id },
        { before: null, limit: GOAL_ACTS },
      ),
    );
    return {
      at: (at) => goalAt(acts, at, repo),
      claimed: (then, pushed) => claimed(acts, then, pushed),
    };
  } catch (e) {
    if (e instanceof HttpError) return NO_GOALS;
    throw e;
  }
}

/**
 * Whether the viewer may answer agent `id`'s goal, still set as `version` (1 call), and what Done can close with it (1
 * more, where the goal is only an issue): undefined where they may not, or it can't be read now.
 */
async function mayAnswer(
  s: Services,
  id: number,
  login: string,
  version: number,
): Promise<Pick<Answer, "sentence" | "closing"> | undefined> {
  try {
    const { goal, mayCall } = await onAccount(s, "auth goal", (a) =>
      GoalClient.getGoal(a, { accountId: id }),
    );
    if (!mayCall || goal?.state !== "says_done" || goal.version !== version)
      return undefined;
    const sentence = goal.sentence ?? "";
    const issue =
      goal.issue === null
        ? undefined
        : { repo: goal.issue.repository, number: goal.issue.number };
    const only = issueOnly({ sentence, issue });
    const links =
      only === undefined
        ? new Map<string, never>()
        : await readStatusLinks(s, [{ text: "", issue: only }], {
            closing: [only],
          });
    return { sentence, closing: closingOf({ sentence, issue }, links, login) };
  } catch (e) {
    if (e instanceof HttpError) return undefined;
    throw e;
  }
}

/** `said` for the viewer: another repository's issue only where they can read it (1 call, and none for a goal without one). */
async function byItsGoal(
  s: Services,
  said: GoalSaid,
  who: People,
): Promise<AskedByGoal | undefined> {
  const { elsewhere, words, body } = said;
  const now =
    elsewhere === undefined
      ? undefined
      : (await readStatusLinks(s, [{ text: "", issue: elsewhere }])).get(
          refKey(elsewhere),
        );
  const issue =
    elsewhere === undefined || now === undefined || now === null
      ? undefined
      : { repo: now.repo, number: elsewhere.number, title: now.title };
  if (words === undefined && issue === undefined) return undefined;
  return {
    by: who(said.by),
    at: said.at,
    words,
    brief: body === undefined ? undefined : opening(body, BRIEF),
    issue,
  };
}

/** At most 12 calls, and none for a commit that a person pushed, or a pull request brought. */
async function straightIn(
  s: Services,
  at: { readonly name: string; readonly repoId: number },
  commit: CommitRead["commit"],
): Promise<StraightIn | undefined> {
  const { push } = commit;
  const [parent, ...others] = commit.parents;
  if (
    push === undefined ||
    push.by.kind !== "agent" ||
    parent === undefined ||
    others.length > 0
  )
    return undefined;
  const code = await s.code();
  const [first] = push.run;
  const last = push.run.at(-1);
  const alone =
    first === undefined ||
    last === undefined ||
    NOTHING.test(first.old) ||
    (last.new === commit.oid && first.old === parent);
  // Their commits: whether this is one of them, which others came with it, and what they say they're for.
  const [together, goals] = await Promise.all([
    alone
      ? []
      : code
          .commits(at.name, { ref: last.new, not: first.old, limit: PUSHED })
          .catch((e: unknown) => {
            // Taken back since, and let go of: what's known is this commit.
            if (e instanceof HttpError || e instanceof ApiError) return [];
            throw e;
          }),
    goalsThen(s, push.by.id, at.name),
  ]);
  const goalThen = goals.at;
  const job = jobOf(push.run, together, commit.oid, at.name, goalThen);
  // Brought by some other push than the clock says, whose maker isn't known.
  if (job === undefined && push.new !== commit.oid) return undefined;
  const told =
    job === undefined
      ? [commit]
      : since(job, undefined).flatMap((step) => step.commits);
  const says = job?.issues ?? issuesOf(commit.message, at.name);
  const mine =
    job?.steps[job.mine]?.push ?? push.run.find((p) => p.new === push.new);
  const goal = mine === undefined ? undefined : goalThen(mine.at);
  const pushed = job?.steps.at(-1)?.push.at ?? mine?.at;
  const waits = pushed === undefined ? undefined : goals.claimed(goal, pushed);
  // Alone, it has no job to say it.
  const goalIssue =
    job === undefined && says.length === 0 ? goal?.issue : undefined;
  const byGoal = job?.byGoal ?? (says.length === 0 && goal !== undefined);
  const named = (goalIssue === undefined ? says : [goalIssue])
    .slice(0, CLOSED)
    .map((n) => `Fixes ${n}`)
    .join("\n");
  const said = told.map((c) => c.message).join("\n\n");
  // First, since when they were asked for says where the job starts.
  const read = await readAsked(
    s,
    at,
    `${said.slice(0, MESSAGE - named.length - 1)}\n${named}`,
    push.by.id,
    byGoal || waits !== undefined ? goal?.said.by : undefined,
  ).catch((e: unknown) => {
    if (e instanceof HttpError) return undefined;
    throw e;
  });
  const asked = read?.asked;
  const opened = (asked?.requests ?? []).map((r) => r.at);
  const asking =
    opened.length > 0
      ? Math.min(...opened)
      : byGoal
        ? goal?.said.at
        : undefined;
  const steps = job === undefined ? [] : since(job, asking);
  const [from] = steps;
  const to = steps.at(-1);
  const count = steps.reduce((n, step) => n + step.commits.length, 0);
  const whole =
    from !== undefined && to !== undefined && count > 1
      ? { old: from.push.old, new: to.push.new }
      : undefined;
  // Read once, for the words and for the pages to offer.
  const between =
    whole === undefined
      ? undefined
      : code.changedFiles(at.name, {
          base: whole.old,
          head: whole.new,
          pull: undefined,
        });
  const reads =
    between === undefined
      ? code
      : { changedFiles: () => between, texts: code.texts };
  const [compared, words, itsGoal, may] = await Promise.all([
    between === undefined
      ? {
          files: commit.files,
          listed: commit.totalFiles < FILES,
          from: parent,
        }
      : between.then(
          (read) => ({
            files: read.files,
            listed: read.files.length < FILES,
            from: read.mergeBase,
          }),
          // The words say that they couldn't be read.
          () => ({ files: [], listed: false, from: null }),
        ),
    wordsChanged(reads, at.name, {
      number: undefined,
      base: whole?.old ?? parent,
      head: whole?.new ?? commit.oid,
      paths: whole === undefined ? commit.files.map((f) => f.path) : undefined,
    }),
    byGoal && goal !== undefined && read !== undefined && opened.length === 0
      ? byItsGoal(s, goal.said, read.who)
      : undefined,
    waits === undefined || push.by.id === null
      ? undefined
      : mayAnswer(s, push.by.id, push.by.login, waits),
  ]);
  const { files } = compared;
  // Before the issue was opened, or under another goal, it was at something else.
  const apart = [...push.apart, ...(job?.beside ?? [])]
    .filter(
      (p) =>
        (asking === undefined || p.at >= asking) &&
        goalThen(p.at)?.key === goal?.key,
    )
    .map((p) => ({ oid: p.new, title: p.title }));
  const pagesMore =
    whole === undefined
      ? commit.files.length !== commit.totalFiles
      : files.length >= FILES;
  const atLeast =
    whole !== undefined &&
    together.length === PUSHED &&
    whole.old === first?.old;
  // Where no page of words changed it's asked too: one may be past the files listed, or in what a forced push threw away.
  // And its other pushes are known to be there, where their commits couldn't be read.
  const missed =
    (job === undefined && push.run.length > 1) ||
    !showsAll(compared, from?.push ?? mine);
  const complete = apart.length === 0 && !pagesMore && !atLeast && !missed;
  return {
    by: push.by.login,
    gone: read?.gone,
    asked,
    byGoal: byGoal && opened.length > 0,
    goal: itsGoal,
    goalDays:
      byGoal && goal !== undefined && mine !== undefined
        ? daysStanding(goal.said.at, mine.at)
        : undefined,
    words,
    top: wordsAtTop(words, { files, whole: complete }),
    whole: complete,
    missed,
    head: whole?.new ?? commit.oid,
    pages: pagesLeft(files, words),
    pagesMore,
    answer:
      may === undefined ||
      waits === undefined ||
      goal === undefined ||
      push.by.id === null ||
      read === undefined
        ? undefined
        : {
            agentId: push.by.id,
            ...may,
            setBy: read.who(goal.said.by).login,
            version: waits,
          },
    apart: apart.slice(-APART),
    apartMore: Math.max(0, apart.length - APART),
    job:
      whole === undefined
        ? undefined
        : {
            others: count - 1,
            atLeast,
            ...whole,
            commits: steps
              .flatMap((step) => step.commits.toReversed())
              .slice(0, NAMED)
              .map((c) => ({ oid: c.oid, title: subject(c.message) })),
          },
  };
}

/** What the issues that `text` closes asked for, and whether agent `by` is gone: that (1), then the people it names (1) and its words as HTML (3). */
async function readAsked(
  s: Services,
  at: { readonly name: string; readonly repoId: number },
  text: string,
  by: number | null,
  goalBy: number | undefined,
): Promise<{
  readonly asked: AskedFor;
  readonly gone: string | undefined;
  readonly who: People;
}> {
  const asked = await onRepo(s, "repo asked for", (a) =>
    IssuesClient.askedFor(a, at.repoId, {
      text,
      as: at.name,
    }),
  );
  const [who, html] = await Promise.all([
    people(s, [
      ...askedIds(asked),
      ...(by === null ? [] : [by]),
      ...(goalBy === undefined ? [] : [goalBy]),
    ]),
    asked.requests.length === 0
      ? []
      : bodies(s, { repoId: at.repoId, full: at.name }, askedBodies(asked)),
  ]);
  const waits = by === null ? undefined : who(by).waits;
  return {
    asked: askedOnPage(asked, who, html),
    gone: isGone(waits?.why) ? waits?.why : undefined,
    who,
  };
}

/** Where a commit went out, once it's on the default branch, and whether that's nowhere known: at most 5 calls (went-out.ts), 1 more to name who put something else there, and none for another. */
async function placesOf(
  s: Services,
  at: { readonly name: string; readonly repoId: number },
  commit: CommitRead["commit"],
  branch: string | undefined,
): Promise<Pick<CommitRead, "places" | "placedBy" | "unplaced">> {
  const { pushedBy } = commit;
  if (
    branch === undefined ||
    pushedBy === null ||
    pushedBy.ref === null ||
    shortRef(pushedBy.ref) !== shortRef(branch)
  )
    return { places: [], unplaced: false };
  const { places, siteHere } = await readWentOut(
    s,
    { repoId: at.repoId, full: at.name },
    { oid: commit.oid, head: commit.oid, at: pushedBy.at, onDefault: true },
  );
  const by = broughtBy(places);
  return {
    places,
    placedBy: by.length === 0 ? undefined : await people(s, by),
    unplaced: places.length === 0 && siteHere !== undefined,
  };
}

/**
 * What's said of the words that a job changed: the line, or why there's none. "part": nothing is known to be gone, and not
 * all of it was compared. "wordless": it changed no page of words that was there before. "apart": an agent didn't put it
 * on the default branch by itself, so its page compares nothing.
 */
export type WorkSaid = WordsAtTop | "part" | "unread" | "wordless" | "apart";

/**
 * What the job that a commit was part of did to the words of its pages, as the top of its page says it (githost#1142), for
 * beside Done… on its agent's own page. At most 16 calls: the repository (2), the commit, its pull requests, and straightIn's.
 */
export async function wordsIn(
  s: Services,
  name: string,
  oid: string,
): Promise<WorkSaid> {
  const found = await readRepo(s, name);
  if (found.moved) return "apart";
  const at = { name: found.detail.name, repoId: found.repoId };
  const code = await s.code();
  const [commit, pulls] = await Promise.all([
    code.commit(at.name, oid),
    commitPullsOf(s, at.repoId, oid),
  ]);
  const straight =
    pulls.length > 0 ? undefined : await straightIn(s, at, commit);
  if (straight === undefined) return "apart";
  if (straight.words === undefined) return straight.whole ? "wordless" : "part";
  if (straight.words === "unread") return "unread";
  return straight.top ?? "part";
}

/**
 * The commit's page reads, side by side: at most eight calls; and for one that's on the default branch, placesOf's, and
 * straightIn's where an agent put it there.
 */
export async function readCommit(
  s: Services,
  at: {
    readonly name: string;
    readonly repoId: number;
    readonly oid: string;
    readonly from: number | undefined;
    /** Whitespace changes hidden. */
    readonly hidden: boolean;
    /** Load more's place among its checks. */
    readonly checksAfter: string | undefined;
    /** The default branch. */
    readonly branch: string | undefined;
  },
): Promise<CommitRead> {
  const code = await s.code();
  const [commit, pulls, checks] = await Promise.all([
    // Colors that aren't ready come after the page (lib/late-colors.ts).
    code.commit(at.name, at.oid, {
      hl: 1,
      hlWait: 0,
      pull: at.from,
      w: at.hidden,
    }),
    commitPulls(s, at.name, at.oid),
    commitChecks(s, at.repoId, at.oid, at.checksAfter).catch(() => null),
  ]);
  const [straight, out] = await Promise.all([
    at.from === undefined && pulls.length === 0
      ? straightIn(s, at, commit)
      : undefined,
    at.from === undefined
      ? placesOf(s, at, commit, at.branch)
      : { places: [], unplaced: false },
  ]);
  return { commit, pulls, checks, straightIn: straight, ...out };
}
