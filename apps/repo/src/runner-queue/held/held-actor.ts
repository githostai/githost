// The held aspect's messages: `held/sweep`, which holds or releases every queued start once what holds
// the runner changed (held-ops.ts), and `held/send`, which tells a page of held starts' agents how each stands now
// (held-ops.ts), in one sendBatch to githost-session-moved, as `runner/held` moves. auth's consumer
// records each as an ask of the runner's person on the agent's Account, or clears it (setMachineAsk).
//
// `held/limit` asks the owner's Tenant whether a limit for the month keeps a sleeping codespace from starting, where a
// start is held there for its person (githost#163). Refused, the Tenant tells it when that lifts (limit/limit-ops.ts).
//
// Must not be lost: an ask never cleared keeps saying a start waits on its person after it ran. The
// rows stay until a send resolves, and are marked told only as they were read, so a change meanwhile is
// sent again. A failed send queues the next try at backoff; the Account takes a repeat as no change.
//
// Interleaving
// - await admitMinutes: the machine may come up, which ends what's asked, and the limit may be lifted, whose word is
//   newer than the answer: `lifts` says so.
// - await sendMachine: a hold that changes meanwhile queues a sweep of its own, whose word is newer.
// - await sendHelds: requests run meanwhile and may change a reason; told() marks only the rows still
//   as they were sent, and queues the next page if any is left.
import { failureLine } from "@githost/lib/failure-line";
import * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import * as CodespaceSql from "../codespace/codespace-sql.ts";
import { standing } from "../codespace/standing-by.ts";
import * as JobsSql from "../jobs/jobs-sql.ts";
import * as HeldOps from "./held-ops.ts";
import * as HeldSql from "./held-sql.ts";

interface HeldSendMessage {
  readonly type: "held/send";
}

/** What holds the runner's starts changed: every queued start held for it, or released (held-ops.ts sweep). */
interface HeldSweepMessage {
  readonly type: "held/sweep";
}

/** A start is held in a sleeping codespace for its person: does a limit keep it asleep whatever they do? */
interface HeldLimitMessage {
  readonly type: "held/limit";
}

type HeldMessage = HeldSendMessage | HeldSweepMessage | HeldLimitMessage;

/** Moves per send: one sendBatch takes at most 100 messages, and each of these is small. */
const SEND_BATCH = 100;
const RETRY_MS = 30_000;

/** How the runner is named to its person: its address, and what it shows. */
function runnerOf(context: Ctx.Context): Inbound.RunnerHeldAsk["runner"] {
  const { name, kind } = context.entity;
  const displayName =
    kind === "codespace"
      ? (CodespaceSql.select(context.sql)?.displayName ?? name)
      : name;
  return { name, displayName };
}

function moveOf(
  context: Ctx.Context,
  held: HeldSql.Untold,
): Inbound.RunnerHeldMessage {
  const { runnerId, ownerId, kind } = context.entity;
  return {
    kind: "runner/held",
    agentId: held.agentId,
    runner: runnerId,
    ask:
      held.reason === null
        ? null
        : {
            account: ownerId,
            on: kind === "codespace" ? "codespace" : "computer",
            reason: held.reason,
            runner: runnerOf(context),
            at: held.at,
            ...(held.reason === "offline" &&
            JobsSql.isLasting(context.sql, held.job)
              ? { lasts: true as const }
              : {}),
          },
  };
}

/**
 * A codespace's person's Account is told whom their Stop holds there, or stopping agents there cut off, for its row in their list: all of it
 * each time, the newest standing. Queued again if it can't be sent.
 */
async function tellPerson(context: Ctx.Context): Promise<void> {
  const { ownerId, runnerId, kind } = context.entity;
  if (kind !== "codespace") return;
  const held = [
    ...JobsSql.selectHeldStarts(context.sql),
    // "Stop agents here" cut these off: they go on once agents may work there again.
    ...(standing(context)?.on === false
      ? JobsSql.selectCutWakes(context.sql)
      : []),
  ];
  const now = Date.now();
  try {
    await context.ports.sendMachine({
      kind: "runner/codespace-held",
      ownerId,
      runner: runnerId,
      held: {
        count: held.length,
        names: held.slice(0, Inbound.HELD_NAMES).map((h) => h.login),
      },
      at: now,
    });
  } catch (error) {
    console.error(
      failureLine("runner " + runnerId + ": telling whom it holds", error),
    );
    QueueSql.ensure<HeldSweepMessage>(
      context.sql,
      { type: "held/sweep" },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: now + RETRY_MS,
        failing: true,
      },
    );
  }
}

async function receiveHeldMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: HeldMessage,
): Promise<void> {
  const { context } = access;
  if (message.type === "held/sweep") {
    context.storage.transactionSync(() => {
      HeldOps.sweep(context, Date.now());
    });
    await tellPerson(context);
    return;
  }
  if (message.type === "held/limit") {
    const { ownerId, runnerId } = context.entity;
    const { lifts } = context.held;
    const refused = await context.ports.admitMinutes(ownerId, runnerId);
    context.storage.transactionSync(() => {
      HeldOps.answered(context, refused !== null, lifts, Date.now());
    });
    return;
  }
  const page = HeldSql.selectUntold(context.sql, SEND_BATCH);
  if (page.length === 0) return;
  try {
    await context.ports.sendHelds(page.map((held) => moveOf(context, held)));
  } catch (error) {
    console.error(
      failureLine(
        "runner " + context.entity.runnerId + ": telling held starts",
        error,
      ),
    );
    QueueSql.ensure<HeldSendMessage>(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Date.now() + RETRY_MS,
      failing: true,
    });
    return;
  }
  context.storage.transactionSync(() => {
    HeldSql.told(context.sql, page);
    if (HeldSql.anyUntold(context.sql))
      QueueSql.ensure<HeldSendMessage>(context.sql, message, {
        priority: Queue.PRIORITY_BACKGROUND,
      });
  });
}

const heldPolicies: Queue.Policies<HeldMessage> = {
  "held/sweep": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A runner whose hold changed and never swept tells its waiting starts' agents nothing, or never clears them.",
    // A codespace's person, whom their Stop holds there.
    cost: 1,
    // Every open job read (MAX_OPEN_JOBS, 1,000) and each held or released: a held row read and up to
    // two written for each, 2,000 read and 2,000 written, and a fifth more.
    rows: { read: 2400, written: 2400 },
  },
  "held/limit": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A start in a sleeping codespace that no limit lets start would go on asking its person to sign in there. Queued since what's asked is another object's. The port answers and never throws: no answer is no limit.",
    // Its owner's Tenant: may it start?
    cost: 1,
    // What was answered, and the hold as it then stands.
    rows: { read: 20, written: 10 },
  },
  "held/send": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A start told as held on its person, and never told it ran, goes on saying it waits on them.",
    cost: 1,
    // A page of 100 held starts read through held_untold, and each marked told or deleted (2 W),
    // plus the codespace's row once a move, or a computer's job, for whether a person asked for it (2 with its
    // index): 400 read and 200 written, and a fifth more.
    rows: { read: 480, written: 240 },
  },
};

export type { HeldMessage as Message };
export { heldPolicies as policies, receiveHeldMessage as receive };
