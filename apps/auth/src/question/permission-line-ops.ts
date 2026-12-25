// What a person's Inbox holds of what their agent asks them: one line an agent, on their Home. It's about the oldest
// question that Claude Code stands still for (githost/githost#841), once that has stood a while, and their phone rings.
// With none of those, it's about the oldest that the agent went on without: a step (githost/githost#918), there as soon as
// it's asked, or what its session fell asleep on and can still be answered (githost/githost#1004). Once the agent has done
// what it could without an answer, their phone rings for that, unless it has rung since the line began. The line closes
// by itself when each is answered or over. Its title shows on a locked screen, so it says what kind of step it is, and the
// step goes beside it.
//
// How the line should stand is kept in the same step as what it's about, and the queue holds only the person: `send`
// reads the row as it runs, so a try that comes late can't bring old news.
import { failureLine } from "@githost/lib/failure-line";
import { askedTool } from "@githost/lib/asked-tool";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "@githost/repo/inbox";
import type * as Account from "../account/account.ts";
import { agentPage } from "../account/names.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as Session from "../session/session.ts";
import * as SessionSql from "../session/session-sql.ts";
import { signService } from "../sign.ts";
import * as StopSql from "../stop/stop-sql.ts";
import * as LateOps from "./late-ops.ts";
import * as Permission from "./permission.ts";
import * as PermissionSql from "./permission-sql.ts";
import * as Question from "./question.ts";
import * as QuestionNoticeOps from "./question-notice-ops.ts";
import * as QuestionOps from "./question-ops.ts";
import * as QuestionSql from "./question-sql.ts";

const { WAITS } = Permission;

/** The `waits` facet, for each. */
const SAID_WAITS = ["0", "1", "held"] as const;

/** The most of a step their Inbox keeps, in characters. The agent's page shows all of it. */
const STEP_MOST = 300;
/** The most of what the agent says it's for: its page has all of it. */
const WHY_MOST = 160;

/** Whose Inbox is to hear. */
interface Send {
  readonly person: number;
  /** Failures before this try. */
  readonly attempt?: number | undefined;
}

/** Whether the agent has ended its turn and rests, asleep and between sessions too. */
const atRest = (
  context: Account.Context,
  live: Session.Val | undefined,
): boolean =>
  live === undefined ||
  live.state === "asleep" ||
  (live.state === "running" &&
    (SessionSql.selectState(context.sql, live.accountId)?.restingSince ??
      null) !== null);

/** What's asked of them, a step or a question. */
type Asked = Pick<Question.Val, "id" | "tool" | "input" | "digest" | "askedAt">;

/** What the agent has open, each the oldest first. */
interface OpenNow {
  /** No plugin has an answer to these yet, and Claude Code stands still for each, however long that has been. */
  readonly waiting: readonly Question.Val[];
  /** Its session fell asleep on these, and they can still be answered. */
  readonly late: readonly Question.Val[];
  /** Steps it went on without, that nobody has answered. */
  readonly unheld: readonly Permission.Val[];
}

/**
 * The first of its questions, or the command, or the file, address or search it's about, cut to what an Inbox keeps. None
 * for a server's tool: what it's given says nothing without the tool, which the line names beside it. Nor for what can't
 * be read here.
 */
function stepOf(q: Pick<Asked, "tool" | "input">): string {
  const { asks, kind, path, shown } = askedTool(q.tool, q.input);
  if (kind === "server" || kind === "other") return "";
  const whole = asks[0]?.question ?? path ?? shown[0]?.text ?? "";
  return whole.length > STEP_MOST
    ? whole.slice(0, STEP_MOST).toWellFormed() + "…"
    : whole;
}

/** What the agent says a command is for, on one line: its own claim, and said as that. "" where it says nothing. */
function whyOf(q: Pick<Asked, "tool" | "input">): string {
  const why = (askedTool(q.tool, q.input).reason ?? "").replace(/\s+/g, " ");
  return why.length > WHY_MOST
    ? why.slice(0, WHY_MOST).toWellFormed().trimEnd() + "…"
    : why.trim();
}

/** What `person`'s line is to be about, and how much the agent waits for it; undefined for nothing. */
function aboutNow(
  context: Account.Context,
  live: Session.Val | undefined,
  person: number,
  { waiting, late, unheld }: OpenNow,
  was: Permission.Line | undefined,
  now: number,
): { readonly q: Asked; readonly waits: Permission.Waits } | undefined {
  if (
    live !== undefined &&
    waiting.length > 0 &&
    QuestionNoticeOps.hearerOf(context, live) === person
  ) {
    // Somebody who has just answered needs no telling. Not taken in time, it's looked at again.
    const theirs = waiting.filter(
      (q) => Question.stateOf(q, now) !== "sending",
    );
    // Told of one already, the next is there at once; and so is the one the line is about, asked again in its window.
    const told = was?.waits === WAITS.held;
    const q =
      theirs.find(
        (o) =>
          told ||
          o.digest === was?.digest ||
          now >= QuestionNoticeOps.tellAt(o),
      ) ?? (told ? waiting.find((o) => o.id === was.ask) : undefined);
    if (q !== undefined) return { q, waits: WAITS.held };
  }
  // A late one only to whoever may answer it: the person whose computer it was, or its organization's. While they have the
  // line, it's there at once.
  const its = LateOps.oldestFor(context, late, person);
  const past =
    its !== undefined &&
    ((was?.ask ?? null) !== null || now >= QuestionNoticeOps.tellAt(its))
      ? its
      : undefined;
  const [step] = unheld;
  const q: Asked | undefined =
    past === undefined || (step !== undefined && step.askedAt < past.askedAt)
      ? step
      : past;
  if (q === undefined) return undefined;
  return {
    q,
    waits:
      now >= QuestionNoticeOps.tellAt(q) && atRest(context, live)
        ? WAITS.stopped
        : WAITS.goesOn,
  };
}

/** How the line is to stand, in the caller's transaction (QuestionOps.settle). */
function look(
  context: Account.Context,
  live: Session.Val | undefined,
  open: OpenNow,
  now: number,
): void {
  const { sql } = context;
  const rang = QuestionNoticeOps.endOld(context);
  // Nobody is told of it, or rung for it, while the agent is stopped: a yes is refused until it's started again. Then the
  // line is back for what still stands, and rings anew, since only now can it be allowed.
  const any =
    open.waiting.length + open.late.length + open.unheld.length > 0 &&
    StopSql.selectMark(sql, context.entity.accountId) === undefined;
  const person = any ? QuestionNoticeOps.itsPerson(context) : undefined;
  const lines = PermissionSql.selectLines(sql);
  const was = lines.find((l) => l.person === person);
  const about =
    person === undefined
      ? undefined
      : aboutNow(context, live, person, open, was, now);
  const set = (line: Omit<Permission.Line, "at" | "sent">) => {
    const old = lines.find((l) => l.person === line.person);
    if (old?.ask === line.ask && old.waits === line.waits) return;
    PermissionSql.setLine(sql, {
      ...line,
      at: Math.max(now, (old?.at ?? 0) + 1),
      sent: false,
    });
    QueueSql.ensure(
      sql,
      { type: "question/line", person: line.person },
      { priority: Queue.PRIORITY_FOREGROUND, scheduled: Date.now() },
    );
  };
  // None is left, or the agent answers to somebody else now.
  for (const l of lines)
    if (about === undefined || l.person !== person)
      set({
        person: l.person,
        ask: null,
        digest: null,
        waits: WAITS.goesOn,
        rung: WAITS.goesOn,
      });
  if (about === undefined || person === undefined) return;
  const { q, waits } = about;
  const before =
    was?.rung ?? (rang.includes(person) ? WAITS.held : WAITS.goesOn);
  // What Claude Code stands still for is news to somebody whose phone rang only for what the agent goes on without: one
  // it sleeps on, too, but for that very one, asked again as its laptop comes back.
  const rung =
    waits !== WAITS.held
      ? atMost(before, WAITS.stopped)
      : before === WAITS.stopped && was?.digest === q.digest
        ? WAITS.held
        : before;
  set({ person, ask: q.id, digest: q.digest, waits, rung });
}

const atMost = (a: Permission.Waits, most: Permission.Waits) =>
  a > most ? most : a;

/** What a line is about, while it can still be answered, a step or a question; and the session it was asked in. */
function askedBy(
  context: Account.Context,
  id: string,
): { readonly q: Asked; readonly live: Session.Val | undefined } | undefined {
  const { sql } = context;
  const step = PermissionSql.select(sql, id);
  // It was asked on githost's own machine, and only that runs it, wherever the agent has gone since.
  if (step !== undefined)
    return step.endedAt === null ? { q: step, live: undefined } : undefined;
  const q = QuestionSql.select(sql, id);
  // One that's late has ended, and keeps its words.
  return q !== undefined && (q.endedAt === null || q.input !== null)
    ? { q, live: QuestionOps.liveOf(context) }
    : undefined;
}

/**
 * The question/line message: `person`'s Inbox hears how the line stands now (1). Never throws: a send that may pass
 * later queues its own successor with backoff, and one refused for good is let go.
 */
async function send(
  context: Account.Context,
  { person, attempt = 0 }: Send,
): Promise<void> {
  const { entity: agent, env, sql } = context;
  const lineNow = () =>
    PermissionSql.selectLines(sql).find((l) => l.person === person);
  const line = lineNow();
  if (agent.type !== "Bot" || line === undefined || line.sent) return;
  const asked = line.ask === null ? undefined : askedBy(context, line.ask);
  const q = asked?.q;
  const rings = q !== undefined && line.waits > line.rung;
  // Where the line has moved on meanwhile, that has a message of its own; but their phone has rung, and the next doesn't
  // ring again for as much.
  const done = (heard: boolean): void => {
    const after = lineNow();
    if (after === undefined) return;
    const heardOf =
      after.waits === WAITS.held
        ? line.waits
        : atMost(line.waits, WAITS.stopped);
    const rung =
      heard && rings && after.ask !== null && heardOf > after.rung
        ? heardOf
        : after.rung;
    if (after.at !== line.at) PermissionSql.setLine(sql, { ...after, rung });
    else if (after.ask === null) PermissionSql.deleteLine(sql, person);
    else PermissionSql.setLine(sql, { ...after, rung, sent: true });
  };
  try {
    const token = await signService({
      keys: env.SERVICE_KEYS,
      purpose: "deliver",
      aud: ["repo"],
      acting: { for: person },
      rid: crypto.randomUUID(),
    });
    await InboxClient.deliver(
      { InboxDomain: env.InboxDomain, token },
      { accountId: person },
      {
        event: "permission:" + String(agent.accountId) + ":" + String(line.at),
        repo: null,
        subject: {
          type: "PermissionAsk",
          id: String(agent.accountId),
          title:
            asked === undefined
              ? agent.login + " needs no answer from you any more"
              : agent.login +
                " " +
                QuestionNoticeOps.titleOf(context, asked.live, asked.q),
          url: agentPage(agent.login) + (q === undefined ? "" : "#question"),
        },
        reason: "permission_ask",
        involved: null,
        actor: {
          accountId: agent.accountId,
          kind: "Bot",
          ownerId: agent.ownerId,
        },
        retiredMentionId: null,
        watch: null,
        state: {
          v: line.at,
          // Once it's over, nothing of what was asked stays there either.
          now: {
            ask: q === undefined ? "0" : "1",
            // Of one that came without its words, not even the kind of step.
            wants:
              q === undefined || q.tool === ""
                ? ""
                : askedTool(q.tool, null).wants,
            step: q === undefined ? "" : stepOf(q),
            why: q === undefined ? "" : whyOf(q),
            waits: q === undefined ? "0" : SAID_WAITS[line.waits],
          },
          was: {},
        },
        look: false,
        ...(rings ? {} : { quiet: true }),
        admin: false,
        reach: null,
        at: line.at,
      },
    );
    done(true);
  } catch (error) {
    // An open line has another try whenever it changes. One that's over has none, and would stay on their Home, so only
    // an Inbox that isn't there lets that go.
    const refused =
      q === undefined
        ? error instanceof HttpError &&
          (error.status === 404 || error.status === 410)
        : SessionOps.isFinalRefusal(error);
    console.error(
      failureLine("question/line: " + (refused ? "refused" : "failed"), error),
    );
    if (refused) {
      done(false);
      return;
    }
    QueueSql.enqueue(
      sql,
      { type: "question/line", person, attempt: attempt + 1 },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + Session.listedRetryMs(attempt),
        failing: true,
      },
    );
  }
}

export type { Send };
export { look, send };
