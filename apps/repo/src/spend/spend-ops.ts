// What each agent spent on each issue here (program #389), told by auth after the agent's usage reports
// and kept for "where the work stands" and the issue sidebar.
//
// The conditions on keeping it here:
// - Only auth tells it (the route's `usage/goal` claim), acting for the agent: the agent is the
//   claim's, never the body's.
// - Only for an issue that exists here, and only while the agent can read this repository
//   (can(issues:read) for it, as it stands now). The goal is the agent's own words, so without this an
//   agent could aim its goal at a stranger's issue and write its spend onto their board. A row refused
//   is answered `accepted: false`, and auth counts that money as not said.
// - Never exported (export-tables.ts), and read only through the budget-read filter.
import { MAX_CLAIMS_CHAIN } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { countItems } from "@githost/lib/row-meter-part";
import type * as Acts from "../acts/acts.ts";
import * as ActedSql from "../acted/acted-sql.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as RecordEvent from "../events/record.ts";
import * as Can from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { MAX_ROWS } from "./spend-routes.ts";
import * as SpendSql from "./spend-sql.ts";
import type * as Spend from "./spend.ts";

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const field = (from: unknown, name: string): unknown =>
  typeof from === "object" && from !== null
    ? Reflect.get(from, name)
    : undefined;

/** What every telling carries, or null. */
function parseTold(body: unknown): Spend.Told | null {
  const ownerId = field(body, "ownerId");
  const budgetId = field(body, "budgetId");
  const microUsd = field(body, "microUsd");
  const at = field(body, "at");
  return isCount(ownerId) &&
    ownerId > 0 &&
    isCount(budgetId) &&
    budgetId > 0 &&
    isCount(microUsd) &&
    isCount(at)
    ? { ownerId, budgetId, microUsd, at }
    : null;
}

/** The issue a body names, and the agent's chain; or null. */
function parseOn(
  body: unknown,
): Pick<Spend.GoalBody, "issue" | "chain"> | null {
  const number = field(field(body, "issue"), "number");
  const chain = field(body, "chain");
  if (
    !Array.isArray(chain) ||
    chain.length > MAX_CLAIMS_CHAIN ||
    !chain.every(isCount)
  )
    return null;
  return isCount(number) && number >= 1 ? { chain, issue: { number } } : null;
}

/** POST /spend/goal's body, or null when it isn't one. */
function parseGoal(body: unknown): Spend.GoalBody | null {
  const told = parseTold(body);
  const on = parseOn(body);
  return told === null || on === null ? null : { ...told, ...on };
}

/** POST /spend/spent's body, or null when it isn't one. */
function parseSpent(body: unknown): Spend.SpentBody | null {
  const on = parseOn(body);
  const ownerId = field(body, "ownerId");
  const budgetId = field(body, "budgetId");
  const funded = field(body, "funded");
  return on !== null && isCount(ownerId) && isCount(budgetId) && isCount(funded)
    ? { ...on, ownerId, budgetId, funded }
    : null;
}

/** The agent the claim acts for: auth's `usage/goal` claim names it. */
function agentOf(access: Repo.ContextAccess): number {
  const { claims } = access;
  if (claims?.kind !== "service" || claims.acting.kind !== "for")
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "This route takes a claim for an agent",
    });
  return claims.acting.id;
}

/** The key an issue here is kept under ("#12"), or undefined when no such issue is here. */
function issueKey(
  access: Repo.ContextAccess,
  { number }: Spend.Issue,
): string | undefined {
  return IssuesSql.selectRow(access.context.sql, number) === undefined
    ? undefined
    : "#" + String(number);
}

/** The agent as it stands here now, if it may read issues; a refusal (403 or 404) is undefined, anything else throws. */
async function reader(
  access: Repo.ContextAccess,
  agentId: number,
  ownerId: number,
  chain: readonly number[],
): Promise<Acts.Def | undefined> {
  try {
    const answer = await Can.canNow(
      access,
      { accountId: agentId, ownerId },
      "issues:read",
      {},
      chain,
    );
    return answer.act;
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 403 || error.status === 404)
    )
      return undefined;
    throw error;
  }
}

/** The issue's key and the agent's act, if it's here and the agent reads here; undefined otherwise. */
async function told(
  access: Repo.ContextAccess,
  agentId: number,
  body: Pick<Spend.GoalBody, "issue" | "ownerId" | "chain">,
): Promise<{ readonly key: string; readonly act: Acts.Def } | undefined> {
  const key = issueKey(access, body.issue);
  if (key === undefined) return undefined;
  const act = await reader(access, agentId, body.ownerId, body.chain);
  return act === undefined ? undefined : { key, act };
}

/** POST /spend/goal: keep the agent's spend on an issue here, if it exists and the agent reads here. */
async function tellGoal(
  access: Repo.ContextAccess,
  body: Spend.GoalBody,
): Promise<Spend.GoalAnswer> {
  const agentId = agentOf(access);
  const on = await told(access, agentId, body);
  if (on === undefined) return { accepted: false };
  SpendSql.put(access.context.sql, on.key, agentId, body);
  // Working on an issue here is being at work here, though it only reads and thinks (githost#907).
  ActedSql.note(access.context.sql, agentId, body.at);
  return { accepted: true };
}

/**
 * POST /spend/spent: the budget the agent works on an issue from is used up, said as an event
 * (`budget.spent`) that the repository's hooks and webhooks hear. Once for each funding of it. It names
 * the agent and the issue, never an amount, which is for those who may read the budget.
 */
async function tellSpent(
  access: Repo.ContextAccess,
  body: Spend.SpentBody,
  now: Repo.Millis,
): Promise<void> {
  const { context } = access;
  const agentId = agentOf(access);
  const on = await told(access, agentId, body);
  if (on === undefined) return;
  const { key, act } = on;
  context.storage.transactionSync(() => {
    if (!SpendSql.putSpent(context.sql, key, agentId, body, now)) return;
    RecordEvent.event(
      context,
      {
        type: "budget.spent",
        actor: { accountId: agentId, ownerId: body.ownerId },
        subject: { kind: "budget", id: String(body.budgetId) },
        payload: { issue: issueOf(key).number },
      },
      now,
      { act: ActsSql.put(context.sql, act) },
    );
  });
}

/** How many rows GET /spend and GET /spend/rules answer when none is asked (at most MAX_ROWS). */
const DEFAULT_ROWS = 50;

/** GET /spend's query, or null when it isn't one: `limit`, and one issue by `number`. */
interface ListQuery {
  readonly limit: number;
  readonly issue: Spend.Issue | undefined;
}

function parseList(params: URLSearchParams): ListQuery | null {
  const limitText = params.get("limit");
  const limit = limitText === null ? DEFAULT_ROWS : Number(limitText);
  if (!Number.isSafeInteger(limit) || limit < 1) return null;
  const numberText = params.get("number");
  const bounded = Math.min(limit, MAX_ROWS);
  if (numberText !== null) {
    const number = Number(numberText);
    return Number.isSafeInteger(number) && number >= 1
      ? { limit: bounded, issue: { number } }
      : null;
  }
  return { limit: bounded, issue: undefined };
}

/** The issue a kept key names. */
const issueOf = (key: string): Spend.Issue => ({
  number: Number(key.slice(1)),
});

/** An issue's title now; null with none. */
function titleOf(
  { sql }: Repo.Context,
  { number }: Spend.Issue,
): string | null {
  const title = IssuesSql.selectRow(sql, number)?.title ?? "";
  return title === "" ? null : title;
}

/**
 * GET /spend: the largest rows here, or one issue's. The caller reads issues here (the route's can());
 * which agents' money it may see is auth's to say, and the reader filters before showing any.
 */
function listSpend(access: Repo.ContextAccess, q: ListQuery): Spend.Rows {
  const { context } = access;
  const { sql } = context;
  let rows: SpendSql.CostRow[];
  if (q.issue === undefined)
    rows = SpendSql.selectTop(sql, "issues", q.limit + 1);
  else {
    const key = issueKey(access, q.issue);
    rows =
      key === undefined ? [] : SpendSql.selectSubject(sql, key, q.limit + 1);
  }
  const kept = rows.slice(0, q.limit);
  countItems(kept.length);
  // One read each, inside this object (no subrequest), at most once per issue.
  const titles = new Map<string, string | null>();
  return {
    rows: kept.map(({ subject, ...row }) => {
      const issue = issueOf(subject);
      const title = titles.get(subject) ?? titleOf(context, issue);
      titles.set(subject, title);
      return { ...row, issue, title };
    }),
    more: rows.length > q.limit,
  };
}

/** A cause's kind ("mod", "assignment"), and the longest rule name kept. */
const KIND = /^[a-z][a-z-]{0,31}$/;
const MAX_RULE = 400;

/** POST /spend/rule's body, or null when it isn't one. */
function parseRule(body: unknown): Spend.RuleBody | null {
  const told = parseTold(body);
  const kind = field(body, "kind");
  const rule = field(body, "rule");
  return told !== null &&
    typeof kind === "string" &&
    KIND.test(kind) &&
    typeof rule === "string" &&
    rule.length <= MAX_RULE
    ? { ...told, kind, rule }
    : null;
}

/**
 * POST /spend/rule: keep the agent's spend in the sessions one rule here started. The cause is auth's
 * own record of what started them, never the agent's words, so there's nothing here to check it
 * against: the claim says which agent, and auth's record says which rule.
 */
function tellRule(access: Repo.ContextAccess, body: Spend.RuleBody): void {
  SpendSql.putRule(
    access.context.sql,
    body.kind + "/" + body.rule,
    agentOf(access),
    body,
    Date.now(),
  );
}

/** GET /spend/rules?limit=: the largest rule rows here (50 when none is asked, at most MAX_ROWS). */
function parseRulesLimit(params: URLSearchParams): number | null {
  const text = params.get("limit");
  const limit = text === null ? DEFAULT_ROWS : Number(text);
  return Number.isSafeInteger(limit) && limit >= 1
    ? Math.min(limit, MAX_ROWS)
    : null;
}

/** GET /spend/rules: unfiltered, as GET /spend; the reader filters before showing any. */
function listRules(access: Repo.ContextAccess, limit: number): Spend.RuleRows {
  const { sql } = access.context;
  const rows = SpendSql.selectTop(sql, "rules", limit + 1);
  countItems(Math.min(rows.length, limit));
  const now = Date.now();
  return {
    rows: rows.slice(0, limit).map((kept) => {
      const { subject, ...row } = kept;
      // A kind has no "/" (KIND).
      const at = subject.indexOf("/");
      return {
        ...row,
        kind: subject.slice(0, at),
        rule: subject.slice(at + 1),
        weekMicroUsd: SpendSql.selectWeek(sql, kept, now),
      };
    }),
    more: rows.length > limit,
  };
}

export type { ListQuery };
export {
  agentOf,
  told as readsIssue,
  listRules,
  listSpend,
  MAX_ROWS,
  parseGoal,
  parseList,
  parseRule,
  parseRulesLimit,
  parseSpent,
  tellGoal,
  tellRule,
  tellSpent,
};
