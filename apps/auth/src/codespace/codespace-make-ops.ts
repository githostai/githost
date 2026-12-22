// Making a codespace (githost/program#474), at its person's object: what has to be so first, then its
// record, its runner and its machine's first start, together or not at all.
//
// The same press sent twice makes one: its key is looked for before anything is asked, and again in the
// write, since the calls between take time. Every number of codespaces makes the same calls.
import { AGENT_SIZE_ROOM } from "@githost/lib/agent-size";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as RefsClient from "@githost/repo/refs-client";
import * as StartsClient from "@githost/repo/starts-client";
import type * as Repo from "@githost/repo/repo";
import type { OrgCodespaces } from "@githost/repo/tenant";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as CapsOps from "../caps/caps-ops.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import * as CodespaceActor from "./codespace-actor.ts";
import * as CodespaceOps from "./codespace-ops.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as CodespaceToldOps from "./codespace-told-ops.ts";
import * as Codespace from "./codespace.ts";

const refused = (status: number, type: string, message: string): HttpError =>
  new HttpError({ status, type, message });

/** 403 `machine-limit` when this account's cloud machines have reached their limit for the month (1 call). */
async function requireMachineTime(
  context: Account.Context,
  rid: string,
): Promise<void> {
  const { limitMicros, usedMicros, endsAt } = await TenantClient.machines(
    await CodespaceToldOps.tenantAs(context, "usage", rid),
    { tenantId: context.entity.accountId },
  );
  if (limitMicros === null || usedMicros < limitMicros) return;
  throw refused(
    403,
    "machine-limit",
    "Your cloud machines have reached their limit for the month, $" +
      (limitMicros / 1e6).toFixed(2) +
      ", so no codespace starts until " +
      new Date(endsAt).toLocaleDateString("en-US", {
        timeZone: "UTC",
        month: "long",
        day: "numeric",
      }) +
      " (UTC), or until the limit is raised",
  );
}

/** 422 `too_many_codespaces` when `count` more would pass how many this person may keep. */
function requireRoom(context: Account.Context, count: number): void {
  const most = CapsOps.capOf(context, "codespaces");
  const had = CodespaceSql.countTo(context.sql, most);
  if (had + count > most)
    throw refused(
      422,
      "too_many_codespaces",
      "You have " +
        String(had) +
        " codespaces, and an account keeps " +
        String(most) +
        " at most. Delete one you don't need, or ask whoever runs this githost for more",
    );
}

/** What a no from the repository's owner is, to its person. */
function notAllowed(no: Extract<OrgCodespaces.Use, { may: false }>): HttpError {
  if (no.why === "no-access")
    return refused(404, "no-repository", "There's no such repository");
  return no.why === "original"
    ? refused(
        403,
        "codespaces-original",
        "It's a private fork of a repository you can't read any more, so you can't use a codespace on it",
      )
    : refused(
        403,
        no.why === "off" ? "codespaces-off" : "codespaces-not-chosen",
        no.why === "off"
          ? "The organization has turned codespaces off for its private repositories"
          : "The organization has chosen who may use codespaces on its private repositories, and you aren't among them",
      );
}

/** The branch's commit, as this person reads it (1 call); null: it isn't there. */
async function commitOf(
  context: Account.Context,
  repoId: number,
  ref: string,
  rid: string,
): Promise<string | null> {
  const token = await CodespaceOps.personSeal(context, rid);
  try {
    const branch = await RefsClient.getBranch(
      { RepoDomain: context.env.RepoDomain, token },
      repoId,
      ref,
    );
    return branch.oid;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  }
}

/** The repository as this person reads it now, and whether they may use codespaces on it (2 calls). */
async function askUse(
  context: Account.Context,
  repoId: number,
  rid: string,
): Promise<{
  readonly repo: Repo.Val | undefined;
  readonly use: OrgCodespaces.Use;
}> {
  const repo = await CodespaceOps.askRepo({ context, rid }, repoId);
  if (repo === undefined)
    return { repo, use: { may: false, why: "no-access" } };
  const use = await TenantClient.codespacesUse(
    await CodespaceToldOps.tenantAs(context, "codespace-use", rid),
    { tenantId: repo.tenantId },
    repoId,
  );
  return { repo, use };
}

/** Whether its setup runs with nobody asked: never a fork's, nor one that isn't theirs or their organization's. */
const setupUnasked = (
  repo: Repo.Val,
  use: Extract<OrgCodespaces.Use, { may: true }>,
): boolean => use.yours && repo.parentId === null;

/** GET /codespaces/use: what making one on `repoId` would answer this person, before they press. */
async function mayUse(
  access: Account.ContextAccess,
  repoId: number,
): Promise<Codespace.Use> {
  CodespaceOps.requirePerson(access);
  const { repo, use } = await askUse(access.context, repoId, access.rid);
  if (!use.may) return use;
  if (repo === undefined) return { may: false, why: "no-access" };
  return { may: true, setupUnasked: setupUnasked(repo, use) };
}

/**
 * What they're opened on, where it's a repository this person may use codespaces on now (4 calls): the branch
 * by name, the commit whose setup runs, and the devcontainer.json found at the ref they chose, with
 * the image it names, as GitHub's Codespaces read it.
 */
async function openedOn(
  context: Account.Context,
  repoId: number,
  body: Codespace.Make,
  rid: string,
): Promise<Codespace.On> {
  const { repo, use } = await askUse(context, repoId, rid);
  if (!use.may) throw notAllowed(use);
  if (repo === undefined) throw notAllowed({ may: false, why: "no-access" });
  const ref = body.ref ?? repo.defaultBranch;
  const commit = await commitOf(context, repoId, ref, rid);
  // An empty repository has a default branch by name with no commit yet: it opens as an empty clone.
  if (commit === null && ref !== repo.defaultBranch)
    throw refused(422, "no-branch", "The repository has no branch " + ref);
  // Read whether or not its setup runs: the image is one githost built, so choosing it runs none of their code.
  const setup =
    commit === null
      ? null
      : await StartsClient.readSetup(
          {
            RepoDomain: context.env.RepoDomain,
            token: await CodespaceOps.personSeal(context, rid),
          },
          repoId,
          { commit, path: body.devcontainerPath },
        );
  const runs = body.setup === "if-yours" ? setupUnasked(repo, use) : body.setup;
  return {
    repoId,
    ownerId: repo.tenantId,
    ref,
    devcontainerPath: setup?.devcontainer.path ?? body.devcontainerPath,
    setupCommit: runs ? commit : null,
    image: setup?.image ?? null,
    imageAsked: setup?.imageAsked ?? null,
  };
}

/**
 * POST /codespaces: `count` of them, alike but for their names, in order. The press that made some already
 * answers those. 5 calls at most.
 */
async function make(
  access: Account.ContextAccess,
  body: Codespace.Make,
): Promise<readonly Codespace.Val[]> {
  const { context, rid } = access;
  const person = CodespaceOps.requirePerson(access);
  const madeBefore = (): readonly Codespace.Val[] =>
    body.key === null ? [] : CodespaceSql.selectMade(context.sql, body.key);
  const before = madeBefore();
  if (before.length > 0) return before;
  requireRoom(context, body.count);
  await requireMachineTime(context, rid);
  const on =
    body.repoId === null
      ? null
      : await openedOn(context, body.repoId, body, rid);
  const now = Date.now();
  return AuditActs.byCaller(access, now, () => {
    CodespaceOps.requireLivePerson(context);
    const meanwhile = madeBefore();
    if (meanwhile.length > 0) return meanwhile;
    requireRoom(context, body.count);
    // Its seal outlasts a token's revoke by up to a minute, and one made then would come after the revoke
    // it should be found by.
    const maker = AuditActs.makerOf(AuditActs.actorOf(access));
    const { madeWithId } = maker;
    const { accountId } = context.entity;
    if (
      madeWithId !== null &&
      CredentialSql.isEnded(
        context.sql,
        { accountId, tokenId: madeWithId },
        now,
      )
    )
      throw refused(401, "bad_credentials", "Bad credentials");
    return Codespace.displayNames(
      body.displayName,
      body.count,
      CodespaceSql.displayNamesTaken(context.sql),
    ).map((displayName) => {
      const id = RunnerOps.newRunnerId();
      const name = Codespace.nameOf(displayName);
      RunnerSql.insert(context.sql, {
        accountId: person.id,
        id,
        name,
        kind: "codespace",
        capacity: AGENT_SIZE_ROOM[body.size],
        hash: null,
        agentId: null,
        createdBy: person.id,
        createdAt: now,
      });
      CodespaceSql.insert(
        context.sql,
        {
          id,
          number: Codespace.newNumber(),
          name,
          displayName,
          on,
          size: body.size,
          idleMinutes: body.idleMinutes,
          retentionMinutes: body.retentionMinutes,
          standingBy: body.standingBy,
          key: body.key,
          ...maker,
        },
        now,
      );
      AuditSql.entry(context.sql, {
        what: "computer",
        who: null,
        on: { kind: "computer", id },
        before: null,
        after: {
          kind: "codespace",
          createdBy: person.id,
          madeWith: null,
        },
      });
      CodespaceActor.ask(context.sql, id, { up: true }, now);
      const made = CodespaceSql.selectById(context.sql, id);
      if (made === undefined) throw new Error("a codespace made isn't there");
      return made;
    });
  });
}

export { make, mayUse, requireMachineTime };
