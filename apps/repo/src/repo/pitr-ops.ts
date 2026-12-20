// What a repository's own point-in-time recovery has to mind (@githost/lib/pitr): its storage goes back
// alone, while the directory, its owner's Tenant and everyone it told stay as they are.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { PitrAnswer, PitrBarrier } from "@githost/lib/pitr";
import { HttpError, errorText } from "@githost/lib/http-error";
import * as AuditActs from "../audit/audit-acts.ts";
import * as EventsSql from "../events/events-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Repo from "./repo.ts";
import * as RepoOps from "./repo-ops.ts";
import * as RepoSql from "./repo-sql.ts";

/**
 * When the repository last changed hands, which no recovery goes back past: its storage would name
 * its old owner again, and they would decide who reads it, while the directory names the new one.
 * Undefined where it never did, or so long ago that its event has left the log, which keeps more days
 * than a recovery reaches. Undefined too where the storage can't say, so one that's damaged can still
 * be recovered: the owner is checked again once it's back.
 */
function handover(sql: SqlStorage): PitrBarrier | undefined {
  try {
    // Most never have: the log isn't read for them.
    const at =
      (RepoSql.select(sql)?.generation ?? 0) > 0
        ? EventsSql.lastAt(sql, "repo.transferred")
        : undefined;
    return at === undefined
      ? undefined
      : {
          at,
          why: "the repository has changed hands since, and going back would give it to its old owner. Choose a later moment, or restore it from a backup",
        };
  } catch (error) {
    console.error("pitr: can't say when it changed hands: " + errorText(error));
    return undefined;
  }
}

/** What the repository was just before a recovery, which the recovered one can't know. */
interface Was {
  readonly visibility: Repo.Visibility;
  readonly epoch: number;
  readonly version: number;
}

/** What `POST /pitr` answers: the recovery that the next session starts with. */
interface Set extends PitrAnswer {
  readonly was: Was | null;
}

/** `POST /pitr/ended`, on the recovered repository. */
interface Ended {
  /** When the recovery was made, in ms: the same each time it's asked. */
  readonly at: number;
  /** Whose it is now, and by what name, as the directory says. */
  readonly ownerId: Repo.AccountId;
  readonly name: string;
  /** Null where its storage couldn't say. */
  readonly was: Was | null;
}

interface EndedAnswer {
  /** It was public at that moment, and isn't now: it stays private. */
  readonly keptPrivate: boolean;
}

/** What it is now, for after the recovery; null where its storage can't say. */
function standing(sql: SqlStorage): Was | null {
  try {
    const repo = RepoSql.select(sql);
    return repo === undefined
      ? null
      : {
          visibility: repo.visibility,
          epoch: repo.epoch,
          version: Number(repo.version),
        };
  } catch (error) {
    console.error("pitr: can't say what it is now: " + errorText(error));
    return null;
  }
}

/**
 * What it may be read as: no wider than it was just before, nor than its owner's Tenant has it. So a
 * repository made private since stays private, and one whose Tenant can't be asked is private.
 */
async function visibilityNow(
  context: Repo.Context,
  was: Was | null,
): Promise<Repo.Visibility> {
  const { repoId, tenantId, visibility, wikiOf } = context.entity;
  // A wiki is read as its repository is (wiki-ops.ts follow).
  if (visibility !== "public" || wikiOf !== null) return visibility;
  if (was !== null && was.visibility !== "public") return was.visibility;
  try {
    return (await context.ports.tenant.isPublic(tenantId, repoId))
      ? "public"
      : "private";
  } catch (error) {
    console.error(
      "pitr: the owner's Tenant can't say whether it's public: " +
        errorText(error),
    );
    return "private";
  }
}

/** How its change of visibility is kept in the audit log: by the administrator, or by nobody. */
type Acting = (now: number, change: () => void) => void;

/**
 * The repository's storage went back to a moment before, and everyone it told since hasn't. Its streams
 * start over under a higher epoch, so what it says now replaces what they held, and its version passes
 * every one it had, so its wiki and whoever kept an answer follow it. `after`: the epoch left behind;
 * once past it, this changes nothing. At most one call.
 */
async function startOver(
  context: Repo.Context,
  after: number,
  ended: Pick<Ended, "was"> & { readonly name: string | null },
  acting: Acting,
): Promise<EndedAnswer> {
  const { sql } = context;
  if (context.entity.epoch > after) return { keptPrivate: false };
  const visibility = await visibilityNow(context, ended.was);
  let keptPrivate = false;
  const now = Date.now();
  acting(now, () => {
    // After the await: another may have started it over, or made it private.
    const current = RepoSql.select(sql);
    if (current === undefined || current.epoch > after) return;
    keptPrivate = current.visibility === "public" && visibility !== "public";
    if (keptPrivate) {
      RepoSql.update(sql, current, { visibility }, now);
      // It may have been read as public since it went back.
      RepoOps.enqueueBeaconPurge(context, now);
    }
    context.entity = RepoSql.recover(
      sql,
      {
        name: ended.name ?? current.name,
        epoch: Math.max(now, after + 1, (ended.was?.epoch ?? 0) + 1),
        version: Math.max(
          now,
          Number(current.version) + 2,
          (ended.was?.version ?? 0) + 1,
        ),
      },
      now,
    );
    ReplicationOps.startOver(context, now);
  });
  return { keptPrivate };
}

/**
 * `POST /pitr/ended`: 422 where the recovered repository is another owner's, which it can't be again;
 * whoever recovered it undoes that (api's admin-pitr.ts).
 */
async function recovered(
  access: Repo.ContextAccess,
  ended: Ended,
): Promise<EndedAnswer> {
  const { context } = access;
  if (context.entity.ownerId !== ended.ownerId)
    throw new HttpError({
      status: 422,
      type: "changed-hands",
      message: "the repository had another owner at that moment",
    });
  return await startOver(context, ended.at - 1, ended, (now, change) => {
    AuditActs.byCaller(
      access,
      { now, admin: true, from: { act: null, why: "restored" } },
      change,
    );
  });
}

/**
 * `repo/recovered`: its Tenant has taken more than it ever sent (replication-ops.ts send), so it went
 * back and nobody said so here.
 */
async function foundRecovered(
  context: Repo.Context,
  epoch: number,
): Promise<void> {
  await startOver(context, epoch, { name: null, was: null }, (now, change) => {
    AuditActs.byNobody(
      context,
      { now, from: { act: null, why: "restored" } },
      change,
    );
  });
}

/** The body of `POST /pitr/ended`. 400 for anything else. */
function parseEnded(body: unknown): Ended {
  const field = (v: unknown, name: string): unknown =>
    typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
  const count = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const [at, ownerId, name] = ["at", "ownerId", "name"].map((n) =>
    field(body, n),
  );
  const was = field(body, "was");
  const [visibility, epoch, version] = ["visibility", "epoch", "version"].map(
    (n) => field(was, n),
  );
  if (count(at) && at > 0 && count(ownerId) && typeof name === "string") {
    if (was === null) return { at, ownerId, name, was };
    if (
      (visibility === "public" ||
        visibility === "private" ||
        visibility === "internal") &&
      count(epoch) &&
      count(version)
    )
      return { at, ownerId, name, was: { visibility, epoch, version } };
  }
  throw new HttpError({
    status: 400,
    type: "contract",
    message: "the body is {at, ownerId, name, was}",
  });
}

export type { Ended, EndedAnswer, Set, Was };
export { foundRecovered, handover, parseEnded, recovered, standing };
