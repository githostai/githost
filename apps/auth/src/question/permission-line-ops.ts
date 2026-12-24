// What a person's Inbox holds of the steps their agent asked for and went on without (githost/githost#918): one line an
// agent, about the oldest step nobody has answered. It's on their Home as soon as it's asked, and tells nobody. Once the
// agent has done what it could without it, their phone rings, once until none is left. It closes by itself when each is
// answered or over. The title shows on a locked screen, so it says what kind of step it is, and the step goes beside it.
//
// How the line should stand is kept in the same step as what it's about, and the queue holds only the person: `send`
// reads the row as it runs, so a try that comes late can't bring old news (question-notice-ops.ts does the same).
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
import type * as Permission from "./permission.ts";
import * as PermissionSql from "./permission-sql.ts";
import * as QuestionNoticeOps from "./question-notice-ops.ts";

/** The most of a step their Inbox keeps, in characters. The agent's page shows all of it. */
const STEP_MOST = 300;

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

/**
 * The command, or the file, address or search it's about, cut to what an Inbox keeps. None for a server's tool: what
 * it's given says nothing without the tool, which the line names beside it.
 */
function stepOf(q: Pick<Permission.Val, "tool" | "input">): string {
  const { kind, path, shown } = askedTool(q.tool, q.input);
  if (kind === "server") return "";
  const whole = path ?? shown[0]?.text ?? "";
  return whole.length > STEP_MOST
    ? whole.slice(0, STEP_MOST).toWellFormed() + "…"
    : whole;
}

/**
 * How the line is to stand: `unheld` are the steps nobody has answered, the oldest first. In the caller's transaction
 * (QuestionOps.settle).
 */
function look(
  context: Account.Context,
  live: Session.Val | undefined,
  unheld: readonly Permission.Val[],
  now: number,
): void {
  const { sql } = context;
  const [oldest] = unheld;
  const person =
    oldest === undefined ? undefined : QuestionNoticeOps.itsPerson(context);
  const lines = PermissionSql.selectLines(sql);
  const set = (line: Permission.Line, was: Permission.Line | undefined) => {
    if (was !== undefined && was.ask === line.ask && was.waits === line.waits)
      return;
    PermissionSql.setLine(sql, {
      ...line,
      at: Math.max(now, (was?.at ?? 0) + 1),
    });
    QueueSql.ensure(
      sql,
      { type: "question/line", person: line.person },
      { priority: Queue.PRIORITY_FOREGROUND, scheduled: Date.now() },
    );
  };
  // None is left, or the agent answers to somebody else now.
  for (const was of lines)
    if (was.person !== person)
      set({ ...was, ask: null, waits: false, rung: false, sent: false }, was);
  if (oldest === undefined || person === undefined) return;
  const was = lines.find((l) => l.person === person);
  set(
    {
      person,
      at: now,
      ask: oldest.id,
      waits: now >= QuestionNoticeOps.tellAt(oldest) && atRest(context, live),
      rung: was?.rung ?? false,
      sent: false,
    },
    was,
  );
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
  const kept =
    line.ask === null ? undefined : PermissionSql.select(sql, line.ask);
  const q = kept?.endedAt === null ? kept : undefined;
  const rings = q !== undefined && line.waits && !line.rung;
  // Where the line has moved on meanwhile, that has a message of its own; but their phone has rung, and the next step
  // doesn't ring again.
  const done = (heard: boolean): void => {
    const after = lineNow();
    if (after === undefined) return;
    const rung = after.rung || (heard && rings && after.ask !== null);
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
            q === undefined
              ? agent.login + " needs no answer from you any more"
              : agent.login +
                " asks to " +
                QuestionNoticeOps.kindOfStep(q.tool),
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
            wants: q === undefined ? "" : askedTool(q.tool, null).wants,
            step: q === undefined ? "" : stepOf(q),
            waits: q !== undefined && line.waits ? "1" : "0",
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
    console.error("question/line: " + (refused ? "refused" : "failed"), error);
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
