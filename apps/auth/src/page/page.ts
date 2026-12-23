// What an agent's page reads of its own Account, in one answer (GET /page).
import type * as Account from "../account/account.ts";
import type * as Agents from "../agents/agents.ts";
import type * as Budget from "../budget/budget.ts";
import type * as Credential from "../credential/credential.ts";
import type * as Goal from "../goal/goal.ts";
import type * as Machine from "../machine/machine.ts";
import type * as SessionApps from "../session-apps/session-apps.ts";
import type * as Session from "../session/session.ts";

/**
 * One part of the answer: what its own route answers, or the status that route refuses this caller
 * with. One part refused leaves the others as they are.
 */
type PagePart<T> = { readonly value: T } | { readonly refused: 403 | 404 };

interface PageView {
  /** GET /. */
  readonly account: PagePart<Account.Val | Account.PublicView>;
  /** GET /tree. */
  readonly tree: PagePart<Agents.Tree>;
  /** GET /starts. */
  readonly starts: PagePart<Agents.Starts>;
  /** GET /goal. */
  readonly goal: PagePart<Goal.Read>;
  /** GET /session/list, its newest page. */
  readonly sessions: PagePart<Session.List>;
  /** GET /budget, the newest of its ledger. */
  readonly budget: PagePart<Budget.View>;
  /**
   * GET /machine-choices: the computers its kept sessions ran on that the caller answers for, each with
   * their choice for this agent alone. Refused, or empty, for anyone whose computer it never ran on.
   */
  readonly machines: PagePart<Machine.Choices>;
  /**
   * GET /session/apps: what its open session has listening, or null where nothing was said. Refused for anyone who
   * may not open its machine.
   */
  readonly apps: PagePart<SessionApps.Held | null>;
  /** GET /tokens; null when not asked for. */
  readonly tokens: PagePart<Credential.TokenList> | null;
  /** What the caller may do to the agent. */
  readonly may: PageMay;
}

/**
 * Whether the caller may do each act to this agent, by the check the act's own route runs first: who
 * they are to it, never what it's doing. An act allowed here can still be refused for the agent's state
 * (retired, suspended, out of budget, already running), which the other parts show.
 */
interface PageMay {
  /** PUT /goal. */
  readonly goal: boolean;
  /** PATCH / with a bio, what it's for: the agent itself and its organization's owners too. */
  readonly bio: boolean;
  /** POST /session: for an agent, one that may start agents too. */
  readonly start: boolean;
  /** POST /session/wake. */
  readonly wake: boolean;
  /** PUT /stop and DELETE /stop. */
  readonly stop: boolean;
  /** POST /budget/fund: a person, or someone above it, adds money. */
  readonly fund: boolean;
  /**
   * PUT /budget/children/:id at the caller: an agent hands it some of the budget it spends from (the
   * agent that made it).
   */
  readonly give: boolean;
  /** POST /revoke. */
  readonly revoke: boolean;
  /** They may only as a site administrator, so its owner is told, and the page asks them why (githost#766). */
  readonly revokeAsAdmin: boolean;
  /** POST /restore: its person owner, an owner of its organization or a site administrator; only an administrator where one revoked it. */
  readonly restore: boolean;
  /** As revokeAsAdmin. A message of theirs starts nothing: administration is only ever pressed, never implied (githost#813). */
  readonly startAsAdmin: boolean;
  /** As revokeAsAdmin. */
  readonly restoreAsAdmin: boolean;
  /** PUT /creator: a person who may take it over: its person owner or an owner of its organization (githost#835). */
  readonly adopt: boolean;
  /** POST /retire: its person owner, its chain, an owner of its organization, or a site administrator. */
  readonly retire: boolean;
  /**
   * PUT /starts: whether the caller says whether it starts agents, and on what (githost#530): its person owner, an
   * owner of its organization, or an agent above it, which turns it on only while its own is on.
   */
  readonly startSwitch: boolean;
  /**
   * POST /repositories: its person owner or an owner of its organization. An agent above it that may give it
   * a role isn't counted.
   */
  readonly manages: boolean;
}

interface PageQuery {
  /** How many sessions; GET /session/list's own limits hold. */
  readonly sessions: number;
  /** How many lines of its ledger; GET /budget's own limits hold. */
  readonly ledger: number;
  readonly tokens: boolean;
  /** Ask GET /budget what the agents below it spent since then; null: not asked. */
  readonly spentSince: number | null;
}

export type {
  PageMay as May,
  PagePart as Part,
  PageQuery as Query,
  PageView as View,
};
