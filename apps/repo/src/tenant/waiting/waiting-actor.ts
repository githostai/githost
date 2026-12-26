// The waiting aspect's queued work: an agent that's gone (retired, revoked or deleted) answers to nobody, so what it
// asked for is over (githost#873). Its home has a row for each ask still open, in whoever's keys, and ends them there
// a few at a time; a row goes only once its ask has. So is each question it asked a person on an issue (githost#886),
// which every Tenant whose repositories it was asked in ends in that person's Inbox.
//
// And nobody hears from an agent that has retired, so each agent that asked it something is told (githost#878). The
// message is from the retired agent, as what githost says of an agent's goal is from that agent: so whoever asked wakes
// for it, and waits for that answer no more, by the same rule as for any that's written back (auth's takeAnswers).
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId, namedByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { askInMessage, askShown } from "@githost/lib/question";
import * as Codespaces from "../../codespaces/codespaces.ts";
import * as InboxClient from "../../inbox/inbox-client.ts";
import type * as Inbox from "../../inbox/inbox.ts";
import * as KeysClient from "../../keys/keys-client.ts";
import type * as Keys from "../../keys/keys.ts";
import { agentPage } from "../../provenance/session.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as ListingSql from "../listing/listing-sql.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import { within } from "../reach/within.ts";
import * as TimelineSql from "../timeline/timeline-sql.ts";
import type * as Tenant from "../tenant.ts";
import type * as Waiting from "./waiting.ts";
import * as WaitingSql from "./waiting-sql.ts";

/** Asks and questions ended a message. */
const PAGE = 5;
/** Questions a person closed, ended a message. */
const CLOSE_PAGE = 4;
/** Agents that need a retired one, read a message. */
const WAITERS_PAGE = 20;

interface AskerGoneMessage {
  readonly type: "waiting/asker-gone";
  readonly agentId: number;
  /** Retired, or its account was deleted: nothing brings it back, whatever its standing last said. */
  readonly deleted: boolean;
}

/** An agent has retired: whoever asked it something is to be told, a page at a time. */
interface AskedGoneMessage {
  readonly type: "waiting/asked-gone";
  readonly agentId: number;
  /** Who retired it, who knows; null: nobody did. */
  readonly by: number | null;
  readonly after: number;
}

/** `to` asked `agentId` something, and it has retired. */
interface UnansweredMessage {
  readonly type: "waiting/unanswered";
  /** The message's own id, so one sent twice lands once. */
  readonly id: string;
  readonly to: number;
  readonly agentId: number;
  readonly at: number;
}

/** A person closed what agents asked them (`POST /waiting/closed`): each question ended, and its agent told, a page at a time. */
interface CloseMessage extends Waiting.Closed {
  readonly type: "waiting/close";
  readonly personId: number;
  /** When they closed it: what's asked since stands. */
  readonly at: number;
}

type WaitingMessage =
  | AskerGoneMessage
  | AskedGoneMessage
  | UnansweredMessage
  | CloseMessage;

const waitingPolicies: Queue.Policies<WaitingMessage> = {
  "waiting/asked-gone": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Queued as an agent retires, where another needs it: lost, one that asked it something waits for an answer nobody will give. Queued so the retirement's write stays a few rows however many asked. It makes no call: each telling is queued with this page's end.",
    cost: 0,
    rows: { read: 50, written: 70 },
  },
  "waiting/unanswered": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "The only word an agent gets that whoever it asked has retired: lost, it waits for them. A call that fails throws, and the drain tries it again; the Inbox keeps one per event.",
    cost: 1,
    rows: { read: 5, written: 3 },
  },
  "waiting/close": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "The only word an agent gets that its person won't answer: lost, it waits, and their pages go on asking them. A call that fails throws, and the drain tries it again: the Inbox keeps one telling per question, and a question ends only once its agent is told.",
    // The names, and for each agent its Inbox and the person's.
    cost: 1 + 2 * CLOSE_PAGE,
    rows: { read: 40, written: 20 },
  },
  "waiting/asker-gone": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Queued as an agent ends: lost, people would go on being asked for a key, or for an answer, by an agent that's gone. A call that fails throws once the rest of its page is done, its row stays, and the drain tries it again.",
    cost: PAGE,
    rows: { read: 40, written: 20 },
  },
};

/** In the write that ends the agent, or that hears of an ask by one that has ended. Nothing where it asked for none. */
function askerGone(sql: SqlStorage, agentId: number, deleted = false): void {
  if (
    WaitingSql.selectOpen(sql, agentId, 1).length === 0 &&
    WaitingSql.selectQuestionsOf(sql, agentId, 1).length === 0
  )
    return;
  QueueSql.enqueue<AskerGoneMessage>(
    sql,
    { type: "waiting/asker-gone", agentId, deleted },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** In the write that retires the agent `agentId`, by `by`. Nothing where no other needs it. */
function askedGone(sql: SqlStorage, agentId: number, by: number | null): void {
  if (ListingSql.selectWaitersOn(sql, agentId, 0, 1).length === 0) return;
  QueueSql.enqueue<AskedGoneMessage>(
    sql,
    { type: "waiting/asked-gone", agentId, by, after: 0 },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * In the write that hears `asker` asks `asked`: asked since that one retired, as a turn that ended while it was
 * being retired does. What it asked before then is askedGone's. Call it before the row has the ask, so an ask heard
 * again says nothing more.
 */
function askedOne(
  sql: SqlStorage,
  asker: number,
  asked: number,
  askedAt: number,
): void {
  if (!isAgentId(asked)) return;
  const retiredAt = DirectorySql.selectRetiredAt(sql, asked);
  if (retiredAt === null || askedAt <= retiredAt) return;
  const held = ListingSql.selectAsk(sql, asker);
  if (held?.asks === asked && held.at === askedAt) return;
  queueUnanswered(sql, asker, asked, Math.max(Date.now(), askedAt));
}

/** `at` is when it's said, never when the agent retired: only what's written since an ask ends it (takeAnswers). */
function queueUnanswered(
  sql: SqlStorage,
  to: number,
  agentId: number,
  at: number,
): void {
  QueueSql.enqueue<UnansweredMessage>(
    sql,
    {
      type: "waiting/unanswered",
      id: crypto.randomUUID().replaceAll("-", ""),
      to,
      agentId,
      at,
    },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** waiting/asked-gone: one page of those that need it, and a telling queued for each that asked it something. */
function tellAskers(
  { sql, storage }: Tenant.Context,
  { agentId, by, after }: AskedGoneMessage,
): void {
  storage.transactionSync(() => {
    const page = ListingSql.selectWaitersOn(sql, agentId, after, WAITERS_PAGE);
    for (const w of page)
      // Whoever retired it knows, and its turn's end says what it waits on now.
      if (w.asks === agentId && w.accountId !== by)
        queueUnanswered(sql, w.accountId, agentId, Date.now());
    const last = page.at(-1);
    if (last !== undefined && page.length === WAITERS_PAGE)
      QueueSql.enqueue<AskedGoneMessage>(
        sql,
        { type: "waiting/asked-gone", agentId, by, after: last.accountId },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
}

/** waiting/unanswered: into the Inbox of the one that asked (1). */
async function tellUnanswered(
  context: Tenant.Context,
  { id, to, agentId, at }: UnansweredMessage,
): Promise<void> {
  const login = DirectorySql.selectAccount(context.sql, agentId)?.login;
  // Deleted since, and nothing left to name.
  if (login === undefined) return;
  const text =
    login +
    " was retired before it answered you. If it hadn't read your question, that may have gone to whoever is above it.";
  await tell(context, to, {
    event: "unanswered:" + id,
    id,
    text,
    url: agentPage(login),
    actor: {
      accountId: agentId,
      kind: "Bot",
      ownerId: context.entity.tenantId,
    },
    at,
  });
}

/** A message into the Inbox of the agent `to` (1): one that's gone needs none. */
async function tell(
  context: Tenant.Context,
  to: number,
  said: {
    /** Told again under the same one, it's kept once. */
    readonly event: string;
    readonly id: string;
    readonly text: string;
    readonly url: string;
    readonly actor: Inbox.ActorRef;
    /** The one question of its own that this is about, asked in a message. */
    readonly answers?: string | undefined;
    /** Its person closed what it asked, and wrote nothing. */
    readonly closed?: true | undefined;
    readonly at: number;
  },
): Promise<void> {
  const { event, id, text, url, actor, answers, closed, at } = said;
  try {
    await within(
      InboxClient.deliver(
        {
          InboxDomain: context.env.InboxDomain,
          token: await mintRepoSeal(context.env.SERVICE_KEYS, {
            sub: { kind: "service", purpose: "deliver", for: to },
            rid: crypto.randomUUID(),
          }),
        },
        { accountId: to },
        {
          event,
          repo: null,
          subject: {
            type: "Message",
            id,
            title: text,
            url,
            ...(answers === undefined ? {} : { answers }),
            ...(closed === undefined ? {} : { closed }),
          },
          reason: "message",
          involved: null,
          actor,
          retiredMentionId: null,
          watch: null,
          state: { v: at, now: { message: text }, was: { message: "" } },
          look: false,
          admin: false,
          at,
        },
      ),
    );
  } catch (error) {
    if (!(
      error instanceof HttpError &&
      (error.status === 404 || error.status === 410)
    ))
      throw error;
  }
}

/** `POST /waiting/closed`, for the person `personId`. */
function closeQuestions(
  { sql }: Tenant.Context,
  personId: number,
  closed: Waiting.Closed,
  now: number,
): void {
  // Which question is settled as they press, so whatever has ended or been asked by the time this runs, no other is closed.
  // A page that doesn't say which may show another than the oldest, so with several open nothing is closed.
  const open =
    closed.on === null && closed.asker !== null && closed.message === undefined
      ? WaitingSql.selectQuestionsTo(sql, closed.asker, personId, 2)
      : [];
  const message =
    closed.message ?? (open.length === 1 ? open[0]?.id : undefined);
  if (closed.on === null && message === undefined) return;
  QueueSql.enqueue<CloseMessage>(
    sql,
    { type: "waiting/close", personId, at: now, ...closed, message },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
}

/** As much of a message as its question is looked for in: all of it (Inbox MAX_MESSAGE). */
const MAX_ASKED = 16_384;

/**
 * What an agent reads of a question its person closed: that's no answer, and never a yes. One asked in a message has no
 * link to it, and the agent may have asked several, so it's quoted (githost#955).
 */
const closedWords = (
  person: string,
  where: string,
  quote: string | undefined,
): string =>
  person +
  " closed your question " +
  where +
  (quote === undefined ? "" : ", “" + quote + "”,") +
  " without an answer. If you needed a yes, you don't have one. Otherwise, go on with your best guess.";

/** waiting/close: each agent is told before its question ends, so one that fails is tried again whole. */
async function close(
  context: Tenant.Context,
  message: CloseMessage,
): Promise<void> {
  const { sql, entity } = context;
  const { personId, asker, on, at } = message;
  // Answered, taken back or closed since they pressed: nothing is left to close (githost#955).
  const question =
    on === null &&
    asker !== null &&
    message.message !== undefined &&
    WaitingSql.isOpen(sql, asker, personId, message.message)
      ? message.message
      : null;
  const askers =
    on === null
      ? asker !== null && question !== null
        ? [{ askerId: asker, at }]
        : []
      : WaitingSql.selectAskers(
          sql,
          { ...on, accountId: personId },
          asker,
          at,
          CLOSE_PAGE,
        );
  if (askers.length === 0) return;
  const asked =
    question === null || asker === null
      ? undefined
      : TimelineSql.selectSent(sql, asker, question, MAX_ASKED)?.text;
  const names = await namedByIds(context.directory, [
    personId,
    entity.tenantId,
  ]);
  const person = names.accounts.get(personId)?.login;
  const owner = names.accounts.get(entity.tenantId)?.login;
  const repo =
    on === null ? undefined : DirectorySql.selectRepo(sql, on.repoId)?.name;
  const issue =
    on === null || owner === undefined || repo === undefined
      ? undefined
      : { path: owner + "/" + repo, number: String(on.number) };
  const where =
    on === null
      ? "in a message"
      : issue === undefined
        ? "in a comment"
        : "on " + issue.path + "#" + issue.number;
  for (const a of askers) {
    // One question's telling, whichever try sends it.
    const id = [
      "closed",
      on === null ? "m" : String(on.repoId) + "-" + String(on.number),
      String(a.askerId),
      String(personId),
      question ?? String(a.at),
    ].join("-");
    await tell(context, a.askerId, {
      event: id,
      id,
      text: closedWords(
        person ?? "The person you asked",
        where,
        asked === undefined ? undefined : askShown(askInMessage(asked)),
      ),
      url:
        issue === undefined
          ? "/" + (person ?? "")
          : "/" + issue.path + "/issues/" + issue.number,
      actor: { accountId: personId, kind: "User", ownerId: null },
      answers: question ?? undefined,
      closed: true,
      at,
    });
    if (on === null) {
      if (question !== null) {
        WaitingSql.endMessage(sql, a.askerId, question);
        ListingSql.asksMoved(sql, a.askerId, Date.now());
      }
    } else
      await endQuestion(
        context,
        a.askerId,
        {
          ...on,
          accountId: personId,
          others: WaitingSql.selectAskers(
            sql,
            { ...on, accountId: personId },
            null,
            Number.MAX_SAFE_INTEGER,
            2,
          ).some((o) => o.askerId !== a.askerId)
            ? 1
            : 0,
        },
        at,
        true,
      );
  }
  if (on !== null && askers.length === CLOSE_PAGE)
    QueueSql.enqueue<CloseMessage>(sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
    });
}

/** What the agent's home hears of an ask. One that comes after the agent has ended is over too. */
function setKey(context: Tenant.Context, key: Waiting.Key): void {
  const { sql, storage } = context;
  storage.transactionSync(() => {
    WaitingSql.setKey(sql, key);
    if (
      key.on !== null &&
      ReachSql.selectStanding(sql, key.agentId)?.state === "ended"
    )
      askerGone(sql, key.agentId);
  });
}

/** `r12.3` or `a5.3`: whose keys, and the ask's id there. */
function partsOf(ask: string): { home: Keys.Home; id: number } | undefined {
  const dot = ask.lastIndexOf(".");
  const scope = Codespaces.scopeOf(ask.slice(0, dot));
  const id = Number(ask.slice(dot + 1));
  if (scope === undefined || !Number.isSafeInteger(id)) return undefined;
  return {
    id,
    home:
      scope.kind === "repository"
        ? { repoId: scope.repoId }
        : { accountId: scope.accountId },
  };
}

/** One ask ended where it's kept. Keys that aren't there, or that say it's another agent's, have nothing to end. */
async function endAsk(
  context: Tenant.Context,
  agentId: number,
  ask: string,
): Promise<void> {
  const parts = partsOf(ask);
  if (parts !== undefined)
    try {
      await KeysClient.askerGone(
        {
          KeysDomain: context.env.KeysDomain,
          token: await mintRepoSeal(context.env.SERVICE_KEYS, {
            sub: { kind: "service", purpose: "keys", for: agentId },
            rid: crypto.randomUUID(),
          }),
        },
        parts.home,
        parts.id,
      );
    } catch (error) {
      if (!(
        error instanceof HttpError &&
        (error.status === 404 || error.status === 410)
      ))
        throw error;
    }
  WaitingSql.setKey(context.sql, { agentId, ask, on: null });
}

/**
 * One question over, where the person it was asked reads it. `closed`: by that person, who has read it, so nothing the
 * agent wrote to them there by then is left as news, which would keep the question on their Home (githost#886).
 */
async function endQuestion(
  context: Tenant.Context,
  agentId: number,
  q: ReturnType<typeof WaitingSql.selectQuestionsOf>[number],
  at: number = Date.now(),
  closed?: true,
): Promise<void> {
  // Their Inbox holds an issue's newest question alone, so while another agent waits for them there, the line stands.
  if (!isAgentId(q.accountId) && q.others === 0)
    try {
      await within(
        InboxClient.judged(
          {
            InboxDomain: context.env.InboxDomain,
            token: await mintRepoSeal(context.env.SERVICE_KEYS, {
              sub: { kind: "service", purpose: "deliver", for: q.accountId },
              rid: crypto.randomUUID(),
            }),
          },
          { accountId: q.accountId },
          {
            repoId: q.repoId,
            number: q.number,
            from: agentId,
            at,
            done: false,
            gone: true,
            closed,
          },
        ),
      );
    } catch (error) {
      if (!(
        error instanceof HttpError &&
        (error.status === 404 || error.status === 410)
      ))
        throw error;
    }
  WaitingSql.endQuestion(context.sql, agentId, q);
}

async function receiveWaitingMessage(
  { context }: Queue.ReceiveAccess<Tenant.Context>,
  message: WaitingMessage,
): Promise<void> {
  if (message.type === "waiting/asked-gone")
    return tellAskers(context, message);
  if (message.type === "waiting/unanswered")
    return tellUnanswered(context, message);
  if (message.type === "waiting/close") return close(context, message);
  const { agentId, deleted } = message;
  const { sql } = context;
  // Restored before its turn came: it may still want them.
  if (!deleted && ReachSql.selectStanding(sql, agentId)?.state !== "ended")
    return;
  const page = WaitingSql.selectOpen(sql, agentId, PAGE);
  const questions = WaitingSql.selectQuestionsOf(
    sql,
    agentId,
    PAGE - page.length,
  );
  const done = await Promise.allSettled([
    ...page.map((ask) => endAsk(context, agentId, ask)),
    ...questions.map((q) => endQuestion(context, agentId, q)),
  ]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed !== undefined) throw failed.reason;
  if (page.length + questions.length === PAGE) askerGone(sql, agentId, deleted);
}

export type { WaitingMessage as Message };
export {
  PAGE,
  askedGone,
  askedOne,
  askerGone,
  closeQuestions,
  waitingPolicies as policies,
  receiveWaitingMessage as receive,
  setKey,
};
