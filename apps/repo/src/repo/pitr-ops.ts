// What a repository's own point-in-time recovery has to mind (@githost/lib/pitr): its storage goes back
// alone, while the directory, its owner's Tenant and everyone it told stay as they are.
import { failureLine } from "@githost/lib/failure-line";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as CountersSql from "@githost/lib/counters-sql";
import type { PitrBarrier } from "@githost/lib/pitr";
import { HttpError, errorText } from "@githost/lib/http-error";
import * as AuditActs from "../audit/audit-acts.ts";
import * as EventsSql from "../events/events-sql.ts";
import * as ForksOps from "../forks/forks-ops.ts";
import * as IssuesDepsAway from "../issues/issues-deps-away.ts";
import * as ProjectItemsOps from "../project-items/project-items-ops.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Forks from "../forks/forks.ts";
import type * as Pitr from "./pitr.ts";
import type * as Repo from "./repo.ts";
import * as ReclaimOps from "../packs/reclaim-ops.ts";
import * as PitrNumbers from "./pitr-numbers.ts";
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
          why: "the repository has changed hands since, and going back would give it to its old owner. Choose a later moment",
        };
  } catch (error) {
    console.error(failureLine("pitr: can't say when it changed hands", error));
    return undefined;
  }
}

/** What it is now, for after the recovery; null where its storage can't say. */
function standing(sql: SqlStorage): Pitr.Was | null {
  try {
    const repo = RepoSql.select(sql);
    return repo === undefined
      ? null
      : {
          visibility: repo.visibility,
          epoch: repo.epoch,
          version: Number(repo.version),
          counters: CountersSql.select(sql),
          forks: ForksOps.standing(sql),
          projects: ProjectItemsOps.standing(sql),
        };
  } catch (error) {
    console.error(failureLine("pitr: can't say what it is now", error));
    return null;
  }
}

/** From the fewest readers to the most. */
const READERS: readonly Repo.Visibility[] = ["private", "internal", "public"];

const narrower = (a: Repo.Visibility, b: Repo.Visibility): Repo.Visibility =>
  READERS.indexOf(a) < READERS.indexOf(b) ? a : b;

/**
 * What it may be read as: no wider than it was just before, nor than its owner's Tenant has it. So a
 * repository made private since stays private, and so is one nobody can say that of: its Tenant can't be
 * asked, or it was internal, which the Tenant doesn't answer for.
 */
async function visibilityNow(
  context: Repo.Context,
  was: Pitr.Was | null,
): Promise<Repo.Visibility> {
  const { repoId, tenantId, visibility, wikiOf } = context.entity;
  // A wiki is read as its repository is (wiki-ops.ts follow).
  if (wikiOf !== null) return visibility;
  if (was === null && visibility !== "public") return "private";
  const now = narrower(visibility, was?.visibility ?? visibility);
  if (now !== "public") return now;
  try {
    return (await context.ports.tenant.isPublic(tenantId, repoId))
      ? "public"
      : "private";
  } catch (error) {
    console.error(
      failureLine(
        "pitr: the owner's Tenant can't say whether it's public",
        error,
      ),
    );
    return "private";
  }
}

/** How its change of visibility is kept in the audit log: by the administrator, or by nobody. */
type Acting = (now: number, change: () => void) => void;

/**
 * The repository's storage went back to a moment before, and everyone it told since hasn't. Its streams
 * start over under a higher epoch, so what it says now replaces what they held, and its version passes
 * every one it had, so its wiki and whoever kept an answer follow it. No number it gave out is given again
 * (pitr-numbers.ts). Its forks, the repositories with pull requests from it and the Projects its issues
 * are in hear how it stands now. `after`: the epoch left behind; once past it, this changes nothing. At most one call.
 */
async function startOver(
  context: Repo.Context,
  after: number,
  ended: Pick<Pitr.Ended, "was"> & { readonly name: string | null },
  acting: Acting,
): Promise<Pitr.EndedAnswer> {
  const { sql } = context;
  if (context.entity.epoch > after) return { keptNarrower: false };
  const visibility = await visibilityNow(context, ended.was);
  let keptNarrower = false;
  const now = Date.now();
  acting(now, () => {
    // After the await: another may have started it over, or made it private.
    const current = RepoSql.select(sql);
    if (current === undefined || current.epoch > after) return;
    const epoch = Math.max(now, after + 1, (ended.was?.epoch ?? 0) + 1);
    // Before anything is written: whoever heard of what was here holds the numbers it would take next.
    PitrNumbers.passAll(sql, ended.was?.counters ?? null, epoch);
    const kept = narrower(current.visibility, visibility);
    keptNarrower = kept !== current.visibility;
    if (keptNarrower) RepoSql.update(sql, current, { visibility: kept }, now);
    if (keptNarrower && current.visibility === "public") {
      // It may have been read as public since it went back; and what leaving public takes away (repo-ops.ts
      // editRepo) is back with the rest.
      RepoOps.enqueueBeaconPurge(context, now);
      ReclaimOps.noteVisibility(sql, false, now);
      IssuesDepsAway.turnedPrivate(context, now);
    }
    context.entity = RepoSql.recover(
      sql,
      {
        name: ended.name ?? current.name,
        epoch,
        version: Math.max(
          now,
          Number(current.version) + 2,
          (ended.was?.version ?? 0) + 1,
        ),
      },
      now,
    );
    ReplicationOps.startOver(context, now);
    ForksOps.recovered(context, ended.was?.forks ?? null, epoch, now);
    ProjectItemsOps.recovered(context, ended.was?.projects ?? null, now);
  });
  return { keptNarrower };
}

/**
 * `POST /pitr/ended`: 422 where the recovered repository is another owner's, which it can't be again;
 * whoever recovered it undoes that (api's admin-pitr.ts).
 */
async function recovered(
  access: Repo.ContextAccess,
  ended: Pitr.Ended,
): Promise<Pitr.EndedAnswer> {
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
      {
        now,
        // Only an administrator can, whoever owns it.
        admin: true,
        from: { act: null, why: "restored" },
      },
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

/** The most of anything `was` lists: what ForksOps.standing and ProjectItemsOps.standing carry. */
const MAX_LISTED = 100;

const isCounters = (v: unknown): v is CountersSql.Counters =>
  typeof v === "object" &&
  v !== null &&
  Object.values(v).every(
    (n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0,
  );

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;

const count = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

const isVisibility = (v: unknown): v is Repo.Visibility =>
  v === "public" || v === "private" || v === "internal";

const listed = <T>(v: unknown, is: (each: unknown) => each is T): v is T[] =>
  Array.isArray(v) && v.length <= MAX_LISTED && v.every(is);

const isFork = (v: unknown): v is Forks.Known["forks"][number] =>
  count(field(v, "repoId")) &&
  count(field(v, "ownerId")) &&
  typeof field(v, "name") === "string" &&
  isVisibility(field(v, "visibility")) &&
  count(field(v, "createdAt")) &&
  (field(v, "madeBy") === null || count(field(v, "madeBy"))) &&
  typeof field(v, "gone") === "boolean";

const isHead = (v: unknown): v is Forks.Known["heads"][number] =>
  typeof field(v, "ref") === "string" &&
  count(field(v, "base")) &&
  (field(v, "tip") === null || typeof field(v, "tip") === "string");

const isForks = (v: unknown): v is Forks.Known =>
  (field(v, "network") === null || count(field(v, "network"))) &&
  listed(field(v, "forks"), isFork) &&
  listed(field(v, "heads"), isHead) &&
  typeof field(v, "cut") === "boolean";

const isProjects = (v: unknown): v is Pitr.ProjectsStanding =>
  listed(field(v, "projects"), count) &&
  listed(field(v, "autoAdds"), count) &&
  typeof field(v, "cut") === "boolean";

/** The body of `POST /pitr/ended`. 400 for anything else. */
function parseEnded(body: unknown): Pitr.Ended {
  const [at, ownerId, name] = ["at", "ownerId", "name"].map((n) =>
    field(body, n),
  );
  const was = field(body, "was");
  const [visibility, epoch, version, counters, forks, projects] = [
    "visibility",
    "epoch",
    "version",
    "counters",
    "forks",
    "projects",
  ].map((n) => field(was, n));
  if (count(at) && at > 0 && count(ownerId) && typeof name === "string") {
    if (was === null) return { at, ownerId, name, was };
    if (
      isVisibility(visibility) &&
      count(epoch) &&
      count(version) &&
      isCounters(counters) &&
      isForks(forks) &&
      isProjects(projects)
    )
      return {
        at,
        ownerId,
        name,
        was: { visibility, epoch, version, counters, forks, projects },
      };
  }
  throw new HttpError({
    status: 400,
    type: "contract",
    message: "the body is {at, ownerId, name, was}",
  });
}

export { foundRecovered, handover, parseEnded, recovered, standing };
