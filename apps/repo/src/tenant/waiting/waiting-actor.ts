// The waiting aspect's queued work: an agent that's gone (retired, revoked or deleted) answers to nobody, so what it
// asked for is over (githost#873). Its home has a row for each ask still open, in whoever's keys, and ends them there
// a few at a time; a row goes only once its ask has.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as Codespaces from "../../codespaces/codespaces.ts";
import * as KeysClient from "../../keys/keys-client.ts";
import type * as Keys from "../../keys/keys.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import type * as Tenant from "../tenant.ts";
import type * as Waiting from "./waiting.ts";
import * as WaitingSql from "./waiting-sql.ts";

/** Asks ended a message. */
const PAGE = 5;

interface AskerGoneMessage {
  readonly type: "waiting/asker-gone";
  readonly agentId: number;
  /** Its account was deleted: nothing brings it back, whatever its standing last said. */
  readonly deleted: boolean;
}

const waitingPolicies: Queue.Policies<AskerGoneMessage> = {
  "waiting/asker-gone": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Queued as an agent ends: lost, people would go on being asked for a key by an agent that's gone. A call that fails throws once the rest of its page is done, its row stays, and the drain tries it again.",
    cost: PAGE,
    rows: { read: 25, written: 15 },
  },
};

/** In the write that ends the agent, or that hears of an ask by one that has ended. Nothing where it asked for none. */
function askerGone(sql: SqlStorage, agentId: number, deleted = false): void {
  if (WaitingSql.selectOpen(sql, agentId, 1).length === 0) return;
  QueueSql.enqueue<AskerGoneMessage>(
    sql,
    { type: "waiting/asker-gone", agentId, deleted },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** What the agent's home hears of an ask. One that comes after the agent has ended is over too. */
function setKey(context: Tenant.Context, key: Waiting.Key): void {
  const { sql, storage } = context;
  storage.transactionSync(() => {
    WaitingSql.setKey(sql, key);
    if (
      key.on !== null &&
      ReachSql.selectStanding(sql, key.agentId)?.state === "ended"
    )
      askerGone(sql, key.agentId);
  });
}

/** `r12.3` or `a5.3`: whose keys, and the ask's id there. */
function partsOf(ask: string): { home: Keys.Home; id: number } | undefined {
  const dot = ask.lastIndexOf(".");
  const scope = Codespaces.scopeOf(ask.slice(0, dot));
  const id = Number(ask.slice(dot + 1));
  if (scope === undefined || !Number.isSafeInteger(id)) return undefined;
  return {
    id,
    home:
      scope.kind === "repository"
        ? { repoId: scope.repoId }
        : { accountId: scope.accountId },
  };
}

/** One ask ended where it's kept. Keys that aren't there, or that say it's another agent's, have nothing to end. */
async function endAsk(
  context: Tenant.Context,
  agentId: number,
  ask: string,
): Promise<void> {
  const parts = partsOf(ask);
  if (parts !== undefined)
    try {
      await KeysClient.askerGone(
        {
          KeysDomain: context.env.KeysDomain,
          token: await mintRepoSeal(context.env.SERVICE_KEYS, {
            sub: { kind: "service", purpose: "keys", for: agentId },
            rid: crypto.randomUUID(),
          }),
        },
        parts.home,
        parts.id,
      );
    } catch (error) {
      if (!(
        error instanceof HttpError &&
        (error.status === 404 || error.status === 410)
      ))
        throw error;
    }
  WaitingSql.setKey(context.sql, { agentId, ask, on: null });
}

async function receiveWaitingMessage(
  { context }: Queue.ReceiveAccess<Tenant.Context>,
  { agentId, deleted }: AskerGoneMessage,
): Promise<void> {
  const { sql } = context;
  // Restored before its turn came: it may still want them.
  if (!deleted && ReachSql.selectStanding(sql, agentId)?.state !== "ended")
    return;
  const page = WaitingSql.selectOpen(sql, agentId, PAGE);
  const done = await Promise.allSettled(
    page.map((ask) => endAsk(context, agentId, ask)),
  );
  const failed = done.find((d) => d.status === "rejected");
  if (failed !== undefined) throw failed.reason;
  if (page.length === PAGE) askerGone(sql, agentId, deleted);
}

export type { AskerGoneMessage as Message };
export {
  PAGE,
  askerGone,
  waitingPolicies as policies,
  receiveWaitingMessage as receive,
  setKey,
};
