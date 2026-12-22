// A program a minute old (/new/program/<id>, githost/program#191): what its person asked for, what the lead
// understood, in the lead's own comment on their issue, and what it's doing. Nothing here is guessed for it: until the
// lead has written, the page says only that it's starting or reading.
//
// Bounds, in subrequests, the shell's 2 apart: startedPage 7 (the proposal; the issue, the session and the budget together; the
// comments' HTML 3); tellLead 2 (whom it names, the comment); goOn 1.

import * as BudgetClient from "@githost/auth/budget-client";
import type * as Proposal from "@githost/auth/proposal";
import * as SessionClient from "@githost/auth/session-client";
import { HttpError } from "@githost/lib/http-error";
import * as IssuesClient from "@githost/repo/issues-client";
import type * as Issues from "@githost/repo/issues";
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

export interface StartedPage {
  readonly proposal: Proposal.View;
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
  )
    return { proposal, now: null };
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
