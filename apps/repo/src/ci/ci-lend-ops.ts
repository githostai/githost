// The other side of a call of a reusable workflow (githost#578): this repository's workflow files, lent
// to a run of one of its owner's. The caller's object asks at every read (ci-called-ops.ts), so the
// setting here says who may call, whoever starts the run, and turning it off stops the next one.
//
// A lent file gets the secrets its caller passes. So one named by a branch or tag is lent only while it's
// the default branch's own, or whoever moved that ref last could have changed it: as for a push's own
// files (ci-dispatch-ops.ts ownFiles), nobody reads a secret through a file they couldn't write. One named
// by its commit is what the caller's author chose, and can't change under them.
import type * as Plan from "@githost/engine/plan";
import type { CodeActions } from "@githost/engine/contract";
import { MAX_CALLED } from "@githost/engine/routes";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as Acts from "../acts/acts.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import { codeGrant } from "../code/code-ops.ts";
import { REACH } from "../forks/forks-ops.ts";
import { isEnded } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { pathsAllowed } from "../repo/path-gate.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import { MAX_COMMITS } from "./ci-routes.ts";
import * as CiSql from "./ci-sql.ts";

/** Subrequests `lend` makes at most: who made the caller, the engine's read of each commit, and of the default branch's. */
const LEND_COST = 1 + MAX_COMMITS + 1;

const HEX40 = /^[0-9a-f]{40}$/;
/** A name as git has one, near enough: what's anything else names no ref here. */
const MAX_REF = 250;

/** `owner/repo/.github/workflows/file.yml@ref`, apart. */
function partsOf(uses: string): {
  readonly repo: string;
  readonly path: string;
  readonly ref: string;
} {
  const at = uses.indexOf("@");
  const [owner = "", name = "", ...path] = uses.slice(0, at).split("/");
  return {
    repo: owner + "/" + name,
    path: path.join("/"),
    ref: uses.slice(at + 1),
  };
}

/** The same words whether it isn't there or may not be said to be. */
const notLent = (repo: string): string =>
  "there's no repository " +
  repo +
  " here that lets this one call its workflows. One that isn't public has to allow it, in its Settings under Actions, and can't be called from a repository that more people can read, nor from one that's still its agent's own: one an agent made, where no person has given anybody a role";

/**
 * Whether `from` may call this repository's workflows now. One that's still its agent's own isn't one of the
 * owner's others (githost#883): else any agent would have what they were lent by making a repository. The owner's
 * Tenant says so, and unasked it isn't lent (1, unless this one is public or lends none).
 */
async function lendsTo(
  context: Repo.Context,
  from: Ci.LendFrom,
): Promise<boolean> {
  const { sql, entity } = context;
  if (from.repoId === entity.repoId) return true;
  if (from.ownerId !== entity.ownerId) return false;
  if (entity.visibility === "public") return true;
  if (
    !CiSql.selectLends(sql) ||
    REACH[from.visibility] > REACH[entity.visibility]
  )
    return false;
  const made = await context.ports.tenant.madeBy(entity.tenantId, from.repoId);
  return made?.own !== true;
}

/** The commit `ref` names, a tag's before a branch's, and the ref; undefined when none has the name. */
function commitOf(
  sql: Repo.Context["sql"],
  ref: string,
): { readonly commit: Repo.Oid; readonly ref: string | null } | undefined {
  if (HEX40.test(ref)) return { commit: ref, ref: null };
  if (ref.length > MAX_REF) return undefined;
  for (const name of ["refs/tags/" + ref, "refs/heads/" + ref]) {
    // Saved work runs nothing, a workflow of its included.
    const found = isEnded(name) ? undefined : RefsSql.select(sql, name);
    if (found !== undefined)
      return { commit: found.peeled ?? found.oid, ref: name };
  }
  return undefined;
}

/** The text of each of `paths` at `commit`; null for none there, or one too large to read. */
async function textsAt(
  context: Repo.Context,
  commit: Repo.Oid,
  paths: readonly string[],
): Promise<ReadonlyMap<string, string | null> | undefined> {
  const r = await context.ports.engine.code<CodeActions["blobs"]["answer"]>(
    await codeGrant(context, null),
    "blobs",
    { commit, paths: [...paths] },
  );
  // A commit that isn't here, or isn't one: its calls' to say. Anything else is tried again.
  if (!r.ok && (r.status === 404 || r.status === 422)) return undefined;
  if (!r.ok)
    throw new Error("the called workflows couldn't be read: " + r.message);
  return new Map(paths.map((p, i) => [p, r.value.files[i]?.text ?? null]));
}

/**
 * POST /ci/lend: each of `asked.uses`, all of this repository, at the commit its ref names now, or why
 * it can't be had. At most LEND_COST subrequests.
 */
async function lend(
  context: Repo.Context,
  asked: Ci.LendAsked,
): Promise<Plan.Called> {
  const { sql, entity } = context;
  if (!(await lendsTo(context, asked.from)))
    return {
      files: asked.uses.map((uses) => ({
        uses,
        why: notLent(partsOf(uses).repo),
      })),
    };
  const main = "refs/heads/" + entity.defaultBranch;
  const tip = RefsSql.select(sql, main)?.oid;
  const calls = asked.uses.map((uses) => {
    const { repo, path, ref } = partsOf(uses);
    const at = commitOf(sql, ref);
    // Whoever moved it last could have written the file, or it's the default branch's: that is what it is.
    const vouched =
      at === undefined ||
      at.ref === null ||
      at.commit === tip ||
      pathsAllowed(
        Acts.pathScopesOf(RefsSql.lastMover(sql, at.ref)),
        [path],
        true,
      ).ok;
    return { uses, repo, path, ref, at, vouched };
  });
  const commits = [
    ...new Set(calls.flatMap((c) => (c.at === undefined ? [] : [c.at.commit]))),
  ];
  const read = new Map<
    Repo.Oid,
    ReadonlyMap<string, string | null> | undefined
  >();
  for (const commit of commits.slice(0, MAX_COMMITS))
    read.set(
      commit,
      await textsAt(
        context,
        commit,
        calls.filter((c) => c.at?.commit === commit).map((c) => c.path),
      ),
    );
  const unsure = calls.filter((c) => !c.vouched).map((c) => c.path);
  const mains =
    unsure.length === 0 || tip === undefined
      ? undefined
      : await textsAt(context, tip, unsure);
  return {
    files: calls.map(
      ({ uses, repo, path, ref, at, vouched }): Plan.CalledFile => {
        if (at === undefined)
          return { uses, why: repo + " has no tag or branch " + ref };
        if (!read.has(at.commit))
          return {
            uses,
            why:
              "the workflows this event starts call " +
              repo +
              " at more than " +
              String(MAX_COMMITS) +
              " commits, the most githost reads for one",
          };
        const texts = read.get(at.commit);
        if (texts === undefined)
          return { uses, why: repo + " has no commit " + ref };
        const content = texts.get(path) ?? null;
        if (content === null)
          return { uses, why: repo + " has no " + path + " at " + ref };
        if (!vouched && mains?.get(path) !== content)
          return {
            uses,
            why:
              ref +
              " of " +
              repo +
              " was last moved by someone who may not change workflows there, and its " +
              path +
              " isn't the default branch's, so it isn't given this repository's secrets. Name a commit, or have someone who may change it push it",
          };
        return { uses, commit: at.commit, content };
      },
    ),
  };
}

const VISIBILITIES: readonly Repo.Visibility[] = [
  "public",
  "internal",
  "private",
];

/** POST /ci/lend's body, from another repository's object. */
function parseLend(body: unknown): Ci.LendAsked {
  const from: unknown = Reflect.get(Object(body), "from");
  const uses: unknown = Reflect.get(Object(body), "uses");
  const repoId: unknown = Reflect.get(Object(from), "repoId");
  const ownerId: unknown = Reflect.get(Object(from), "ownerId");
  const seen: unknown = Reflect.get(Object(from), "visibility");
  const visibility = VISIBILITIES.find((v) => v === seen);
  if (
    typeof repoId !== "number" ||
    typeof ownerId !== "number" ||
    visibility === undefined ||
    !Array.isArray(uses) ||
    uses.length > MAX_CALLED ||
    !uses.every((u) => typeof u === "string")
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "a loan is {from: {repoId, ownerId, visibility}, uses}",
    });
  return { from: { repoId, ownerId, visibility }, uses };
}

/** GET /ci/lends: whether the owner's other repositories may call this one's workflows. */
function lends(context: Repo.Context): Ci.Lends {
  return { allowed: CiSql.selectLends(context.sql) };
}

/** PUT /ci/lends's body: `allowed`, a boolean, else 422. */
function parseLends(body: unknown): Ci.Lends {
  const allowed: unknown = Reflect.get(Object(body), "allowed");
  if (typeof allowed !== "boolean")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "allowed must be true or false",
    });
  return { allowed };
}

/** PUT /ci/lends: the setting, as of the next run that calls one. In the audit log. */
function setLends(
  access: Repo.ContextAccess,
  set: Ci.Lends,
  now: number,
): Ci.Lends {
  const { sql, entity } = access.context;
  const before = lends(access.context);
  if (before.allowed !== set.allowed)
    AuditActs.byCaller(access, { now, toTenant: undefined }, () => {
      CiSql.setLends(sql, set.allowed);
      AuditSql.entry(sql, {
        what: "workflow-calls",
        who: null,
        on: { kind: "repository", id: entity.repoId },
        before: { ...before },
        after: { ...set },
      });
    });
  return set;
}

export {
  LEND_COST,
  lend,
  lends,
  parseLend,
  parseLends,
  partsOf,
  notLent,
  setLends,
};
