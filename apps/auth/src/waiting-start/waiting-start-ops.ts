// A start that waits for somewhere to run (githost#870). Somebody wrote to an agent, assigned it an issue or
// pressed Start, and there was no key, computer or codespace for it. Its owner's Account keeps what asked, and sends it again through
// the queue it came by (githost-mod-start) once one arrives. So trying again is the same start, judged from the
// beginning at the agent: whoever asked may still start it, nobody has stopped it, and it has budget left.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import { signService } from "../sign.ts";
import * as WaitingStart from "./waiting-start.ts";
import * as WaitingStartClient from "./waiting-start-client.ts";
import * as WaitingStartQueue from "./waiting-start-queue.ts";
import * as WaitingStartSql from "./waiting-start-sql.ts";

/**
 * Send the next `limit` agents' starts again; answers where the next page begins, or undefined at the end. Each stays
 * until its start says how it went: found a place (RunnerOps.pickRunner), or over (`tellOwner`). 1 call.
 */
async function tryPage(
  context: Account.Context,
  after: number,
  limit: number,
): Promise<number | undefined> {
  const { env, entity, sql } = context;
  // Its deletion stops its agents; a restore leaves them stopped.
  if (entity.revokedAt !== null || entity.retiredAt !== null) return undefined;
  const page = WaitingStartSql.page(sql, after, limit);
  const waited = { ownerId: entity.accountId };
  const again = page.flatMap(({ start, live }) =>
    live ? [{ body: { ...start, waited } satisfies WaitingStart.Start }] : [],
  );
  if (again.length > 0) await env.ModStartQueue.sendBatch(again);
  context.storage.transactionSync(() => {
    const gone = page.filter(({ live }) => !live);
    for (const { agentId } of gone)
      WaitingStartSql.end(sql, agentId, null, null);
    if (gone.length > 0) WaitingStartQueue.say(context, false);
  });
  return page.length === limit ? page.at(-1)?.agentId : undefined;
}

/** The agent's owner forgets a wait that's over (1). */
async function tellOwner(
  context: Account.Context,
  over: {
    readonly ownerId: number;
    readonly key: string | null;
    readonly until: number;
  },
): Promise<void> {
  const { env, entity } = context;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "session",
    aud: ["auth"],
    acting: { for: entity.accountId },
    rid: crypto.randomUUID(),
  });
  try {
    await WaitingStartClient.end(
      { AccountDomain: env.AccountDomain, token },
      { accountId: over.ownerId },
      entity.accountId,
      over.key,
      over.until,
    );
  } catch (error) {
    // No such owner any more: nothing there names it.
    if (!(error instanceof HttpError) || error.status !== 404) throw error;
  }
}

/** GET /waiting-starts: whoever may add a computer or a key here, as each is about to start these (1). */
async function list(access: Account.ContextAccess): Promise<WaitingStart.List> {
  await RunnerOps.requireRole(access, "owner");
  const { entity, sql } = access.context;
  const { total, rows } = WaitingStartSql.list(sql, WaitingStart.MAX_NAMED);
  return {
    total,
    starts: rows.map(({ name, start }) => ({
      agentId: start.agentId,
      login: entity.login + "/" + name,
      by: { id: start.by.id, login: start.by.login },
      at: start.at,
      on:
        start.kind === "assign-start"
          ? { repo: start.repo.name, number: start.issue, pull: start.pull }
          : start.kind === "asked-start" && start.on !== null
            ? { ...start.on, pull: false }
            : null,
    })),
  };
}

export { list, tellOwner, tryPage };
