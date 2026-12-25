// saved-names/tell: every name the repository saves, to its owner's Tenant, down the stream that tells it everything
// else, which sends again what wasn't taken. It's always all of them as they stand, so a telling can be said twice, and
// the next one puts right whatever the last left out.
//
// Interleaving: the keys object's names are asked for (1 call) before the transaction that tells them. Moved to another
// owner meanwhile, they'd be the last owner's names told to the new one, so nothing is told: the move tells again. Nor
// while a move is still being finished, which is what empties the keys object of the last owner's.
import type * as Queue from "@githost/lib/queue";
import * as CiReviewsSql from "../ci/ci-reviews-sql.ts";
import * as CiSecretsSql from "../ci/ci-secrets-sql.ts";
import * as KeysClient from "../keys/keys-client.ts";
import * as KeysTold from "../keys/keys-told.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Repo from "../repo/repo.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import * as SavedNames from "./saved-names.ts";
import type * as Mark from "./saved-names-mark.ts";

function allOf(
  { sql }: Repo.Context,
  /** Undefined: its keys object didn't answer. */
  inKeys: SavedNames.InKeys | undefined,
): SavedNames.Told {
  const kept = inKeys ?? { keys: [], secrets: [], changes: [] };
  const inEnvironments = CiReviewsSql.selectSecretNames(
    sql,
    SavedNames.MAX_ENVIRONMENT_NAMES + 1,
  );
  return {
    names: [
      ...kept.keys.map(({ number, name }) => ({
        kind: "key" as const,
        name,
        place: String(number),
        ...SavedNames.changeOf(kept, "key", name),
      })),
      ...CiSecretsSql.selectSecretNames(sql).map((s) => ({
        kind: "actions" as const,
        ...s,
        place: "",
      })),
      ...kept.secrets.map((name) => ({
        kind: "codespaces" as const,
        name,
        place: "",
        ...SavedNames.changeOf(kept, "secret", name),
      })),
      ...inEnvironments
        .slice(0, SavedNames.MAX_ENVIRONMENT_NAMES)
        .map(({ environment, name, at, byId }) => ({
          kind: "environment" as const,
          name,
          place: environment,
          at,
          byId,
        })),
    ],
    missing: [
      ...(inKeys === undefined ? (["key", "codespaces"] as const) : []),
      ...(inEnvironments.length > SavedNames.MAX_ENVIRONMENT_NAMES
        ? (["environment"] as const)
        : []),
    ],
  };
}

async function receive(
  { context }: Queue.ReceiveAccess<Repo.Context>,
  _message: Mark.Message,
): Promise<void> {
  const { sql, storage } = context;
  const before = RepoSql.select(sql);
  // Deleted, its home doesn't list it; restored, it tells again (ReplicationOps.retell).
  if (before === undefined || before.wikiOf !== null) return;
  if (before.state !== "live" || RepoSql.isMoving(sql)) return;
  const tell = (inKeys: SavedNames.InKeys | undefined): void =>
    storage.transactionSync(() => {
      const now = RepoSql.select(sql);
      if (now?.generation !== before.generation || now.state !== "live") return;
      ReplicationOps.recordSavedNames(
        context,
        now.repoId,
        allOf(context, inKeys),
        Date.now(),
      );
    });
  let inKeys: SavedNames.InKeys;
  try {
    inKeys = await KeysClient.names(await KeysTold.accessOf(context), {
      repoId: before.repoId,
    });
  } catch (error) {
    // The home would go on answering from the last list as if it were whole. The queue tries again.
    tell(undefined);
    throw error;
  }
  tell(inKeys);
}

const policies: Queue.Policies<Mark.Message> = {
  "saved-names/tell": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "After a leak, an owner looks for every other place the key's name is saved. Lost, one is missing from a list that says it has them all. Queued so several changes are one telling, and because half the names are in another object.",
    // The keys object's names.
    cost: 1,
    // Every name: at most 100 Actions secrets and MAX_ENVIRONMENT_NAMES of environments.
    rows: { read: 430, written: 10 },
  },
};

export { policies, receive };
