// Whether a codespace is standing by for its person's agents, and what holds its starts (githost/program#474).
//
// Its person chooses: in its terminal (`githost-runner`, and Ctrl-C), or on its page. This queue is the one
// place the choices meet, and each takes the next number. The page's press is always taken. The terminal's
// comes in a report that says the number it saw, and is taken only if that's still the number: a disk brought
// back from before a press may hold a choice its githostd never got to send. Every report's and take's
// answer has the choice as it stands, and githostd does that.
//
// While nobody is signed in to Claude there, or it isn't standing by, a start or a wake waits: it isn't
// handed, starts no container and doesn't fail for having waited. So does what was under way when its person
// stopped it (codespace-ops.ts stopping), or their Stop would undo itself. A stop or a retire is never held. Where
// Claude Code's sandbox can't start, agents run without it, as on a laptop that has none (program#474).
//
// Apart from codespace-ops.ts, which imports the boot, since the boot and the jobs read this.
import type * as Ctx from "../runner-queue-context.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import * as CodespaceSql from "./codespace-sql.ts";

/** What holds a codespace's starts now, every reason that does; none for any other runner (1 R). */
function heldBy(context: Ctx.Context): readonly RunnerQueue.Wait[] {
  if (context.entity.kind !== "codespace") return [];
  const row = CodespaceSql.select(context.sql);
  return [
    // Not said yet is held too: its githostd says as it first comes up.
    ...(row?.signedIn === true ? [] : (["sign-in"] as const)),
    ...(row?.standingBy === true ? [] : (["not-standing-by"] as const)),
  ];
}

/** Whether its person stopped it, and nothing since has undone that (1 R). */
const isStopped = (context: Ctx.Context): boolean =>
  context.entity.kind === "codespace" &&
  (CodespaceSql.select(context.sql)?.stoppedAt ?? null) !== null;

const isHeld = (context: Ctx.Context): boolean =>
  heldBy(context).length > 0 || isStopped(context);

/** The choice as it stands, as its githostd is told it; undefined for any other runner (1 R). */
function standing(context: Ctx.Context): RunnerQueue.StandingBy | undefined {
  if (context.entity.kind !== "codespace") return undefined;
  const row = CodespaceSql.select(context.sql);
  return row === undefined
    ? undefined
    : { on: row.standingBy, choice: row.choice };
}

/** A choice made in its terminal: taken if it's the next after the one it saw. Whether it was (1 R, 1 W). */
function choose(
  context: Ctx.Context,
  chose: NonNullable<RunnerQueue.Report["standing_by"]>,
): boolean {
  const now = standing(context);
  if (now === undefined || chose.saw !== now.choice || chose.on === now.on)
    return false;
  CodespaceSql.setStanding(context.sql, {
    on: chose.on,
    choice: now.choice + 1,
  });
  return true;
}

/**
 * Its page's: the person's record of it, taken when it's newer than this queue's (one made again for the
 * same codespace, or restored, has none), then what they pressed: always the next, even when it says what
 * stands already, so a stop made before it can't come after.
 */
function press(
  context: Ctx.Context,
  known: RunnerQueue.StandingBy,
  pressed: boolean | undefined,
): void {
  const now = standing(context);
  if (now === undefined) return;
  const newest = known.choice > now.choice ? known : now;
  const next =
    pressed === undefined ? newest : { on: pressed, choice: newest.choice + 1 };
  if (next.choice !== now.choice) CodespaceSql.setStanding(context.sql, next);
}

export { choose, heldBy, isHeld, press, standing };
