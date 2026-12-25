// A container's machine, which is its agent's codespace (docs/contributing/runners.md): its state told to the
// agent's Account on a transition, and never again while nothing changes.
//
// What says what it is: the boot's ask (`Starting`, or `Queued` while it has no place to run in), a githostd's report (`Available`, or what it says
// itself), and the engine's word that the container is gone (`Shutdown`, or `Failed` when nobody asked
// it to end). The runner row keeps what was last told, held in memory as `context.entity`, so a report
// that changes nothing reads and writes nothing for it.
//
// - await ports.sendMachine: one queue send, only on a transition. It's recorded once it's sent. One
//   that fails is recorded and queued as `machine/tell`, retried with backoff: the Account orders by
//   `at`, so one arriving after a newer transition changes nothing.
//
// Interleaving: requests run during the send. The caller's next word is compared with what's recorded,
// so two sends of one transition can cross; the second changes nothing at the Account.
import { failureLine } from "@githost/lib/failure-line";
import type * as Inbound from "@githost/lib/inbound";
import type { MachineCrash } from "@githost/lib/machine-crash";
import type { MachineSetup } from "@githost/lib/machine-setup";
import type { MachineState } from "@githost/lib/machine-state";
import type { AgentFolders } from "@githost/lib/agent-folders";
import type { MachineUnpushed } from "@githost/lib/machine-unpushed";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as BootSql from "./boot/boot-sql.ts";
import * as CodespaceSql from "./codespace/codespace-sql.ts";
import * as StandingBy from "./codespace/standing-by.ts";
import type * as Ctx from "./runner-queue-context.ts";
import type * as RunnerQueue from "./runner-queue.ts";
import * as RunnerSql from "./runner-queue-sql.ts";

interface MachineMessage {
  readonly type: "machine/tell";
  readonly told: Inbound.RunnerMachineMessage | Inbound.RunnerCodespaceMessage;
  readonly attempt: number;
}

const FIRST_MS = 2_000;
const MAX_MS = 10 * 60_000;

const retryIn = (attempt: number): number =>
  Math.min(MAX_MS, FIRST_MS * 2 ** attempt);

/** The machine is `state` as of `now`: told and kept if that's a transition. Never throws. */
async function noteMachine(
  context: Ctx.Context,
  state: MachineState,
  idleMinutes: number | null,
  now: number,
): Promise<void> {
  const { machineState, machineIdleMinutes } = context.entity;
  if (state === machineState && idleMinutes === machineIdleMinutes) return;
  await tell(context, state, idleMinutes, now, null);
}

/** What's told of it: to its agent's Account, or its codespace's person's; undefined for a computer. */
function messageOf(
  context: Ctx.Context,
  state: MachineState,
  idleMinutes: number | null,
  at: number,
  why: string | null,
  crash: MachineCrash | undefined,
): MachineMessage["told"] | undefined {
  const { kind, agentId, ownerId, runnerId } = context.entity;
  if (kind === "codespace") {
    const row = CodespaceSql.select(context.sql);
    return {
      kind: "runner/codespace",
      ownerId,
      runner: runnerId,
      state,
      why: state === "Failed" ? why : null,
      limited:
        isDown(state) && isPast(BootSql.selectLimitedAt(context.sql), at),
      signedIn: row?.signedIn ?? null,
      setup: row?.setup ?? null,
      unpushed: row?.unpushed ?? null,
      folders: CodespaceSql.selectFolders(context.sql),
      ...(crash === undefined ? {} : { crash }),
      standing: StandingBy.standing(context) ?? { on: false, choice: 0 },
      at,
    };
  }
  if (kind !== "container" || agentId === null) return undefined;
  return {
    kind: "runner/machine",
    agentId,
    runner: runnerId,
    state,
    idleMinutes,
    at,
  };
}

const isPast = (limitedAt: number | null, now: number): boolean =>
  limitedAt !== null && limitedAt <= now;

/** Told and kept, whether or not it's a transition. Never throws. */
async function tell(
  context: Ctx.Context,
  state: MachineState,
  idleMinutes: number | null,
  now: number,
  why: string | null,
  crash?: MachineCrash,
): Promise<void> {
  const { runnerId } = context.entity;
  const told = messageOf(context, state, idleMinutes, now, why, crash);
  if (told === undefined) return;
  let sent = true;
  try {
    await context.ports.sendMachine(told);
  } catch (error) {
    console.error(
      failureLine("runner " + runnerId + ": telling its machine", error),
    );
    sent = false;
  }
  context.storage.transactionSync(() => {
    const entity = RunnerSql.setMachine(context.sql, state, idleMinutes);
    if (context.entity.kind === "codespace" && isDown(state)) {
      CodespaceSql.setEnded(context.sql);
      CodespaceSql.setUp(context.sql, null);
    }
    if (entity !== undefined)
      context.entity = {
        ...context.entity,
        machineState: entity.machineState,
        machineIdleMinutes: entity.machineIdleMinutes,
      };
    if (!sent)
      QueueSql.enqueue<MachineMessage>(
        context.sql,
        { type: "machine/tell", told, attempt: 0 },
        {
          priority: Queue.PRIORITY_BACKGROUND,
          scheduled: now + retryIn(0),
          failing: true,
        },
      );
  });
}

/** Its container was asked up: Starting, unless it's up already. */
async function noteAsked(context: Ctx.Context, now: number): Promise<void> {
  if (context.entity.machineState === "Available") return;
  await noteMachine(
    context,
    "Starting",
    context.entity.machineIdleMinutes,
    now,
  );
}

/**
 * Their start called off the stop before its machine went down: it's up, and its githostd, which never stopped,
 * may not say so for minutes.
 */
async function noteStays(context: Ctx.Context, now: number): Promise<void> {
  await noteMachine(
    context,
    "Available",
    context.entity.machineIdleMinutes,
    now,
  );
}

/**
 * Its person asked for it up, and it is: said again, as their Account says it's waiting from that press on,
 * and an older word of its being up changes nothing there.
 */
async function noteStillUp(context: Ctx.Context, now: number): Promise<void> {
  const { machineState, machineIdleMinutes } = context.entity;
  if (machineState === "Available")
    await tell(context, machineState, machineIdleMinutes, now, null);
}

/**
 * It's asked for, and waits for a place among its owner's agents running at once. One that's up, or going
 * down, says so itself: it can be up without a place, its lease having lapsed.
 */
async function noteQueued(context: Ctx.Context, now: number): Promise<void> {
  const { machineState } = context.entity;
  if (machineState === "Available" || machineState === "ShuttingDown") return;
  await noteMachine(context, "Queued", context.entity.machineIdleMinutes, now);
}

/** Whether no container is up: gone, or not started yet. Until it's asked up, no report counts. */
const isDown = (state: MachineState | null): boolean =>
  state === "Shutdown" || state === "Failed" || state === "Queued";

/**
 * Whether nothing can be running in its machine: it never started, it ended as it was asked to, or it waits
 * for a place. Not one that failed: what didn't come up in time may be up all the same.
 */
const isOff = ({ entity }: Ctx.Context): boolean =>
  entity.machineState === null ||
  entity.machineState === "Shutdown" ||
  entity.machineState === "Queued";

/**
 * Whether its githostd is up and stays up, so what's asked of it is done there (1 R). A codespace its person
 * stopped is on its way down, whatever a report of its own says meanwhile.
 */
const isUp = (context: Ctx.Context): boolean =>
  context.entity.machineState === "Available" &&
  (CodespaceSql.select(context.sql)?.stoppedAt ?? null) === null;

/**
 * Whether it's a codespace that's asleep, going to sleep, or didn't come up. A retire waits there for its next
 * start, however long that is: nobody's machine is brought up, or paid for, because they retired an agent.
 */
const isResting = ({ entity }: Ctx.Context): boolean =>
  entity.kind === "codespace" &&
  (entity.machineState === "ShuttingDown" ||
    entity.machineState === null ||
    isDown(entity.machineState));

/**
 * Its githostd reported: what it says of its machine, or that it's up. Once its container is gone
 * (Shutdown or Failed), or while the next waits for a place (Queued), no report counts until it's asked up again (noteAsked, the only way a
 * container starts): a gone githostd's last report can reach here after the engine's word that it's
 * gone, and a retried one later still, and neither may bring it back (githostd-edge on #471).
 * Answers whether a codespace's standing by or its sign-in changed, so what it held may go.
 */
async function noteReport(
  context: Ctx.Context,
  report: RunnerQueue.Report,
  now: number,
  /** Its report changed whether it's standing by, which goes with this. */
  chose = false,
): Promise<boolean> {
  const { machineState } = context.entity;
  if (machineState !== null && isDown(machineState)) {
    // Its choice was taken all the same: the number says whether it's old, not when it came.
    if (chose)
      await tell(
        context,
        machineState,
        context.entity.machineIdleMinutes,
        now,
        null,
      );
    return chose;
  }
  const said = report.machine?.state ?? "Available";
  const state =
    said === "Available" && isStopping(context) ? "ShuttingDown" : said;
  const idleMinutes = report.machine?.idle_timeout_minutes ?? null;
  // One message says all of it: the Account takes the newest by `at`, so a second at the same moment is dropped.
  const signedIn = signedInMoved(context, report.claude_signed_in);
  const setUp = setupMoved(context, report.setup);
  const unpushed = unpushedMoved(context, report.unpushed);
  const folders = foldersMoved(context, report.agent_folders);
  const moved = signedIn || setUp || unpushed || folders || chose;
  if (moved) await tell(context, state, idleMinutes, now, null);
  else await noteMachine(context, state, idleMinutes, now);
  return moved;
}

/** Whether a codespace's report changed whether Claude Code is signed in there; kept if so (1 R, 1 W). */
function signedInMoved(
  context: Ctx.Context,
  signedIn: boolean | undefined,
): boolean {
  if (context.entity.kind !== "codespace" || signedIn === undefined)
    return false;
  if (CodespaceSql.select(context.sql)?.signedIn === signedIn) return false;
  CodespaceSql.setSignedIn(context.sql, signedIn);
  return true;
}

/** Whether a codespace's report changed how its setup stands; kept if so (1 R, 1 W). */
function setupMoved(
  context: Ctx.Context,
  setup: MachineSetup | undefined,
): boolean {
  if (context.entity.kind !== "codespace" || setup === undefined) return false;
  const kept = CodespaceSql.select(context.sql)?.setup ?? null;
  if (JSON.stringify(kept) === JSON.stringify(setup)) return false;
  CodespaceSql.setSetup(context.sql, setup);
  return true;
}

/**
 * A codespace's person stops it: its githostd goes on answering while its disk is saved, and says it's up, which isn't
 * so to them. In the caller's transaction (1 W): their Account knows, as it asked.
 */
function noteStopping(context: Ctx.Context): void {
  const { machineState, machineIdleMinutes } = context.entity;
  if (machineState !== "Available") return;
  context.entity =
    RunnerSql.setMachine(context.sql, "ShuttingDown", machineIdleMinutes) ??
    context.entity;
}

/** Whether it's still going down for that, and they haven't asked for it back since (1 R). */
function isStopping(context: Ctx.Context): boolean {
  if (context.entity.machineState !== "ShuttingDown") return false;
  const row = CodespaceSql.select(context.sql);
  return row !== undefined && row.stoppedAt !== null && row.wantedAt === null;
}

/** Whether a codespace's report changed what's known of its unpushed work; kept if so (1 R, 1 W). */
function unpushedMoved(
  context: Ctx.Context,
  unpushed: MachineUnpushed | null | undefined,
): boolean {
  if (context.entity.kind !== "codespace" || unpushed === undefined)
    return false;
  const kept = CodespaceSql.select(context.sql)?.unpushed ?? null;
  if (JSON.stringify(kept) === JSON.stringify(unpushed)) return false;
  CodespaceSql.setUnpushed(context.sql, unpushed);
  return true;
}

/** Whether a codespace's report says anew what agents' folders hold there; kept if so (1 R, 1 W). */
function foldersMoved(
  context: Ctx.Context,
  folders: AgentFolders | undefined,
): boolean {
  if (context.entity.kind !== "codespace" || folders === undefined)
    return false;
  const kept = CodespaceSql.selectFolders(context.sql);
  if (JSON.stringify(kept) === JSON.stringify(folders)) return false;
  CodespaceSql.setFolders(context.sql, folders);
  return true;
}

/** Its container is gone. */
async function noteGone(
  context: Ctx.Context,
  failed: boolean,
  now: number,
): Promise<void> {
  await noteMachine(
    context,
    failed ? "Failed" : "Shutdown",
    context.entity.machineIdleMinutes,
    now,
  );
}

/**
 * Its container didn't come. Told even where the last one hadn't either: asked for since, its Account says it's on
 * its way, and would go on saying so (githost/githost#1082).
 */
async function noteFailed(
  context: Ctx.Context,
  now: number,
  why: string,
): Promise<void> {
  await tell(context, "Failed", context.entity.machineIdleMinutes, now, why);
}

/**
 * Its account's limit for the month kept it from starting: asleep, not failed. Told even where it was asleep
 * already, since its person's press has their Account saying it's on its way. One that's on its way up, up or
 * going down says so itself: the limit holds only what more would have started there.
 */
async function noteLimited(context: Ctx.Context, now: number): Promise<void> {
  const { machineState } = context.entity;
  if (machineState !== null && !isDown(machineState)) return;
  await tell(context, "Shutdown", context.entity.machineIdleMinutes, now, null);
}

/** A codespace's stopped with nobody asking. */
async function noteCrashed(
  context: Ctx.Context,
  failed: boolean,
  now: number,
  why: string | null,
  crash: MachineCrash,
): Promise<void> {
  await tell(
    context,
    failed ? "Failed" : "Shutdown",
    context.entity.machineIdleMinutes,
    now,
    why,
    crash,
  );
}

async function receiveMachineMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: MachineMessage,
): Promise<void> {
  const { context } = access;
  try {
    await context.ports.sendMachine(message.told);
  } catch (error) {
    console.error(
      failureLine(
        "runner " + context.entity.runnerId + ": telling its machine",
        error,
      ),
    );
    const attempt = message.attempt + 1;
    QueueSql.enqueue<MachineMessage>(
      context.sql,
      { ...message, attempt },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + retryIn(attempt),
        failing: true,
      },
    );
  }
}

const machinePolicies: Queue.Policies<MachineMessage> = {
  "machine/tell": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "A transition never told leaves the agent's codespace showing the wrong state until its next one. Queued only when the send itself failed.",
    cost: 1,
    // A send that fails again queues its successor (1 R, 2 W: the row and its index); one that lands writes nothing.
    rows: { read: 2, written: 2 },
  },
};

export type { MachineMessage as Message };
export {
  isDown,
  isOff,
  isResting,
  machinePolicies as policies,
  noteAsked,
  noteCrashed,
  noteFailed,
  noteGone,
  noteLimited,
  noteQueued,
  noteStopping,
  isUp,
  noteReport,
  noteStays,
  noteStillUp,
  receiveMachineMessage as receive,
};
