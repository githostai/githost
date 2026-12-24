// Who hears of a question of their agent's (githost/githost#841), when, and in which words. The line itself is in their
// Inbox (permission-line-ops.ts). It says what kind of step the agent wants to take and never the command, since a locked
// screen shows it, and nothing in it is the agent's words. A question of the agent's own is the exception
// (githost/githost#948): somebody decides from its words whether to open it now.
//
// Before the line there was a notice, one an agent. `tell` ends what's left of those, and can go once no agent has one.
import { failureLine } from "@githost/lib/failure-line";
import { askedTool, type AskedQuestion } from "@githost/lib/asked-tool";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import { agentPage } from "../account/names.ts";
import * as Machine from "../machine/machine.ts";
import * as MachineSql from "../machine/machine-sql.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as Session from "../session/session.ts";
import * as TellingOps from "../session/telling-ops.ts";
import * as Question from "./question.ts";
import * as QuestionOps from "./question-ops.ts";
import * as QuestionSql from "./question-sql.ts";

/** The person it answers to, where they may be let into its machine as things stand here. */
function itsPerson(context: Account.Context): number | undefined {
  if (context.entity.type !== "Bot") return undefined;
  const person = SessionOps.personOf(context, context.entity);
  return SessionOps.mayStillOpen(context, person) ? person : undefined;
}

/**
 * Who hears of what it asks in `live`: the person it answers to, where they may answer it as things stand here
 * (QuestionOps.requireAnswerer). Undefined where only somebody else may, or nobody: it says so on its page.
 */
function hearerOf(
  context: Account.Context,
  live: Session.Val,
): number | undefined {
  const { entity, sql } = context;
  const person = itsPerson(context);
  if (person === undefined) return undefined;
  if (live.place === "githost") return person;
  if (Machine.onMachine(live.runner))
    return MachineSql.selectSessionMachine(sql, live.accountId, live.id)
      ?.askedId === person
      ? person
      : undefined;
  // Its organization's computer is nobody's in particular.
  return live.runnerOwnerId === person || live.runnerOwnerId === entity.ownerId
    ? person
    : undefined;
}

/** The most of an agent's question a notice shows, in characters. */
const TITLE_MOST = 140;

/** A question of its own, for a locked screen: "asks: Which database? (and 2 more)". */
function askTitle(asks: readonly AskedQuestion[]): string | undefined {
  const line = asks[0]?.question.replace(/\s+/g, " ").trim();
  if (line === undefined) return undefined;
  return (
    "asks: " +
    (line.length > TITLE_MOST
      ? line.slice(0, TITLE_MOST).toWellFormed().trimEnd() + "…"
      : line) +
    (asks.length > 1 ? " (and " + String(asks.length - 1) + " more)" : "")
  );
}

/** What kind of step it is, for a locked screen: "run a command". Never a tool's own name, or its server's. */
function kindOfStep(tool: string): string {
  const { kind, wants } = askedTool(tool, null);
  const named =
    kind === "server" || (kind === "other" && tool !== "ExitPlanMode");
  return named ? "use a tool" : wants;
}

/** What the agent asks, after its name, for a locked screen: "asks to run a command on studio". */
function titleOf(
  context: Account.Context,
  live: Session.Val | undefined,
  q: Pick<Question.Val, "tool" | "input">,
): string {
  const { asks, kind } = askedTool(q.tool, q.input);
  const its = askTitle(asks);
  if (its !== undefined) return its;
  const at =
    live !== undefined && Machine.onMachine(live.runner)
      ? MachineSql.selectSessionMachine(context.sql, live.accountId, live.id)
      : undefined;
  // Told only to the person whose computer it is (hearerOf), so by the name they gave it.
  const on = at === undefined ? "" : " on " + (at.called ?? at.name);
  // Not even whether it's for a tool came (Question.untold), or its own question can't be read here.
  return q.tool === "" || kind === "question" || q.tool === "AskUserQuestion"
    ? "is asking something" + on
    : "asks to " + kindOfStep(q.tool) + on;
}

/** When a question nobody has answered is to be told of, if it still stands. */
const tellAt = (q: Pick<Question.Val, "askedAt">): number =>
  q.askedAt + Question.TELL_AFTER_MS;

/** Whose notice is over. */
interface Tell {
  readonly person: number;
  /** Failures before this try. */
  readonly attempt?: number | undefined;
}

/**
 * End the notices left from before the line, in the caller's transaction (QuestionOps.settle). Whose phone had rung for
 * one, so that the line doesn't ring for the same.
 */
function endOld(context: Account.Context): readonly number[] {
  const { sql } = context;
  const old = QuestionSql.selectNotices(sql).filter((n) => !n.over);
  for (const n of old) {
    QuestionSql.setNotice(sql, { ...n, over: true });
    QueueSql.ensure(
      sql,
      { type: "question/tell", person: n.person },
      { priority: Queue.PRIORITY_FOREGROUND, scheduled: Date.now() },
    );
  }
  return old.filter((n) => n.sent).map((n) => n.person);
}

/**
 * The question/tell message: `person`'s notice is over (1). Never throws: a send that may pass later queues its own
 * successor with backoff, and one refused for good is let go.
 */
async function tell(
  context: Account.Context,
  { person, attempt = 0 }: Tell,
): Promise<void> {
  const { entity: agent, sql } = context;
  const notice = QuestionSql.selectNotices(sql).find(
    (n) => n.person === person,
  );
  if (agent.type !== "Bot" || notice === undefined) return;
  // Kept by the release before, and not sent yet: the line says it now.
  if (!notice.over) {
    QuestionOps.lookNow(context, Date.now());
    return;
  }
  try {
    // Settled whether or not its send was heard to arrive: where there's no notice, this makes none.
    await TellingOps.deliverAbout(
      { context, rid: crypto.randomUUID() },
      agent,
      person,
      {
        title: agent.login + " isn't waiting for you any more",
        url: agentPage(agent.login),
      },
      "question-over",
      Date.now(),
      { incident: "question:" + String(agent.accountId) },
      notice.at,
      { settled: true },
    );
    QuestionSql.deleteNotice(sql, person);
  } catch (error) {
    const refused = SessionOps.isFinalRefusal(error);
    console.error(
      failureLine("question/tell: " + (refused ? "refused" : "failed"), error),
    );
    if (refused) {
      QuestionSql.deleteNotice(sql, person);
      return;
    }
    QueueSql.enqueue(
      sql,
      { type: "question/tell", person, attempt: attempt + 1 },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + Session.listedRetryMs(attempt),
        failing: true,
      },
    );
  }
}

export type { Tell };
export { endOld, hearerOf, itsPerson, tell, tellAt, titleOf };
