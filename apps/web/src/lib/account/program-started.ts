// A program a minute old (/new/program/<id>, githost/program#191): what its person asked for, what the lead
// understood, in the lead's own comment on their issue, and what it's doing. Nothing here is guessed for it: until the
// lead has written, the page says only that it's starting or reading.
//
// Bounds, in subrequests, the shell's 2 apart: startedPage 10 (the proposal; the issue, the session, the budget, the goal, the lead's status and who can read the repository
// together; the comments' HTML 3; 12 while the lead waits for something to run on: what there is, 2; 11 where the lead rests without having written: what it said last; 1 more once it says it's done, in the page: what it still asks to do), or 4 while the start waits for its pull request, or stopped since that was closed (the proposal; that pull request and what stands before
// its merge; the press that has it look at once, when that was merged or closed); tellLead 2 (whom it names, the comment); goOn 1; giveUp 1.

import { failureLine } from "@githost/lib/failure-line";
import type * as Session from "@githost/auth/session";
import * as ProposalClient from "@githost/auth/proposal-client";
import * as PageClient from "@githost/auth/page-client";
import type * as Goal from "@githost/auth/goal";
import * as GoalClient from "@githost/auth/goal-client";
import type * as Proposal from "@githost/auth/proposal";
import { HttpError } from "@githost/lib/http-error";
import * as IssuesClient from "@githost/repo/issues-client";
import type * as Issues from "@githost/repo/issues";
import * as MergeClient from "@githost/repo/merge-client";
import * as PullsClient from "@githost/repo/pulls-client";
import * as Tenant from "@githost/repo/tenant";
import { ApiError } from "../api-error";
import { bodyBy } from "@githost/rest/bodies";
import type { IssueUpdate, IssueWrites } from "../collab-forms";
import { bodies, onRepo } from "../repo/collab";
import { issuePath } from "../format";
import { repoIssueWrites } from "../repo/collab-writes";
import type { Services } from "../services/request";
import {
  doingNow,
  restsUnsaid,
  standsOf,
  toldSince,
  waitsOn,
  wrapsUp,
  type Doing,
  type LeadIs,
  type Stands,
} from "../program-stands";
import {
  answerWords,
  doneCloses,
  nextGoal,
  leadNameWrong,
  repoNameWrong,
  shownOf,
} from "../start-program";
import { endedWords, shownState } from "../sessions";
import {
  questionOf,
  questionWords,
  restingSince,
  workingSince,
} from "./agent-state";
import { type TasksShown, tasksOf } from "./agent-header";
import { onTenant } from "./on-tenant";
import { commitNamed } from "./shows-done";
import { outdone } from "./last-words";
import { partOrNull } from "./page-parts";
import { readSaid } from "./read-answers";
import { budgetFrom, onAccount, sessionFrom } from "./sessions";
import {
  pressStart,
  programPlaces,
  readIsPublic,
  readProposal,
} from "./start-program";
import { waysFor, type Way } from "../ways";

/** What the lead said last in its session, and when. */
export type LeadSaid = Session.LastWords & { readonly at: number };

/** Whether an account wrote a comment. */
const isBy = (c: Issues.CommentVal, id: number): boolean =>
  c.author.outside === undefined && c.author.accountId === id;

/** What's been said on the issue, by the person or the lead, oldest first. */
export interface Remark {
  readonly id: number;
  readonly by: "lead" | "you";
  readonly at: number;
  /** When its words last changed, null if they never did: a lead keeps its progress in its newest comment by editing it. */
  readonly editedAt: number | null;
  readonly text: string;
  readonly html: string | undefined;
  /** Whether it mentions the lead, and when the lead's session took it in; null until it has. */
  readonly toLead: boolean;
  readonly heardAt: number | null;
}

/** The pull request with the start's files, as its person reads it: what somebody has to do for the start to go on. */
export interface FilesPull {
  readonly number: number;
  /** Merged or closed already: the start goes on, or stops, in a moment. */
  readonly state: "open" | "merged" | "closed";
  /** What stands between it and a merge by them, in the merge box's own words. */
  readonly needs: readonly { readonly what: string; readonly how: string }[];
  readonly canMerge: boolean;
  /** Whether it merges by itself once nothing stands before it. */
  readonly auto: boolean;
}

/** Where what they asked for stands: the lead's goal. */
export interface StartedGoal {
  /** `done`: its person said so, and it has no goal now. */
  readonly state: "working" | "says_done" | "idle" | "done";
  readonly sentence: string;
  /** Whether the viewer set it. */
  readonly mine: boolean;
  readonly version: number | null;
  readonly mayCall: boolean;
  /** What it pointed to when it said it's done, each as its reader names it, and where it opens. */
  readonly evidence: readonly { readonly ref: string; readonly href: string }[];
  /** Whether it was the viewer who called it done. */
  readonly calledByMe: boolean;
}

export interface StartedPage {
  readonly proposal: Proposal.View;
  /** While its files wait to be merged, or it stopped since they were closed; null otherwise, or when it can't be read now. */
  readonly pull: FilesPull | null;
  /** Null while the start's steps are still going, or stopped partway. */
  readonly now: {
    readonly full: string;
    readonly lead: string;
    readonly issue: number;
    /** Whether that issue is open, and how many of its sub-issues are; null when it can't be read. */
    readonly issueNow: {
      readonly open: boolean;
      readonly under: number;
    } | null;
    /** Whether anyone can read the issue, as the repository is now; null when that can't be read. */
    readonly isPublic: boolean | null;
    /** Null while its start waits for something to run on, or couldn't be made once there was. */
    readonly session: string | null;
    /** The ways to give it something to run on, while it waits for one; null otherwise, or where that can't be read. */
    readonly ways: readonly Way[] | null;
    readonly agentId: number;
    readonly is: LeadIs;
    readonly stands: Stands;
    /** What it said it's on, in its status, where that's newer than anything it wrote on the issue; null otherwise. */
    readonly doing: Doing | null;
    /** The last thing it said in its session, where it rests without having written to them since they spoke (restsUnsaid); null otherwise. */
    readonly last: LeadSaid | null;
    /** A question to them open in its session, answered there: how the agent's page says it. */
    readonly question: string | null;
    /** What it waits for besides them, in words that follow "waiting for". */
    readonly waitsOn: readonly string[];
    /** What its helpers are on now, while it's up; null for none. */
    readonly tasks: TasksShown | null;
    /** Null when it has none, or it can't be read. */
    readonly goal: StartedGoal | null;
    /** What it has spent, and given the agents it started, in dollars; null when that can't be read. */
    readonly spent: {
      readonly itself: number;
      readonly given: number;
      /** What it may spend now, which its person may have raised since; null: no limit. */
      readonly of: number | null;
    } | null;
    /** Somebody retired it: nothing reaches it any more, and what it did stays. */
    readonly retired: boolean;
    /** The viewer may retire it. */
    readonly mayRetire: boolean;
    /** How it ended, for one that did. */
    readonly ended: string | null;
    readonly remarks: readonly Remark[];
    /** They or the lead said more on the issue than this page shows. */
    readonly more: boolean;
  } | null;
}

/** The most remarks the page shows; the issue has them all. */
const SHOWN = 8;

const unreadable = (e: unknown): null => {
  if (e instanceof HttpError && (e.status === 403 || e.status === 404))
    return null;
  throw e;
};

/**
 * The lead's newest status, which it keeps current for whoever it works with (1 call). The page reads without it: null
 * where it can't be read, too.
 */
async function newestStatus(
  s: Services,
  ownerId: number,
  agentId: number,
): Promise<Doing | null> {
  try {
    const rows = await onTenant(s, "tenant agent row", (a) =>
      Tenant.listingRows(a, { tenantId: ownerId }, [agentId]),
    );
    const status = rows?.agents[0]?.status ?? null;
    return status === null
      ? null
      : {
          text: status.text,
          at: status.at,
          home: status.issue?.repo ?? null,
        };
  } catch (e) {
    console.error(
      failureLine("program: its lead's status couldn't be read", e),
    );
    return null;
  }
}

/** Where a piece of evidence opens: `owner/name#12`, `owner/name@6e998f1`, or a web address; null for anything else. */
function opensAt(ref: string): string | null {
  const at = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref);
  if (at?.[1] !== undefined && at[2] !== undefined)
    return issuePath(at[1], Number(at[2]));
  const commit = commitNamed(ref);
  if (commit !== null) return commit.href;
  return /^https:\/\/\S+$/.test(ref) && URL.canParse(ref) ? ref : null;
}

const linksTo = (evidence: readonly Goal.Evidence[]): StartedGoal["evidence"] =>
  evidence.flatMap(({ ref }) => {
    const href = opensAt(ref);
    return href === null ? [] : [{ ref, href }];
  });

function goalFrom(
  read: Goal.Read | null,
  viewerId: number,
): StartedGoal | null {
  if (read === null) return null;
  const { goal, met, mayCall, lastCall } = read;
  const calledByMe = lastCall?.by === viewerId;
  if (goal !== null)
    return {
      state: goal.state,
      sentence: goal.sentence ?? "",
      mine: goal.setBy === viewerId,
      version: goal.version,
      mayCall,
      evidence: linksTo(goal.claim?.evidence ?? []),
      calledByMe,
    };
  return met === null
    ? null
    : {
        state: "done",
        sentence: met.sentence,
        mine: true,
        version: null,
        mayCall: false,
        evidence: linksTo(
          lastCall?.verdict === "done" ? lastCall.evidence : [],
        ),
        calledByMe,
      };
}

/** Whether `comment` mentions the lead, and when it was heard: the comment's own word, so no call. */
function heardBy(
  comment: Issues.CommentVal,
  agentId: number,
): Pick<Remark, "toLead" | "heardAt"> {
  const m = (comment.mentioned ?? []).find((x) => x.accountId === agentId);
  return { toLead: m !== undefined, heardAt: m?.heard?.at ?? null };
}

/**
 * The pull request a start waits for (2 calls), and, once it's merged or closed, the start asked to look at once (1). One
 * that stopped is only read: going on is its person's to say.
 */
async function filesPull(
  s: Services,
  me: { readonly id: number },
  proposal: Proposal.View & { readonly plan: Proposal.Plan },
  repoId: number,
  number: number,
): Promise<FilesPull | null> {
  const [pull, box] = await Promise.all([
    onRepo(s, "repo pull", (a) => PullsClient.get(a, repoId, number)).catch(
      unreadable,
    ),
    onRepo(s, "repo merge box", (a) =>
      MergeClient.readMergeBox(a, repoId, number),
    ).catch(unreadable),
  ]);
  if (pull === null) return null;
  const state =
    pull.merged !== null
      ? "merged"
      : pull.issue.state === "closed"
        ? "closed"
        : "open";
  // The start looks for itself in a while either way: where this can't have it look sooner, that's all that's lost.
  if (state !== "open" && proposal.state === "starting")
    await goOn(s, me, proposal);
  return {
    number,
    state,
    needs:
      state !== "open" || box === null
        ? []
        : box.gate.blockers.map((b) => ({
            what: b.reason.charAt(0).toUpperCase() + b.reason.slice(1),
            // Its first word may be a branch's name, so it stays as it is.
            how:
              b.hint.replace(/\.$/, "") +
              "." +
              (b.rule === "required_pull_request_reviews"
                ? " It's in your name, so somebody else has to approve it: ask them on its page."
                : ""),
          })),
    canMerge: state === "open" && box?.canMerge === true,
    auto: state === "open" && box !== null && box.autoMerge !== null,
  };
}

/** The ways to give a lead of `owner`'s something to run on (2 calls). */
async function waysOf(
  s: Services,
  me: { readonly id: number },
  { ownerId, owner }: Proposal.Plan["repository"],
): Promise<readonly Way[] | null> {
  const org = ownerId !== me.id;
  const places = await programPlaces(s, { id: ownerId, login: owner, org });
  return waysFor({
    ...places,
    codespaces: [],
    maySet: true,
    owner: { login: owner, org, mine: !org },
  });
}

/** Started program `id` of the viewer's; null when there's none. */
export async function startedPage(
  s: Services,
  me: { readonly id: number; readonly login: string },
  id: string,
): Promise<StartedPage | null> {
  const proposal = await readProposal(s, id);
  if (proposal === null || proposal.plan === null) return null;
  const { plan, made } = proposal;
  const { repoId, issue, agentId, sessionId } = made;
  if (
    repoId === undefined ||
    issue === undefined ||
    agentId === undefined ||
    sessionId === undefined
  ) {
    const waits =
      made.commit === undefined &&
      (proposal.state === "starting" || proposal.stopped?.at === "closed")
        ? made.pull
        : undefined;
    return {
      proposal,
      pull:
        repoId === undefined || waits === undefined
          ? null
          : await filesPull(s, me, { ...proposal, plan }, repoId, waits),
      now: null,
    };
  }
  const full = `${plan.repository.owner}/${plan.repository.name}`;
  const login = `${plan.repository.owner}/${plan.lead}`;
  const ref = { accountId: agentId };
  const [page, about, isPublic, status] = await Promise.all([
    onRepo(s, "repo issue page", (a) =>
      IssuesClient.page(a, repoId, issue),
    ).catch(unreadable),
    // How it stands, its budget and its goal, each part as its own route answers it.
    onAccount(s, "auth page", (a) =>
      PageClient.getPage(a, ref, {
        sessions: 1,
        ledger: 1,
        tokens: false,
        spentSince: null,
      }),
    ).catch(unreadable),
    readIsPublic(s, plan.repository).catch(unreadable),
    newestStatus(s, plan.repository.ownerId, agentId),
  ]);
  const first = about === null ? null : partOrNull(about.sessions);
  const budget = about === null ? null : partOrNull(about.budget);
  const goal = about === null ? null : partOrNull(about.goal);
  const tree = about === null ? null : partOrNull(about.tree);
  const detail = first?.sessions[0] ?? null;
  const needs =
    first !== null && detail === null && first.waitsToStart !== null;
  const ways = needs ? await waysOf(s, me, plan.repository) : null;
  const said = (
    page === null ? [] : [...page.timeline.head, ...page.timeline.tail]
  )
    .filter(
      (i): i is Extract<Issues.TimelineItem, { kind: "comment" }> =>
        i.kind === "comment",
    )
    .map((i) => i.comment)
    .filter((c) => isBy(c, agentId) || isBy(c, me.id));
  const words = said.map((c) => ({
    byLead: isBy(c, agentId),
    text: c.body,
  }));
  const shown = new Set(shownOf(words, SHOWN));
  const kept = said.filter((_, i) => shown.has(i));
  const html =
    kept.length === 0
      ? []
      : await bodies(
          s,
          { repoId, full },
          kept.map((c) => bodyBy(c.author, c.body)),
        );
  const session = detail === null ? null : sessionFrom(detail, login, () => "");
  const money = budget === null ? null : budgetFrom(budget.state);
  const state = session === null ? null : shownState(session, money);
  const answered = words.some((w) => w.byLead);
  const question = questionOf(session ?? undefined);
  // Between turns, still up or not, as the agent's page has it; one waiting on something it started goes on by itself.
  const between =
    session !== null &&
    (session.state === "asleep" || restingSince(session) !== null);
  // When its last turn ended: as its plugin said, or as it fell asleep. While one runs, not yet.
  const restedAt =
    session === null || !between
      ? null
      : session.state === "asleep"
        ? session.since
        : restingSince(session);
  // Retired, it's over whatever its session or its budget says: one may be up a while to save its work, the other is closed.
  const retired = tree !== null && tree.retired !== null;
  const is: LeadIs = retired
    ? "ended"
    : needs
      ? "needs"
      : state === null
        ? first !== null && detail === null
          ? "failed"
          : "unread"
        : state === "failed"
          ? "failed"
          : state === "ended"
            ? "ended"
            : state === "exhausted"
              ? "spent"
              : state === "starting"
                ? detail?.queued === true
                  ? "waiting"
                  : "starting"
                : between
                  ? "asleep"
                  : answered
                    ? "working"
                    : "reading";
  const remarks: readonly Remark[] = kept.map((c, i) => ({
    id: c.commentId,
    by: isBy(c, agentId) ? "lead" : "you",
    at: c.createdAt,
    editedAt: c.updatedAt,
    text: c.body,
    html: html[i],
    ...heardBy(c, agentId),
  }));
  const stands = standsOf({
    is,
    goal,
    viewerId: me.id,
    started: session?.usage?.waits === "started",
    question: question?.mine === true,
    told: toldSince(
      remarks.at(-1),
      goal?.lastCall?.verdict === "not_yet" ? goal.lastCall.at : null,
      restedAt,
    ),
    wrote: answered,
    wraps: wrapsUp(
      session === null ? null : workingSince(session),
      goal?.lastCall?.verdict === "done" ? goal.lastCall.at : null,
      remarks,
    ),
  });
  // The last thing it said in its session, where that may be all it said of why it rests (1 more call, only then).
  // Nothing for a reader who may not open the session, or where its conversation isn't kept.
  const last =
    !retired && detail !== null && restsUnsaid(stands, remarks)
      ? ((await readSaid(s, agentId, [], detail.id)).last ?? null)
      : null;
  const doing = doingNow(status, stands, remarks);
  const spoke =
    last !== null &&
    last.at !== null &&
    !outdone({ ...last, at: last.at }, doing)
      ? { ...last, at: last.at }
      : null;
  return {
    proposal,
    pull: null,
    now: {
      full,
      lead: login,
      issue,
      issueNow:
        page === null
          ? null
          : {
              open: page.issue.state === "open",
              under:
                page.issue.subIssues.total - page.issue.subIssues.completed,
            },
      isPublic,
      session: detail?.id ?? sessionId,
      ways,
      agentId,
      is,
      stands,
      doing:
        spoke !== null && doing !== null && doing.at <= spoke.at ? null : doing,
      last: spoke,
      question:
        question?.mine === true ? questionWords(question, null, null) : null,
      waitsOn: waitsOn(goal?.rest ?? null, me.id),
      tasks:
        state === "running" || state === "asleep"
          ? tasksOf(first?.tasks ?? null, login, session ?? undefined, {
              live: true,
              state: "running",
            })
          : null,
      goal: goalFrom(goal, me.id),
      spent:
        money === null
          ? null
          : { itself: money.spent, given: money.allotted, of: money.budget },
      retired,
      mayRetire: about !== null && !retired && about.may.retire,
      ended:
        session !== null && (is === "failed" || is === "ended")
          ? endedWords(session, null, me.login)
          : is === "failed"
            ? // Stopped while it waited, or refused once there was a way: this can't tell which.
              "It isn't waiting to start any more"
            : null,
      remarks,
      more: said.length > kept.length,
    },
  };
}

/** Closes the issue, or opens it again. One that refuses stays as it is: the words beside it matter more. */
async function turnIssue(
  issue: IssueWrites,
  to: Pick<IssueUpdate, "state" | "state_reason">,
): Promise<void> {
  try {
    await issue.update(to);
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    console.error(
      failureLine("program: its issue couldn't be closed or opened", e),
    );
  }
}

/**
 * What the person says about it, as a comment on their issue that names the lead (2 calls). `sendId` posts it once however
 * often it's pressed.
 *
 * Said once it's finished, it starts another round. The issue Done closed opens again (1), and what's next is the lead's
 * goal, on that issue as the first one was (1): with none, the page would go on saying "Finished" whenever the lead
 * rests, and nobody could answer the round Done or Not yet.
 */
export async function tellLead(
  s: Services,
  now: NonNullable<StartedPage["now"]>,
  repoId: number,
  text: string,
  sendId?: string,
): Promise<void> {
  const issue = repoIssueWrites(s, { repoId, full: now.full }, now.issue);
  const next = now.goal?.state === "done";
  if (next && now.issueNow?.open === false)
    await turnIssue(issue, { state: "open" });
  await issue.comment(`@${now.lead} ${text}`, sendId);
  if (!next) return;
  try {
    await onAccount(s, "auth set goal", (a) =>
      GoalClient.setGoal(
        a,
        { accountId: now.agentId },
        {
          goal: {
            sentence: nextGoal(text),
            body: "",
            issue: { repository: now.full, number: now.issue },
          },
        },
      ),
    );
  } catch (e) {
    // The lead has the words, and works on them either way.
    if (!(e instanceof HttpError)) throw e;
    console.error(
      failureLine("program: what's next couldn't be its lead's goal", e),
    );
  }
}

/**
 * What its person wrote with Done or Not yet, as their comment on the issue, where the page says their answers stay
 * (2 calls). It names nobody: the lead hears the answer itself, and a mention would wake one that's done. False where
 * the issue didn't take it.
 *
 * Done closes the issue too (1 call), since githost opened it for the program: left open, it says the work goes on. One
 * with sub-issues still open stays, as does one that can't be closed: nothing on the page says it was.
 */
export async function keepAnswer(
  s: Services,
  now: NonNullable<StartedPage["now"]>,
  repoId: number,
  verdict: "done" | "not_yet",
  why: string,
): Promise<boolean> {
  const issue = repoIssueWrites(s, { repoId, full: now.full }, now.issue);
  let kept = true;
  try {
    await issue.comment(
      answerWords(verdict, why),
      // A second press of one answer adds no second comment: whatever was said last tells one answer from the next.
      `answer-${String(now.agentId)}-${String(now.remarks.at(-1)?.id ?? 0)}`,
    );
  } catch (e) {
    if (!(e instanceof HttpError || e instanceof ApiError)) throw e;
    kept = false;
  }
  if (verdict === "done" && doneCloses(now.issueNow))
    await turnIssue(issue, { state: "closed", state_reason: "completed" });
  return kept;
}

/** `plan` with the name typed where a taken one stopped it; or what's wrong with that name. */
export function renamed(
  plan: Proposal.Plan,
  at: Proposal.StoppedAt | undefined,
  typed: string,
): Proposal.Plan | string {
  // Nothing typed: it stopped on something else, and goes on as it was.
  if (typed === "") return plan;
  if (at === "lead") return leadNameWrong(typed) ?? { ...plan, lead: typed };
  if (at === "name")
    return (
      repoNameWrong(typed) ?? {
        ...plan,
        repository: { ...plan.repository, name: typed },
      }
    );
  return plan;
}

/** Gives the start up: null, or why it can't be (1 call). What it made stays. */
export async function giveUp(
  s: Services,
  me: { readonly id: number },
  id: string,
): Promise<string | null> {
  try {
    await onAccount(s, "auth give up proposal", (a) =>
      ProposalClient.giveUpProposal(a, { accountId: me.id }, id),
    );
    return null;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return `${e.message.replace(/\.$/, "")}.`;
  }
}

/** Goes on with a start that stopped, on the plan it has: null, or why it can't (1 call). */
export async function goOn(
  s: Services,
  me: { readonly id: number },
  proposal: Proposal.View & { readonly plan: Proposal.Plan },
): Promise<string | null> {
  try {
    await pressStart(s, me, proposal.id, {
      plan: proposal.plan,
      version: proposal.version,
    });
    return null;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return `${e.message.replace(/\.$/, "")}.`;
  }
}
