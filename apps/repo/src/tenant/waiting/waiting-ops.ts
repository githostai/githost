// What an agent is waiting on, from what this Tenant holds: its open pull requests and whom it mentioned
// here, and at its home, whom it wrote to and the agents at work on goals it set. Facts only, each read by an index and bounded, since the
// plugin asks at every turn's end. What it waits on in another owner's repositories is at that owner's
// Tenant, so its home says which it last acted in, and the goal check asks them.
import { failureLine } from "@githost/lib/failure-line";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as ListingSql from "../listing/listing-sql.ts";
import type * as Ingest from "../ingest/ingest.ts";
import * as TenantAuth from "../tenant-auth.ts";
import * as ViewsSql from "../views/views-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as Waiting from "./waiting.ts";
import * as WaitingSql from "./waiting-sql.ts";

/** How long an unanswered word to a person counts as waiting: past a day, waiting is unlikely to bring it. */
const PERSON_ANSWERS_MS = 24 * 3600_000;
/**
 * The same for a word to an agent (docs/contributing/agents.md#the-goal). githost can't tell a question from a
 * "thanks, go ahead", and agents write many of those: counted for a day, one kept its sender from ever
 * being asked to go on. Whatever says an agent hasn't answered uses this too, so the two agree.
 */
export const AGENT_ANSWERS_MS = 3600_000;
/** An ask for a key: nobody has answered in a week, so the agent looks again at what it can do without. */
const KEY_ANSWERS_MS = 7 * 24 * 3600_000;
/**
 * How long an agent at work counts for whoever set its goal, from the last thing that changed about it. However it
 * ends, githost tells whoever set it, which wakes them; past a day with nothing new, they look at how it's going.
 */
const AGENT_WORKS_MS = 24 * 3600_000;
/** How long after its time a word is still said to have had no answer: the look at that time asks. */
const LAPSED_MS = 3600_000;
/** The newest open pull requests and messages looked at. */
const MAX_PULLS = 5;
const MAX_MESSAGES = 8;
/** The unanswered mentions read: enough to say whether an agent is among those asked. */
const MAX_ASKED = 8;

/** What someone writes on an issue or pull request. */
const WRITES: ReadonlySet<string> = new Set([
  "issues.opened",
  "issues.comment_created",
  "pulls.opened",
  "pulls.review_submitted",
  "pulls.review_comment_created",
]);

/** The issue or pull request an event was written on; undefined when it isn't on one. */
function numberOf(e: Ingest.FeedEvent): number | undefined {
  const number =
    e.subject.kind === "issue" || e.subject.kind === "pull"
      ? Number(e.subject.id)
      : (e.payload["issue"] ?? e.payload["pull"]);
  return typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0
    ? number
    : undefined;
}

/**
 * A write of this aspect's, beside someone else's: in a savepoint of its own, so when it fails it's
 * undone and logged alone. These rows only save an agent a turn it didn't need; the feed entry, the
 * review index, the repository's removal and the retention they go with must never be lost with them.
 */
function aside<T>(context: Tenant.Context, failed: T, write: () => T): T {
  try {
    return context.storage.transactionSync(write);
  } catch (error) {
    console.error(
      failureLine("waiting: a write failed, and was left out", error),
    );
    return failed;
  }
}

/** A feed event: who wrote has answered whoever mentioned them there, and an agent's mentions ask. */
function wrote(context: Tenant.Context, e: Ingest.FeedEvent): void {
  const number = numberOf(e);
  if (!WRITES.has(e.kind) || e.actorId === null || number === undefined) return;
  const { actorId, repoId } = e;
  const asked = e.involved.filter((id) => id !== actorId);
  // Said by the agent as it wrote: a comment's `asks` (IssuesOps.commentOn).
  const said = e.payload["asks"];
  const asks = typeof said === "boolean" ? said : undefined;
  aside(context, undefined, () => {
    if (!isAgentId(actorId))
      WaitingSql.answeredForAgents(context.sql, repoId, number, actorId);
    // A mention is a word to the agent, as a message is, and so is the answer to what it asked there, mentioned or not.
    const heard = WaitingSql.answered(context.sql, repoId, number, actorId);
    ListingSql.wroteTo(
      context.sql,
      actorId,
      [...new Set([...asked.filter(isAgentId), ...heard])],
      e.at,
    );
    if (isAgentId(actorId) && asked.length > 0)
      WaitingSql.ask(
        context.sql,
        actorId,
        { repoId, number },
        asked,
        e.at,
        asks,
      );
  });
}

/** An issue or pull request closed or gone, or (null) its whole repository: nobody is waited for there. */
function closed(
  context: Tenant.Context,
  repoId: number,
  number: number | null,
): void {
  aside(context, undefined, () => {
    WaitingSql.drop(context.sql, repoId, number);
  });
}

/** Retention's page of mentions too old to count. */
const prune = (context: Tenant.Context, now: number, limit: number): number =>
  aside(context, 0, () =>
    WaitingSql.prune(context.sql, now - PERSON_ANSWERS_MS - LAPSED_MS, limit),
  );

/**
 * When a word stops counting as waiting: never for a question to a person, who may come back to it after a weekend
 * (githost#886). Whoever asked said it can't go on, so nothing is gained by having it look again.
 */
const untilOf = (w: Word): number | null =>
  isAgentId(w.account)
    ? w.at + AGENT_ANSWERS_MS + 1
    : w.asks === true
      ? null
      : w.at + PERSON_ANSWERS_MS + 1;

/** An unanswered word of the agent's. */
interface Word {
  readonly on: "mention" | "message";
  readonly account: number;
  readonly repoId: number | null;
  readonly thing: string | null;
  readonly at: number;
  readonly asks?: true | undefined;
}

/**
 * `GET /waiting`: what the agent acting waits on here, at its home or at another owner's. There, only
 * in repositories it reads now: it may have been taken off one since, and then that one's reviews and
 * checks aren't its to hear of. A word to an agent that has retired waits on nobody (githost#878). Nor does one that asks
 * nothing of an agent it leads: "no action needed" kept a lead that had finished from being asked about its goal
 * (githost#1161), and that agent's work counts by its own goal (selectWorkingFor). One it leads that never had a goal is
 * followed by nothing, so a word to it counts as to any other agent (githost#1198).
 */
function waiting(access: Tenant.ContextAccess, now: number): Waiting.Waiting {
  const { sql, entity } = access.context;
  const p = TenantAuth.principalOf(access);
  if (p.kind !== "agent")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such agent here",
    });
  const { id } = p;
  const atHome = p.owner === entity.tenantId;
  const read = new Map<number, number>();
  const rankAt = (repoId: number): number => {
    const it =
      read.get(repoId) ??
      TenantAuth.rankWithin(access, p, repoId, { public: true, direct: true });
    read.set(repoId, it);
    return it;
  };
  const reads = (repoId: number): boolean => atHome || rankAt(repoId) > 0;
  const since = now - PERSON_ANSWERS_MS - LAPSED_MS;
  const all = [
    ...spoken(
      WaitingSql.selectSpoken(sql, id, since, MAX_MESSAGES),
      WaitingSql.selectQuestions(sql, id, MAX_MESSAGES),
    ),
    ...WaitingSql.selectAsked(sql, id, since, MAX_ASKED)
      .filter((a) => reads(a.repoId))
      .map((a): Word => ({
        on: "mention",
        account: a.accountId,
        repoId: a.repoId,
        thing: "issue/" + String(a.number),
        at: a.at,
        ...(a.asks === 1 ? { asks: true } : {}),
      })),
  ];
  const retired = DirectorySql.selectRetired(sql, [
    ...new Set(all.map((w) => w.account).filter(isAgentId)),
  ]);
  const agents = all.flatMap((w) =>
    w.asks !== true && isAgentId(w.account) ? [w.account] : [],
  );
  const led = atHome
    ? ListingSql.selectLed(sql, id, [...new Set(agents)])
    : new Set<number>();
  const words = all.filter(
    (w) => !retired.has(w.account) && (w.asks === true || !led.has(w.account)),
  );
  const facts: Waiting.Fact[] = WaitingSql.selectOpenPulls(sql, id, MAX_PULLS)
    .filter((pull) => reads(pull.repoId))
    .flatMap(pending);
  // Kept at its home alone, wherever the key is from.
  if (atHome)
    facts.push(
      ...WaitingSql.selectKeys(sql, id, now - KEY_ANSWERS_MS).map(
        (key): Waiting.Fact => ({
          on: "key",
          person: true,
          until: key.at + KEY_ANSWERS_MS + 1,
          what: {
            account: key.accountId,
            repoId: key.repoId,
            thing: "key/" + key.ask,
          },
          asks: true,
        }),
      ),
    );
  const questions = words
    .filter((w) => w.asks === true && !isAgentId(w.account))
    .sort((a, b) => b.at - a.at)
    .slice(0, Waiting.MAX_QUESTIONS)
    // Checked at its home too: it may have been taken off one, and then it can't take its question back there.
    .filter((w) => w.repoId === null || rankAt(w.repoId) > 0)
    .map(({ account, repoId, thing, at }) => ({
      account,
      repoId,
      // A message's id is nothing an agent writes to: it answers them.
      thing: repoId === null ? null : thing,
      at,
    }));
  let lapsed: Word | undefined;
  for (const w of words) {
    const until = untilOf(w);
    const { on, account, repoId, thing, asks } = w;
    if (until === null || until > now)
      facts.push({
        on,
        person: !isAgentId(account),
        until,
        what: {
          account,
          repoId,
          thing,
          ...(asks === true ? { at: w.at } : {}),
        },
        ...(asks === true ? { asks } : {}),
      });
    else if (
      until > now - LAPSED_MS &&
      (lapsed === undefined || w.at > lapsed.at)
    )
      lapsed = w;
  }
  // One thing pending is enough to rest, so this is read only when there's nothing else, or only words that asked nothing:
  // a lead that has reported since it gave out work waits for that work, not for whoever it reported to (githost#1161).
  const askedNothing = facts.every(
    ({ on, asks }) => (on === "message" || on === "mention") && asks !== true,
  );
  if (atHome && askedNothing) {
    const working = ListingSql.selectWorkingFor(sql, id, now - AGENT_WORKS_MS);
    if (working !== undefined)
      facts.push({
        on: "agent",
        person: false,
        until: working.at + AGENT_WORKS_MS + 1,
        what: { account: working.accountId, repoId: null, thing: null },
      });
  }
  return {
    waiting: Waiting.oneOfEach(facts),
    questions,
    lapsed:
      lapsed === undefined
        ? null
        : { on: lapsed.on, account: lapsed.account, at: lapsed.at },
    elsewhere: atHome
      ? ViewsSql.selectElsewhere(sql, id, Waiting.MAX_ELSEWHERE)
      : [],
  };
}

/** What's pending on one open pull request of the agent's. */
function pending(
  pull: ReturnType<typeof WaitingSql.selectOpenPulls>[number],
): Waiting.Fact[] {
  const facts: Waiting.Fact[] = [];
  const at = { repoId: pull.repoId, thing: "pull/" + String(pull.number) };
  const reviewers = reviewersOf(pull.waitingOn);
  const [first] = reviewers;
  if (first !== undefined)
    facts.push({
      on: "review",
      person: !reviewers.some(isAgentId),
      until: null,
      what: { account: first, ...at },
    });
  const what = { account: null, ...at };
  if (pull.checks === "pending")
    facts.push({ on: "check", person: false, until: null, what });
  // A failed entry is the agent's to look at.
  if (pull.queue !== null && pull.queue !== "failed")
    facts.push({ on: "merge", person: false, until: null, what });
  return facts;
}

/** The reviewers whose move it is; none when it's anyone else's. */
function reviewersOf(stored: string): number[] {
  const on: unknown = JSON.parse(stored);
  if (typeof on !== "object" || on === null) return [];
  const accounts: unknown = Reflect.get(on, "accounts");
  return Reflect.get(on, "kind") === "reviewers" && Array.isArray(accounts)
    ? accounts.filter((a): a is number => typeof a === "number")
    : [];
}

/**
 * The questions the agent asked in messages that nobody has answered, `questions`, however much it has written there
 * since (githost#886), each by itself (githost#955), the oldest first; and then the conversations where it had the last
 * word, of its newest messages, `rows`, the newest first.
 */
function spoken(
  rows: ReturnType<typeof WaitingSql.selectSpoken>,
  questions: ReturnType<typeof WaitingSql.selectQuestions>,
): Word[] {
  const last = new Map<number, (typeof rows)[number]>();
  for (const r of rows) if (!last.has(r.otherId)) last.set(r.otherId, r);
  const asked = new Set(questions.map((q) => q.otherId));
  const word = { on: "message", repoId: null } as const;
  return [
    ...questions.map((q): Word => ({
      ...word,
      account: q.otherId,
      thing: Waiting.messageThing(q.id),
      at: q.at,
      asks: true,
    })),
    ...[...last].flatMap(([account, { direction, at }]): Word[] =>
      direction === "sent" && !asked.has(account)
        ? [{ ...word, account, thing: null, at }]
        : [],
    ),
  ];
}

/** How many of an agent's questions `person` hasn't answered, and the oldest in a message: a row each, at most MAX_MESSAGES and MAX_ASKED. */
function openTo(
  sql: Tenant.Context["sql"],
  agentId: number,
  person: number,
): {
  readonly count: number;
  readonly message: { readonly id: string; readonly at: number } | null;
} {
  const messages = ListingSql.selectAskedOf(sql, agentId, person, MAX_MESSAGES);
  const comments = WaitingSql.selectQuestionsOf(sql, agentId, MAX_ASKED).filter(
    (q) => q.accountId === person,
  );
  return {
    count: messages.length + comments.length,
    message: messages[0] ?? null,
  };
}

/** `GET /waiting/answers`: which agents wait for the agent acting to say whether their goal is done. */
function answers(access: Tenant.ContextAccess): Waiting.Answers {
  const p = TenantAuth.principalOf(access);
  if (p.kind !== "agent")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such agent here",
    });
  return {
    claimed: ListingSql.selectClaimedTo(
      access.context.sql,
      p.id,
      Waiting.MAX_CLAIMED,
    ),
  };
}

export { answers, closed, openTo, prune, waiting, wrote };
