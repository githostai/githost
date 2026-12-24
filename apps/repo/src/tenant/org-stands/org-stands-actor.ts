// The org-stands aspect's queued work (githost/githost#862): the organization was deleted or restored, and each
// repository of it that isn't public is told, a page at a time. Its own forks are its to tell (forks-ops.ts
// ownerStands): other people's private ones go with the organization and come back with it.
import { failureLine } from "@githost/lib/failure-line";
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Forks from "../../forks/forks.ts";
import * as ForksClient from "../../forks/forks-client.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import { within } from "../reach/within.ts";
import type * as Tenant from "../tenant.ts";
import * as OrgStandsSql from "./org-stands-sql.ts";

interface OrgStandsMessage {
  readonly type: "org/stands";
  readonly stands: Forks.OwnerStands;
  /** The last repository told. */
  readonly after: number;
  /** One the walk couldn't reach, told by itself so that no other waits for it. Absent: the walk. */
  readonly only?: number | undefined;
  /** How many tries it has had by itself. */
  readonly attempt?: number | undefined;
}

/** Repositories looked at in one run, a call each at most. */
const PAGE = 8;
const AGAIN_MS = 10_000;
const AGAIN_MAX_MS = 3_600_000;

const orgStandsPolicies: Queue.Policies<OrgStandsMessage> = {
  "org/stands": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "A deleted organization's private repositories, forked by other people: lost, those forks stay readable though the organization is gone, and go for good later with nobody warned, or stay deleted once it's back. Queued because it may have any number of repositories, and its deletion shouldn't wait for them.",
    cost: PAGE,
    // A page of repositories, and a message for each that couldn't be reached and for the next page.
    rows: { read: 3 * PAGE + 20, written: 4 * (PAGE + 1) + 4 },
  },
};

/**
 * Tell its repositories what it is now. In the caller's transaction, `stands.at` when it was done, by auth's
 * clock. Idle, so its people's homes hear first: a page takes most of a drain's calls.
 */
function queue(sql: SqlStorage, stands: Forks.OwnerStands): void {
  QueueSql.enqueue<OrgStandsMessage>(
    sql,
    { type: "org/stands", stands, after: 0 },
    { priority: Queue.PRIORITY_IDLE },
  );
}

/** Whether the organization is still what `stands` says: a later word has its own walk, which tells every one. */
function holds(context: Tenant.Context, stands: Forks.OwnerStands): boolean {
  const { deletion } = context.entity;
  return stands.deletion === null
    ? deletion === undefined
    : deletion?.at === stands.at;
}

/**
 * One step: the next PAGE repositories by id, or the `only` one. It never throws, since that would hold every
 * telling after it: one that can't be reached is told again by itself. Only listed ones are here, so one
 * deleted by itself before stays deleted, and its forks with it, when the organization is back.
 */
async function receiveOrgStandsMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: OrgStandsMessage,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const { stands, only, attempt = 0 } = message;
  if (!holds(context, stands)) return;
  const page =
    only === undefined
      ? OrgStandsSql.selectRepos(sql, message.after, PAGE)
      : OrgStandsSql.selectRepos(sql, only - 1, 1).filter((r) => r.id === only);
  const repos = page.filter((r) => r.visibility !== "public");
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "roles", anonymous: true },
    rid: crypto.randomUUID(),
  });
  const { RepoDomain } = context.env;
  const missed = await Promise.all(
    repos.map(async ({ id }): Promise<number | null> => {
      try {
        await within(
          ForksClient.ownerStands({ RepoDomain, token }, id, stands),
        );
        return null;
      } catch (error) {
        // Deleted since, or never made: it has no word to pass on.
        if (error instanceof HttpError && error.status === 404) return null;
        console.warn(
          failureLine(
            `org/stands: r${String(id)} hears of its organization later`,
            error,
          ),
        );
        return id;
      }
    }),
  );
  const now = Date.now();
  context.storage.transactionSync(() => {
    for (const id of missed)
      if (id !== null)
        QueueSql.enqueue<OrgStandsMessage>(
          sql,
          {
            type: "org/stands",
            stands,
            after: 0,
            only: id,
            attempt: only === undefined ? 0 : attempt + 1,
          },
          {
            priority: Queue.PRIORITY_IDLE,
            scheduled: now + Math.min(AGAIN_MAX_MS, AGAIN_MS * 2 ** attempt),
            failing: true,
          },
        );
    const last = page.at(-1);
    if (only === undefined && last !== undefined && page.length === PAGE)
      QueueSql.enqueue<OrgStandsMessage>(
        sql,
        { type: "org/stands", stands, after: last.id },
        { priority: Queue.PRIORITY_IDLE },
      );
  });
}

export type { OrgStandsMessage as Message };
export {
  PAGE,
  orgStandsPolicies as policies,
  queue,
  receiveOrgStandsMessage as receive,
};
