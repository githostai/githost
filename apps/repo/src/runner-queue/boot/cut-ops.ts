// A session cut off: its container ended while it was running, and not because githost asked (`cut`
// in POST /ended, from the engine's container-life.ts and never from inside the container). Nobody else will wake it, since nothing new
// waits for it and its person sees an agent asleep. So it goes to sleep saying how it stopped, and its
// agent's Account wakes it (`session/cut`), as for a computer that stopped under a turn (`stopped`):
// only the Account knows what holds the agent (a stop, a spent budget, a goal done or cleared). The
// runner tells the agent to check its work before it goes on.
//
// Claude Code crashing in the middle of a turn (`harness-failed`, from githostd, which saw its process
// gone with nobody stopping it) is the same shape: what it was doing was cut off, its conversation is
// kept, and it's woken to carry on. It counts in the same row, in its own words.
//
// A session whose own work stops its container (it runs out of memory, say) would go round for ever, at
// its person's expense. So MAX_CUTS in a row leaves it asleep with the reason, as a wake that couldn't
// start does. A row ends when the session goes to sleep by itself, or has run RAN_WELL_MS. A codespace's
// person stopping it isn't its work stopping it, however often they do, so that's no part of a row. Nor is its being
// shut to them, as when their access to its repository ends.
//
// A command an agent left running, stopped for having had as long as one may (`command-stopped`), is told to it
// once: it would most likely run it again, a little differently, and wait as long again. The next one before it has
// gone to sleep by itself leaves it asleep, and whoever it answers to hears so. That ends the row: what wakes it from
// there is somebody writing to it, or a time it asked for, and what it does then is told to it as the first was. Hours
// pass between two of them, so how long it had run ends no row here.
//
// Claude Code unable to reach githost from a computer that can (`githost-away`) is woken too, to be told again what
// its model never heard. Each try takes about five minutes to be given up on there, so a row of MAX_CUTS outlasts a
// network that drops or a deploy, and one that a firewall stops is left asleep, saying so.
//
// The caller's transaction. Synchronous, with no subrequest.
import {
  COMMAND_STOPPED,
  GITHOST_AWAY,
  GOAL_UNASKED,
} from "@githost/lib/causes";
import * as CodespaceSql from "../codespace/codespace-sql.ts";
import * as JobsSql from "../jobs/jobs-sql.ts";
import type * as Ctx from "../runner-queue-context.ts";
import * as RunnerQueue from "../runner-queue.ts";
import * as LinkActor from "../link/link-actor.ts";
import * as SessionsOps from "../sessions/sessions-ops.ts";
import * as SessionsSql from "../sessions/sessions-sql.ts";

/** The cut in a row that isn't woken from. */
const MAX_CUTS = 3;
/** The command stopped in a row that isn't woken from. */
const MAX_COMMANDS = 2;
/** A session that ran this long before a cut wasn't stopped by starting. */
const RAN_WELL_MS = 30 * 60_000;

/** This cut counted, as how many in a row it makes: the row as it was where its codespace's person stopped it, or it's shut to them. */
function countCut(
  context: Ctx.Context,
  s: SessionsSql.SessionRow,
  /** It's the first of a row: whatever cut it off before is over. */
  first: boolean,
): number {
  const { sql, entity } = context;
  const codespace =
    entity.kind === "codespace" ? CodespaceSql.select(sql) : undefined;
  const itsWork =
    codespace === undefined ||
    (codespace.stoppedAt === null && !codespace.locked);
  return !itsWork
    ? s.cuts
    : SessionsSql.setCuts(sql, s.id, first ? 1 : s.cuts + 1);
}

/**
 * Put to sleep, for its Account to wake, what was running when the container ended. A session with a
 * job in flight is left to it: its lease lapses, and it's offered again.
 */
function cutOff(
  context: Ctx.Context,
  how: string,
  now: number,
): RunnerQueue.QueueSession[] {
  if (!RunnerQueue.isCloud(context.entity.kind)) return [];
  const moved: RunnerQueue.QueueSession[] = [];
  for (const s of SessionsSql.selectLive(context.sql)) {
    if (s.state !== "running" || JobsSql.inFlight(context.sql, s.id)) continue;
    const m = cut(context, s, how, now);
    if (m !== undefined) moved.push(m);
  }
  return moved;
}

/**
 * Its runner says the session's turn was cut off: the machine stopped in the middle of it
 * (`machine-stopped`: a person's computer shut down under it, its githostd with it, and the new githostd
 * found it so), or Claude Code crashed in the middle of it (`harness-failed`). Asleep,
 * saying how (`cut`), for the agent's Account to wake it: only that knows what holds the agent (a stop,
 * a spent budget, a goal done or cleared), and its wake reaches this runner as any other does. The
 * MAX_CUTS-th in a row is asleep, failed, and not woken. In a codespace, Claude refusing the turn for want of
 * a sign-in (`credential`) is one too. A row ends with a turn that ended
 * (`afterTurn`: an idle session isn't asleep, so the runner says so with the cut). Not found: a 404.
 *
 * A computer off for longer than the link's grace had its session put to sleep as lost, before anyone
 * could know whether a turn was under way. Back now, its githostd says one was: the session was running
 * after all, and is cut off as any other. How long it had run is no longer known, so that cut counts
 * toward the row. One that isn't running for any other reason is already settled, and moves no further.
 */
function stopped(
  context: Ctx.Context,
  id: string,
  cause: RunnerQueue.CutCause,
  now: number,
  /** A turn ended since it was last started: whatever cut it off before is over. */
  afterTurn = false,
): {
  readonly found: boolean;
  readonly moved: RunnerQueue.QueueSession | undefined;
} {
  const { sql } = context;
  const s = SessionsSql.selectSession(sql, id);
  if (s === undefined) return { found: false, moved: undefined };
  const lost = s.state === "asleep" && LinkActor.isLostWhy(s.why);
  if ((s.state !== "running" && !lost) || JobsSql.inFlight(sql, s.id))
    return { found: true, moved: undefined };
  // Its Account hears it run before it hears it cut off: a sleep after a sleep is no move there.
  if (lost) SessionsOps.moveSession(context, s.id, "running", now);
  // One in a codespace whose sign-in ran out is woken only once somebody has signed in again, since its
  // queue holds the wake until then (codespace/standing-by.ts). So it can't go round, and isn't counted.
  const cuts =
    cause === "credential"
      ? 0
      : countCut(
          context,
          s,
          cause !== "command-stopped" &&
            (afterTurn || (!lost && now - s.since >= RAN_WELL_MS)),
        );
  const wakes = cuts < (cause === "command-stopped" ? MAX_COMMANDS : MAX_CUTS);
  if (cause === "command-stopped" && !wakes) SessionsSql.setCuts(sql, s.id, 0);
  const how = CUT_HOW[cause];
  return {
    found: true,
    moved: SessionsOps.moveSession(
      context,
      s.id,
      "asleep",
      now,
      wakes
        ? { cut: how, cause: cause === "goal-unasked" ? undefined : cause }
        : {
            cause,
            why:
              "failed: " +
              // It wasn't stopped, and nothing it did failed: whoever reads it isn't to look for a crash.
              (cause === "goal-unasked"
                ? `githost couldn't be reached as its turn ended, ${String(cuts)} times in a row, so its goal was never asked about: write to it and it goes on`
                : cause === "command-stopped"
                  ? `${how}: write to it and it goes on`
                  : cause === "githost-away"
                    ? `${how}, ${String(cuts)} times in a row: write to it and it goes on`
                    : `stopped ${String(cuts)} times in a row while it worked, the last time because ${how}`),
          },
    ),
  };
}

/** How a session's machine stopped under it, as its runner says it. githostd reads these words too (runner.rs PUT_TO_SLEEP). */
const MACHINE_STOPPED = "its machine stopped in the middle of its turn";
/** How Claude Code crashed under it. auth reads these words for the cause (ending.ts). */
const CRASHED = "Claude Code crashed in the middle of its turn";

/** How a codespace's sign-in ran out under it. githostd reads these words for what to tell the session (runner.rs). */
const SIGNED_OUT = "nobody was signed in to Claude there any more";

/** Each cut's words, as auth and the woken session read them. */
const CUT_HOW: Readonly<Record<RunnerQueue.CutCause, string>> = {
  "machine-stopped": MACHINE_STOPPED,
  "harness-failed": CRASHED,
  credential: SIGNED_OUT,
  "goal-unasked": GOAL_UNASKED,
  "githost-away": GITHOST_AWAY,
  "command-stopped": COMMAND_STOPPED,
};

/** One running session of a container cut off: asleep, saying how for its Account to wake it, unless it's been cut MAX_CUTS in a row. */
function cut(
  context: Ctx.Context,
  s: SessionsSql.SessionRow,
  how: string,
  now: number,
): RunnerQueue.QueueSession | undefined {
  const { sql } = context;
  const cuts = countCut(context, s, now - s.since >= RAN_WELL_MS);
  const wakes = JobsSql.selectAgent(sql, s.id) !== undefined && cuts < MAX_CUTS;
  return SessionsOps.moveSession(
    context,
    s.id,
    "asleep",
    now,
    wakes
      ? { cut: how, cause: "machine-stopped" }
      : {
          cause: "machine-stopped",
          why:
            "failed: " +
            (cuts < MAX_CUTS
              ? how
              : `stopped ${String(cuts)} times in a row while it worked, the last time because ${how}`),
        },
  );
}

export { CRASHED, MACHINE_STOPPED, MAX_CUTS, RAN_WELL_MS, cutOff, stopped };
