// Who may read, open and change a codespace, asked at its person's object (githost/program#474).
//
// - Whose is it? Its person's, and nobody else's (requirePerson): an organization's owner, a site
//   administrator, an agent and a limited token are all refused, whatever they may do
//   elsewhere, with the same answer whether it exists or not. That's the whole of
//   who opens one: it's a computer of theirs, so it opens whatever becomes of their access to a repository.
// - What may its person do in its repository now? (askRepo) Asked when one is made and each time it wants a
//   credential for the repository, of the repository's own object, as that person.
import type { AgentFolders } from "@githost/lib/agent-folders";
import { CLAIMS_MS, type Principal } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { HttpError } from "@githost/lib/http-error";
import type * as Repo from "@githost/repo/repo";
import * as RepoClient from "@githost/repo/repo-client";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import * as Credential from "../credential/credential.ts";
import type * as Runner from "../runner/runner.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as Codespace from "./codespace.ts";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** The caller, who is this object's person, on a credential that isn't limited; 404 for anyone else. */
function requirePerson(access: Account.ContextAccess): Principal {
  const principal = ownPerson(access);
  if (principal === undefined) throw notFound();
  AccountOps.requireFullCredential(access);
  return principal;
}

/** The caller, if it's this object's person themselves; undefined for anyone else, their agents included. */
function ownPerson(access: Account.ContextAccess): Principal | undefined {
  const { entity } = access.context;
  const principal = AccountOps.principalOf(access);
  return entity.type === "User" &&
    principal !== undefined &&
    principal.kind === "user" &&
    principal.id === entity.accountId
    ? principal
    : undefined;
}

/**
 * Whether the caller may see this object's codespaces in a list beside its computers (GET /runners): its
 * person, on a full credential. Anyone else sees none, as though there were none.
 */
function seesCodespaces(access: Account.ContextAccess): boolean {
  const principal = ownPerson(access);
  return principal !== undefined && principal.token === null;
}

/** This object's person, live as it stands now, if that's what it is. */
function livePerson(context: Account.Context): Account.Val | undefined {
  const entity = AccountSql.select(context.sql);
  return entity?.type === "User" &&
    entity.revokedAt === null &&
    entity.retiredAt === null
    ? entity
    : undefined;
}

/** livePerson, for a call of auth's own, which names nobody else; 404 without one. */
function requireLivePerson(context: Account.Context): Account.Val {
  const person = livePerson(context);
  if (person === undefined) throw notFound();
  return person;
}

/**
 * 401 where what the caller's seal was signed for has ended: its token was revoked, its app's connection ended, or its person has signed out
 * everywhere since. A seal outlasts both by up to a minute. In the transaction of what it's asked for.
 */
function requireStillIn(access: Account.ContextAccess, now: number): void {
  const { caller, context } = access;
  const madeWithId = CredentialOps.madeWithIdOf(
    AccountOps.principalOf(access)?.credential,
  );
  const signedOut = CodespaceSql.selectSignedOut(context.sql);
  const ended =
    (madeWithId !== null && CredentialOps.isEnded(context, madeWithId, now)) ||
    (caller.kind === "claims" &&
      signedOut !== undefined &&
      caller.opened.signedAt < signedOut);
  if (ended)
    throw new HttpError({
      status: 401,
      type: "bad_credentials",
      message: "Bad credentials",
    });
}

/** One of this person's codespaces by its name; 404 for any other name. */
function requireOwn(
  access: Account.ContextAccess,
  name: string,
): Codespace.Val {
  requirePerson(access);
  const found = Codespace.isName(name)
    ? CodespaceSql.select(access.context.sql, name)
    : undefined;
  if (found === undefined) throw notFound();
  return found;
}

/** This person's own seal to repo, signed by their object, so what they may do is repo's to say. */
async function personSeal(
  context: Account.Context,
  rid: string,
): Promise<string> {
  const person = requireLivePerson(context);
  const key = await importSigningKey(context.env.PRINCIPAL_KEYS, {
    iss: "auth",
    ring: "principal",
  });
  const now = Date.now();
  return await signClaims(
    key,
    {
      sub: {
        kind: "user",
        id: person.accountId,
        login: person.login,
        owner: null,
        chain: [],
        grantVersion: null,
        token: null,
        credential: { kind: "signed-in" },
        session: null,
      },
      aud: ["repo"],
      exp: now + CLAIMS_MS,
      rid,
    },
    now,
  );
}

/**
 * A repository as this person may read it now, asked of its own object as them (1 call); undefined when
 * they can't. Throws when it can't be asked, so an answer that isn't known never passes for a yes.
 */
async function askRepo(
  access: Pick<Account.ContextAccess, "context" | "rid">,
  repoId: number,
): Promise<Repo.Val | undefined> {
  const { context, rid } = access;
  // Before the try: a person who isn't there is refused, never taken for a repository they can't read.
  const token = await personSeal(context, rid);
  try {
    const { repo } = await RepoClient.get(
      { RepoDomain: context.env.RepoDomain, token },
      repoId,
    );
    return repo;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return undefined;
    throw error;
  }
}

/**
 * POST /codespaces/machine: the engine's claim for one of this person's codespaces to its runner's seal, as
 * RunnerOps.verifyContainer is an agent's. The claim names the person and the body which codespace, and both are
 * read here on each call, so a deleted codespace, or a closed account's, is refused from its next one. One 401 for
 * anything else, whichever it was.
 */
async function verifyMachine(
  access: Account.ContextAccess,
  id: string,
  now: number,
): Promise<Runner.Verified> {
  const { person, codespace } = requireMachineOf(access, id);
  const seal = await CredentialOps.sealRunner(access.context, {
    runner: codespace.id,
    owner: person.accountId,
    rid: access.rid,
    now,
  });
  return {
    seal,
    runner: codespace.id,
    ownerId: person.accountId,
    createdBy: person.accountId,
  };
}

/** Whose codespace `id` is, on the engine's claim for its machine; the one 401 for anything else. */
function requireMachineOf(
  access: Account.ContextAccess,
  id: string,
): { readonly person: Account.Val; readonly codespace: Codespace.Val } {
  const { caller, context } = access;
  const refused = (): HttpError =>
    new HttpError({ status: 401, ...Credential.BAD_CREDENTIALS });
  if (
    caller.kind !== "claims" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for"
  )
    throw refused();
  const person = livePerson(context);
  if (
    person === undefined ||
    person.accountId !== caller.opened.claims.acting.id
  )
    throw refused();
  const codespace = CodespaceSql.selectById(context.sql, id);
  if (codespace === undefined) throw refused();
  return { person, codespace };
}

/** GET /codespaces: a page of this person's. */
function list(
  access: Account.ContextAccess,
  of: Codespace.Query,
): Codespace.Page {
  requirePerson(access);
  const { sql } = access.context;
  const rows = CodespaceSql.list(sql, { ...of, limit: of.limit + 1 });
  const codespaces = rows.slice(0, of.limit);
  const last = codespaces.at(-1);
  return {
    codespaces,
    next:
      rows.length > of.limit && last !== undefined
        ? Codespace.cursorOf(last)
        : null,
    all: CodespaceSql.count(sql, "all"),
    waiting: CodespaceSql.count(sql, "waiting"),
    up: CodespaceSql.count(sql, "up"),
  };
}

/**
 * GET /codespaces/held/:id: why an agent's start waits in this person's codespace `id`, for the agent's
 * page. The route takes only auth's own seal for it, which the agent's object makes for its own live
 * session's runner, acting for that agent; anyone else, and any id that isn't theirs, gets the 404 a
 * missing one gets.
 */
function held(access: Account.ContextAccess, id: string): Codespace.Held {
  const { caller, context } = access;
  const gone = (): HttpError =>
    new HttpError({
      status: 404,
      type: "not-found",
      message: "No such codespace",
    });
  if (
    caller.kind !== "claims" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for"
  )
    throw gone();
  const codespace = CodespaceSql.selectById(context.sql, id);
  if (codespace === undefined) throw gone();
  // The start that asks is placed there too, so it's one past what the codespace runs.
  const load = RunnerSql.selectCodespaceLoads(
    context.sql,
    context.entity.accountId,
  ).find((l) => l.runner.id === id);
  return Codespace.heldOf(
    codespace,
    load !== undefined && load.live > load.runner.capacity,
  );
}

/**
 * What its agents' folders hold, as its machine last said, with who was retired since: one that sleeps hasn't heard.
 * A few rows for each folder that a report names, which is 20 at most.
 */
function folders(
  context: Account.Context,
  id: string,
): AgentFolders | undefined {
  const { entity, sql } = context;
  const said = CodespaceSql.selectFolders(sql, id);
  if (said === undefined) return undefined;
  const own = entity.login.toLowerCase() + "/";
  return {
    ...said,
    folders: said.folders.map((f) =>
      !f.retired &&
      f.agent.toLowerCase().startsWith(own) &&
      AgentsSql.retiredNameHeld(sql, f.agent.slice(own.length))
        ? { ...f, retired: true }
        : f,
    ),
  };
}

export {
  seesCodespaces,
  askRepo,
  folders,
  held,
  list,
  personSeal,
  livePerson,
  requireLivePerson,
  requireMachineOf,
  requireOwn,
  requirePerson,
  requireStillIn,
  verifyMachine,
};
