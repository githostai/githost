// What the person who may answer hears when a question of their agent's has stood for a while (githost/githost#841):
// one notice an agent, to their phone too, until none of its questions is open. Once the one it was about is over while
// another waits, its line is about the oldest of those, and nothing rings again. It says what kind of step the agent
// wants to take and never the command, since a locked screen shows it, and nothing in it is the agent's words. A question
// of the agent's own is the exception (githost/githost#948): somebody decides from its words whether to open it now.
//
// Whom to tell is kept in the same step as what it's about, and the queue holds only the person: `tell` reads what's
// kept as it runs, so a send tried again can't bring old news (owed-ops.ts does the same, for what went wrong).
import { askedTool, type AskedQuestion } from "@githost/lib/asked-tool";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import { agentPage } from "../account/names.ts";
import * as Machine from "../machine/machine.ts";
import * as MachineSql from "../machine/machine-sql.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as Session from "../session/session.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as TellingOps from "../session/telling-ops.ts";
import type * as Permission from "./permission.ts";
import * as Question from "./question.ts";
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

/** A question of its own, for a locked screen: "It asks: Which database? (and 2 more)". */
function askTitle(asks: readonly AskedQuestion[]): string | undefined {
  const line = asks[0]?.question.replace(/\s+/g, " ").trim();
  if (line === undefined) return undefined;
  return (
    "It asks: " +
    (line.length > TITLE_MOST
      ? line.slice(0, TITLE_MOST).toWellFormed().trimEnd() + "…"
      : line) +
    (asks.length > 1 ? " (and " + String(asks.length - 1) + " more)" : "")
  );
}

/** One that waits for its answer: one Claude Code stands still for, or one nothing holds (permission.ts). */
type Waiting = Pick<Question.Val, "tool" | "input" | "askedAt"> & {
  readonly held: boolean;
};

const DONE_WITHOUT = ", and has done what it could without it";
/** Whether a notice is about one nothing holds, by its title. */
const goneOn = (title: string): boolean =>
  title.startsWith("It asks to ") && title.endsWith(DONE_WITHOUT);

/**
 * What it wants, for a locked screen: "It wants to run a command on studio", or of one nothing holds "It asks to run a
 * command, and has done what it could without it".
 */
function titleOf(
  context: Account.Context,
  live: Session.Val | undefined,
  q: Waiting,
): string {
  const asks = askTitle(askedTool(q.tool, q.input).asks);
  if (asks !== undefined) return asks;
  const at =
    live !== undefined && Machine.onMachine(live.runner)
      ? MachineSql.selectSessionMachine(context.sql, live.accountId, live.id)
          ?.name
      : undefined;
  const on = at === undefined ? "" : " on " + at;
  // Not even whether it's for a tool came (Question.untold).
  if (q.tool === "") return "It's asking something" + on;
  const { kind, wants } = askedTool(q.tool, null);
  // A tool's own name, or its server's, isn't for a locked screen.
  const named =
    kind === "server" || (kind === "other" && q.tool !== "ExitPlanMode");
  const what = named ? "use a tool" : wants;
  if (!q.held) return "It asks to " + what + DONE_WITHOUT;
  return "It wants to " + what + on;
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

/** When a question nobody has answered is to be told of, if it still stands. */
const tellAt = (q: Pick<Question.Val, "askedAt">): number =>
  q.askedAt + Question.TELL_AFTER_MS;

/** Whom to tell. */
interface Tell {
  readonly person: number;
  /** The notice's `at` where it says anew what a line already sent says, so their phone doesn't ring for it. */
  readonly again?: number | undefined;
  /** Failures before this try. */
  readonly attempt?: number | undefined;
}

function queueTell(context: Account.Context, told: Tell): void {
  QueueSql.ensure(
    context.sql,
    { type: "question/tell", ...told },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: Date.now() },
  );
}

/** Its line has other words from `now`; their phone has rung, and doesn't again. */
function sayAnew(
  context: Account.Context,
  notice: Question.Notice,
  now: number,
): void {
  QuestionSql.setNotice(context.sql, { ...notice, at: now, sent: true });
  queueTell(context, { person: notice.person, again: now });
}

/**
 * Who is to be told, as the agent's questions stand now: `waiting` are those no plugin has an answer to, `late` those
 * its session fell asleep on that can still be answered, and `unheld` those nothing holds that nobody has answered,
 * each the oldest first. In the caller's transaction (QuestionOps.settle).
 */
function look(
  context: Account.Context,
  live: Session.Val | undefined,
  {
    waiting,
    late,
    unheld,
  }: {
    readonly waiting: readonly Question.Val[];
    readonly late: readonly Question.Val[];
    readonly unheld: readonly Permission.Val[];
  },
  now: number,
): void {
  const { sql } = context;
  const here =
    live === undefined || waiting.length === 0
      ? undefined
      : hearerOf(context, live);
  // One nothing holds was asked on githost's machine, wherever the agent is now. It can wait while the agent is at
  // other work: they're told once the agent has ended its turn, and it then stands until it's answered.
  const resting = unheld.length > 0 && atRest(context, live);
  const before = QuestionSql.selectNotices(sql).filter((n) => !n.over);
  const stands = resting || before.some((n) => goneOn(n.title)) ? unheld : [];
  const its = here ?? itsPerson(context);
  // Told of only to whoever may answer it: the person whose computer it was, or its organization's.
  const past = late.filter(
    (q) =>
      its !== undefined &&
      (q.whose === its || q.whose === context.entity.ownerId),
  );
  const person = here ?? (stands.length + past.length === 0 ? undefined : its);
  // Somebody who has just answered needs no telling. Not taken in time, it's looked at again.
  const standing: readonly (Waiting & { readonly sending: boolean })[] = [
    ...(here === undefined ? [] : waiting).map((q) => ({
      ...q,
      held: true,
      sending: Question.stateOf(q, now) === "sending",
    })),
    ...[...past, ...stands].map((q) => ({ ...q, held: false, sending: false })),
  ].toSorted((a, b) => a.askedAt - b.askedAt);
  const theirs = standing.filter((q) => !q.sending);
  const due = (q: (typeof theirs)[number]): boolean => now >= tellAt(q);
  let told = false;
  for (const n of before) {
    if (n.person === person) {
      // They've heard of one the agent went on without, and now it stands still for another: that's news.
      if (goneOn(n.title) && theirs.some((q) => q.held && due(q))) continue;
      told = true;
      const [oldest] = theirs;
      if (
        oldest === undefined ||
        standing.some((q) => titleOf(context, live, q) === n.title)
      )
        continue;
      const title = titleOf(context, live, oldest);
      // Before their phone has rung, the ring says the new words, or `tell` sends them after it.
      if (n.sent) sayAnew(context, { ...n, title }, now);
      else QuestionSql.setNotice(sql, { ...n, title });
      continue;
    }
    QuestionSql.setNotice(sql, { ...n, over: true });
    queueTell(context, { person: n.person });
  }
  if (told || person === undefined) return;
  const first = theirs.find((q) => q.held && due(q)) ?? theirs.find(due);
  if (first === undefined) return;
  QuestionSql.setNotice(sql, {
    person,
    at: now,
    title: titleOf(context, live, first),
    sent: false,
    over: false,
  });
  queueTell(context, { person });
}

/**
 * The question/tell message: tell `person` how it stands now (1). Never throws: a send that may pass later queues its
 * own successor with backoff, and one refused for good is let go.
 */
async function tell(
  context: Account.Context,
  { person, again, attempt = 0 }: Tell,
): Promise<void> {
  const { entity: agent, sql } = context;
  const notice = QuestionSql.selectNotices(sql).find(
    (n) => n.person === person,
  );
  if (agent.type !== "Bot" || notice === undefined) return;
  // Saying it anew is of one that has been sent; a later word, or its end, has a message of its own.
  if (again === undefined ? notice.sent && !notice.over : again !== notice.at)
    return;
  if (again !== undefined && notice.over) return;
  const deliver = (
    title: string,
    kind: string,
    at: number,
    how: TellingOps.How,
  ): Promise<void> =>
    TellingOps.deliverAbout(
      { context, rid: crypto.randomUUID() },
      agent,
      person,
      // The question itself while there is one: on a phone the page's header fills most of the first screen.
      {
        title,
        url: agentPage(agent.login) + (notice.over ? "" : "#question"),
      },
      kind,
      at,
      { incident: "question:" + String(agent.accountId) },
      notice.at,
      how,
    );
  // A newer one kept meanwhile stands, and has a message of its own.
  const done = (): void => {
    const kept = QuestionSql.selectNotices(sql).find(
      (n) =>
        n.person === person && n.at === notice.at && n.over === notice.over,
    );
    if (kept === undefined) return;
    if (notice.over) QuestionSql.deleteNotice(sql, person);
    else if (kept.title === notice.title)
      QuestionSql.setNotice(sql, { ...kept, sent: true });
    else sayAnew(context, kept, Date.now());
  };
  try {
    // Settled whether or not its send was heard to arrive: where there's no line, this makes none.
    await (notice.over
      ? deliver(
          agent.login +
            (goneOn(notice.title)
              ? " needs no answer from you any more"
              : " isn't waiting for you any more"),
          "question-over",
          Date.now(),
          { settled: true },
        )
      : deliver(
          notice.title,
          "question",
          notice.at,
          again !== undefined
            ? {}
            : {
                push:
                  agent.login +
                  (goneOn(notice.title)
                    ? " has a question for you"
                    : " is waiting for you"),
              },
        ));
    done();
  } catch (error) {
    const refused = SessionOps.isFinalRefusal(error);
    console.error("question/tell: " + (refused ? "refused" : "failed"), error);
    if (refused) {
      done();
      return;
    }
    QueueSql.enqueue(
      sql,
      {
        type: "question/tell",
        person,
        ...(again === undefined ? {} : { again }),
        attempt: attempt + 1,
      },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + Session.listedRetryMs(attempt),
        failing: true,
      },
    );
  }
}

export type { Tell };
export { look, tell, tellAt };
