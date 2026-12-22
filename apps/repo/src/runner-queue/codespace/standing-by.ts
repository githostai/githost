// Whether a codespace is standing by for its person's agents, and what holds its starts (githost/program#474).
//
// Its person chooses: in its terminal (`githost-runner`, and Ctrl-C), or on its page. This queue is the one
// place the choices meet, and each takes the next number. The page's press is always taken. The terminal's
// comes in a report that says the number it saw, and is taken only if that's still the number: a disk brought
// back from before a press may hold a choice its githostd never got to send. Every report's and take's
// answer has the choice as it stands, and githostd does that.
//
// While nobody is signed in to Claude there, or it isn't standing by, a start or a wake waits: it isn't
// handed, starts no container and doesn't fail for having waited. A stop or a retire is never held. What its
// person's Stop holds is held a job at a time instead (codespace-ops.ts asked). Where
// Claude Code's sandbox can't start, agents run without it, as on a laptop that has none (program#474).
//
// Apart from codespace-ops.ts, which imports the boot, since the boot and the jobs read this.
import type { CannotStart } from "@githost/lib/cannot-start";
import type { CodespaceShut } from "@githost/lib/codespace-shut";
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

/**
 * What stops every agent from starting on a computer now, as its githost-runner last said (githost#639); null
 * for a codespace, whose own reasons hold it (`heldBy`), and an agent's container.
 */
const cannotStart = (context: Ctx.Context): CannotStart | null =>
  context.entity.kind === "local" ? context.entity.cannotStart : null;

/** Whether it's locked: nothing starts there, whoever asks, until its person starts it (1 R). */
const isLocked = (context: Ctx.Context): boolean =>
  context.entity.kind === "codespace" &&
  CodespaceSql.select(context.sql)?.locked === true;

/** Why it's locked, as a start held there says it; null: it isn't. Where its Account hasn't said, it's "locked" (1 R). */
const shutFor = (context: Ctx.Context): CodespaceShut | null =>
  isLocked(context)
    ? (CodespaceSql.select(context.sql)?.shut ?? "locked")
    : null;

/**
 * Whether the machine asked to stop as it was locked hasn't ended yet. Everything that ran there ends with it, so a
 * start meanwhile neither calls its stop off nor hands it work: it's for the machine after (1 R).
 */
const isEnding = (context: Ctx.Context): boolean =>
  context.entity.kind === "codespace" &&
  CodespaceSql.select(context.sql)?.ending === true;

const isHeld = (context: Ctx.Context): boolean =>
  heldBy(context).length > 0 || isLocked(context) || isEnding(context);

/**
 * Whether its githostd is still setting it up: its repository, then its devcontainer.json's commands. githostd takes
 * no start until that's over, a setup that failed included (1 R).
 */
const isSettingUp = (context: Ctx.Context): boolean => {
  if (context.entity.kind !== "codespace") return false;
  const state = CodespaceSql.select(context.sql)?.setup?.state;
  return state === "cloning" || state === "running";
};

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
  if (chose.on && isLocked(context)) return false;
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

export {
  cannotStart,
  choose,
  heldBy,
  isEnding,
  isHeld,
  isLocked,
  isSettingUp,
  press,
  shutFor,
  standing,
};
