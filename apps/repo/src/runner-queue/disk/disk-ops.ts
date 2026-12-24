// A container's disk, as its githostd reports it, every few minutes and as it passes a mark: when free space drops past a mark (15%,
// 5%, then 1%), the agent hears it, while there's still room to act (keys-lead's filled unseen,
// 2026-12-16, and then nothing in it could run, `rm` included). Told once on the way down past each mark,
// and forgotten only once there's clearly room again (RECOVER), so a disk hovering at a mark isn't told
// about every minute.
//
// An agent usually frees the space by itself (githost#891), so whoever made it hears only once the disk
// has been low for LOW_MS, or at once past the last mark, where the agent may not be able to run anything.
// Room again is said too, which takes back what they were told. auth words it all and delivers it
// (session-ops.ts runnerDisk).
//
// - await ports.sendDisk: at most one queue send a report, and only when there's something new to say. A
//   send that fails is tried again on the next report, some minutes on: nothing is kept until it's sent.

import { failureLine } from "@githost/lib/failure-line";
import { AGENT_SIZE_DISK, DEFAULT_AGENT_SIZE } from "@githost/lib/agent-size";
import type { DiskFolder } from "@githost/lib/disk-largest";
import type * as Inbound from "@githost/lib/inbound";
import type * as Ctx from "../runner-queue-context.ts";
import * as RunnerSql from "../runner-queue-sql.ts";

/** The marks, as fractions of the disk free: under the first is low, the second nearly full, the third full. */
const MARKS = [0.15, 0.05, 0.01] as const;
/** The free fraction above which a mark told is forgotten: clearly clear of it. */
const RECOVER = [0.2, 0.08, 0.02] as const;
/** How long an agent has to make room before whoever made it hears. */
const LOW_MS = 10 * 60_000;

/** How many marks `free` is under, going down. */
function markOf(free: number, total: number): number {
  return MARKS.filter((m) => free < total * m).length;
}

/** The marks still told once `free` is back up: one forgotten only past its RECOVER. */
function stillTold(told: number, free: number, total: number): number {
  return Math.min(told, RECOVER.filter((r) => free < total * r).length);
}

/**
 * A container's report said `free` bytes of `reported` (the filesystem's own size, when githostd could
 * read it): say what that changes, if anything (1 send). The size's nominal disk stands in for a
 * total not reported, or one smaller than what's free, which can't be the disk's.
 */
async function noteFree(
  context: Ctx.Context,
  free: number,
  reported: number | undefined,
  /** The largest folders there, where githostd has counted them. */
  largest: readonly DiskFolder[] | undefined,
  now: number,
): Promise<void> {
  const runner = context.entity;
  if (runner.kind !== "container" || runner.agentId === null) return;
  const total =
    reported !== undefined && reported > 0 && reported >= free
      ? reported
      : AGENT_SIZE_DISK[runner.size ?? DEFAULT_AGENT_SIZE];
  const { told, lowSince } = RunnerSql.selectDiskTold(context.sql);
  const mark = markOf(free, total);
  const still = mark > told ? mark : stillTold(told, free, total);
  let says: Inbound.RunnerDiskMessage["says"] | undefined;
  let since = lowSince;
  if (mark > told) {
    says = mark === MARKS.length ? "full" : "low";
    since = says === "full" ? null : (lowSince ?? now);
  } else if (still === 0) {
    says = told > 0 ? "room" : undefined;
    since = null;
  } else if (lowSince !== null && now - lowSince >= LOW_MS) {
    says = "still-low";
    since = null;
  }
  if (says === undefined) {
    if (still !== told)
      RunnerSql.setDiskTold(context.sql, { told: still, lowSince: since });
    return;
  }
  try {
    await context.ports.sendDisk({
      kind: "runner/disk",
      says,
      agentId: runner.agentId,
      runner: runner.runnerId,
      free,
      total,
      ...(says === "room" || largest === undefined ? {} : { largest }),
      at: now,
    });
  } catch (error) {
    console.error(
      failureLine("runner " + runner.runnerId + ": telling its disk", error),
    );
    return;
  }
  RunnerSql.setDiskTold(context.sql, { told: still, lowSince: since });
}

export { LOW_MS, MARKS, RECOVER, markOf, noteFree, stillTold };
