// A program a minute old (/new/program/<id>, githost/program#191): what its person asked for, what the lead
// understood, in the lead's own comment on their issue, and what it's doing. Nothing here is guessed for it: until the
// lead has written, the page says only that it's starting or reading.
//
// Bounds, in subrequests, the shell's 2 apart: startedPage 7 (the proposal; the issue, the session and the budget together; the
// comments' HTML 3), or 4 while the start waits for its pull request (the proposal; that pull request and what stands before
// its merge; the press that has it look at once, when that was merged or closed); tellLead 2 (whom it names, the comment); goOn 1; giveUp 1.

import * as ProposalClient from "@githost/auth/proposal-client";
import * as BudgetClient from "@githost/auth/budget-client";
import type * as Proposal from "@githost/auth/proposal";
import * as SessionClient from "@githost/auth/session-client";
import { HttpError } from "@githost/lib/http-error";
import * as IssuesClient from "@githost/repo/issues-client";
import type * as Issues from "@githost/repo/issues";
import * as MergeClient from "@githost/repo/merge-client";
import * as PullsClient from "@githost/repo/pulls-client";
import { bodies, onRepo } from "../repo/collab";
import { repoIssueWrites } from "../repo/collab-writes";
import type { Services } from "../services/request";
import { leadNameWrong, repoNameWrong, understoodAt } from "../start-program";
import { endedWords, shownState } from "../sessions";
import { budgetFrom, onAccount, sessionFrom } from "./sessions";
import { pressStart, readProposal } from "./start-program";

/** What's been said on the issue, by the person or the lead, oldest first. */
export interface Remark {
  readonly id: number;
  readonly by: "lead" | "you";
  readonly at: number;
  readonly text: string;
  readonly html: string | undefined;
  /** Whether it mentions the lead, and when the lead's session took it in; null until it has. */
  readonly toLead: boolean;
  readonly heardAt: number | null;
}

/** How the lead is, as the page says it. */
export type LeadIs =
  | "starting"
  | "waiting"
  | "reading"
  | "working"
  | "spent"
  | "failed"
  | "ended"
  | "unread";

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

export interface StartedPage {
  readonly proposal: Proposal.View;
  /** While its files wait to be merged; null when they don't, or when it can't be read now. */
  readonly pull: FilesPull | null;
  /** Null while the start's steps are still going, or stopped partway. */
  readonly now: {
    readonly full: string;
    readonly lead: string;
    readonly issue: number;
    readonly session: string;
    readonly is: LeadIs;
    /** How it ended, for one that did. */
    readonly ended: string | null;
    readonly remarks: readonly Remark[];
    /** More on the issue than this page shows. */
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

/** Whether `comment` mentions the lead, and when it was heard: the comment's own word, so no call. */
function heardBy(
  comment: Issues.CommentVal,
  agentId: number,
): Pick<Remark, "toLead" | "heardAt"> {
  const m = (comment.mentioned ?? []).find((x) => x.accountId === agentId);
  return { toLead: m !== undefined, heardAt: m?.heard?.at ?? null };
}

/** The pull request a start waits for (2 calls), and, once it's merged or closed, the start asked to look at once (1). */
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
  if (state !== "open") await goOn(s, me, proposal);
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
      proposal.state === "starting" && made.commit === undefined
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
  const [page, detail, budget] = await Promise.all([
    onRepo(s, "repo issue page", (a) =>
      IssuesClient.page(a, repoId, issue),
    ).catch(unreadable),
    onAccount(s, "auth session by id", (a) =>
      SessionClient.getSessionById(a, ref, sessionId),
    ).catch(unreadable),
    onAccount(s, "auth budget", (a) =>
      BudgetClient.getBudget(a, ref, { before: null, limit: 1 }),
    ).catch(unreadable),
  ]);
  const said = (
    page === null ? [] : [...page.timeline.head, ...page.timeline.tail]
  )
    .filter(
      (i): i is Extract<Issues.TimelineItem, { kind: "comment" }> =>
        i.kind === "comment",
    )
    .map((i) => i.comment)
    .filter(
      (c) => c.author.accountId === agentId || c.author.accountId === me.id,
    );
  // What it understood leads, as it last put it: its newest under that heading, or its first words where it used none.
  const first = understoodAt(
    said.map((c) => ({
      byLead: c.author.accountId === agentId,
      text: c.body,
    })),
  );
  const from = Math.max(0, first);
  const kept =
    said.length - from <= SHOWN
      ? said.slice(from)
      : [said[from]!, ...said.slice(-(SHOWN - 1))];
  const html =
    kept.length === 0
      ? []
      : await bodies(
          s,
          { repoId, full },
          kept.map((c) => c.body),
        );
  const session = detail === null ? null : sessionFrom(detail, login, () => "");
  const state =
    session === null
      ? null
      : shownState(session, budget === null ? null : budgetFrom(budget.state));
  const answered = first >= 0;
  const is: LeadIs =
    state === null
      ? "unread"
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
              : answered
                ? "working"
                : "reading";
  return {
    proposal,
    pull: null,
    now: {
      full,
      lead: login,
      issue,
      session: sessionId,
      is,
      ended:
        session !== null && (is === "failed" || is === "ended")
          ? endedWords(session, null, me.login)
          : null,
      remarks: kept.map((c, i) => ({
        id: c.commentId,
        by: c.author.accountId === agentId ? "lead" : "you",
        at: c.createdAt,
        text: c.body,
        html: html[i],
        ...heardBy(c, agentId),
      })),
      more: (page?.issue.comments ?? 0) > kept.length,
    },
  };
}

/** What the person says about it, as a comment on their issue that names the lead (2 calls). */
export async function tellLead(
  s: Services,
  now: NonNullable<StartedPage["now"]>,
  repoId: number,
  text: string,
): Promise<void> {
  await repoIssueWrites(s, { repoId, full: now.full }, now.issue).comment(
    `@${now.lead} ${text}`,
  );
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
