// The left aspect's ops (githost#780), at a retired agent's object. What its own machine at githost couldn't save is
// noted as the machine answers the retire (`note`), and then, a row at a time off the queue: whoever can open it is
// found and told, and its 30 days begin (`tell`); its people get their one line on Home (`line`); and it goes (`drop`).
// Nothing is deleted before somebody who can open it was told: the machine has the only copy.
//
// Who may have it, asked again at each request:
// - a repository's: who retired the agent and the person it answers to, each only while they may read that
//   repository, since retiring an agent never gave anyone its repositories. Where none of them can, whoever owns the
//   account the repository is or was in, and nobody who can only read it;
// - the files in no repository: the person it answers to alone, since they may hold that person's secret, or an
//   organization's owners once that person has left it;
// - deleting goes with downloading, so nobody deletes what they couldn't have looked at. No agent does either.
import type { Response as WorkersResponse } from "@cloudflare/workers-types";
import {
  accountByLogin,
  accountsByIds,
  isAgentId,
  repoByName,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import * as TenantClient from "@githost/repo/tenant";
import * as AccountOps from "../account/account-ops.ts";
import type * as Account from "../account/account.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as CodespaceOps from "../codespace/codespace-ops.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import { signService } from "../sign.ts";
import * as TreeSql from "../tree/tree-sql.ts";
import * as LeftClient from "./left-client.ts";
import * as LeftSql from "./left-sql.ts";
import * as Left from "./left.ts";

type Access = Pick<Account.ContextAccess, "context" | "rid">;

const notFound = (): HttpError =>
  new HttpError({
    status: 404,
    type: "not-found",
    message: "There's nothing of that here to download",
  });

/** The agent this object is, as it's kept; 404 for anyone else. */
function requireAgent(context: Account.Context): Account.BotDef {
  if (context.entity.type !== "Bot") throw notFound();
  return context.entity;
}

/**
 * In the caller's transaction: what a retired agent's machine answered couldn't be saved. True when some of it has no
 * download and the machine is worth asking again. `kept` null: the machine never came up to say. `saved`: it says
 * everything else is on githost.
 */
function note(
  context: Account.Context,
  runner: string,
  kept: readonly Inbound.KeptWork[] | null,
  why: string,
  saved: boolean,
): boolean {
  const { sql } = context;
  const unsaved = (kept ?? []).filter(
    (k) => k.result === "failed" || k.result === "skipped",
  );
  const rows =
    unsaved.length > 0
      ? unsaved.map((k) => ({
          folder: k.repo,
          repository: k.repository ?? null,
          why: k.notes[0] ?? why,
          download: k.download ?? null,
        }))
      : saved
        ? []
        : [{ folder: ".", repository: null, why, download: null }];
  if (kept !== null)
    settle(context, new Set(rows.map((row) => row.folder)), kept);
  let again = false;
  for (const row of rows) {
    const before = LeftSql.select(sql, row.folder);
    const tries =
      row.download === null ? (before?.tries ?? 0) + 1 : (before?.tries ?? 0);
    LeftSql.put(sql, { ...row, runner, tries });
    const done = row.download !== null || tries >= Left.MAX_TRIES;
    again ||= !done;
    // Somebody told of one without a download is told no more when it has one: the page has it.
    if (done && before?.openTo == null) queueTell(context, row.folder);
  }
  return again;
}

/** In the caller's transaction: what an earlier answer couldn't save and this one could is no longer left. */
function settle(
  context: Account.Context,
  still: ReadonlySet<string>,
  kept: readonly Inbound.KeptWork[],
): void {
  const { sql } = context;
  // A result of null: it was pushed.
  const pushed = new Set(
    kept.filter((k) => k.result === null).map((k) => k.repo),
  );
  let told = false;
  for (const left of LeftSql.selectAll(sql)) {
    if (still.has(left.folder)) continue;
    if (left.download === null) {
      LeftSql.remove(sql, left.folder);
      told ||= left.openTo !== null;
    } else if (pushed.has(left.folder))
      QueueSql.ensure(
        sql,
        { type: "left/drop", folder: left.folder },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  }
  if (told) queueLine(context);
}

function queueLine(context: Account.Context): void {
  QueueSql.ensure(
    context.sql,
    { type: "left/line" },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
}

function queueTell(context: Account.Context, folder: string): void {
  QueueSql.ensure(
    context.sql,
    { type: "left/tell", folder },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
}

/** The people who may hear of it: who retired the agent, where that's a person, and the person it answers to. */
interface People {
  readonly person: number | null;
  readonly all: readonly number[];
  /** Whether the viewer asked about owns the organization the agent is in. */
  readonly owner: boolean;
  /** The agent's owner: a person, or an organization. */
  readonly ownerLogin: string;
}

/** At most two calls: whose the agent is, and whether they're still in the organization it's in. */
async function peopleOf(
  { context, rid }: Access,
  agent: Account.BotDef,
  viewer: number | null,
): Promise<People> {
  const chain = AgentsSql.selectTree(context.sql, agent.accountId)?.chain;
  const person = chain?.find((id) => !isAgentId(id)) ?? agent.ownerId;
  const retirer = TreeSql.selectRetirer(context.sql)?.accountId;
  const named = [person, ...(retirer === undefined ? [] : [retirer])];
  const ids = [...new Set(named)].filter((id) => !isAgentId(id));
  const owner = (await accountsByIds(context.directory, [agent.ownerId])).get(
    agent.ownerId,
  );
  if (owner === undefined)
    throw new Error("left: the agent's owner isn't in the directory");
  // A person's own agent: nobody leaves.
  if (owner.type === "User")
    return {
      person: owner.id,
      all: [...new Set([owner.id, ...ids])],
      owner: viewer === owner.id,
      ownerLogin: owner.login,
    };
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "members",
    aud: ["repo"],
    acting: { for: agent.accountId },
    rid,
  });
  const asked = ids.filter((id) => id !== agent.ownerId);
  const which = await TenantClient.membersWhich(
    { TenantDomain: context.env.TenantDomain, token },
    { tenantId: agent.ownerId },
    { ids: viewer === null ? asked : [...new Set([...asked, viewer])] },
  );
  const all = asked.filter((id) => which.members.includes(id));
  return {
    person: all.includes(person) ? person : null,
    all,
    owner: viewer !== null && which.owners.includes(viewer),
    ownerLogin: owner.login,
  };
}

/** What a person has of each of `repositories` (their object says, 1 call). */
async function readsOf(
  { context, rid }: Access,
  personId: number,
  repositories: Left.ReadsBody["repositories"],
): Promise<Left.Reads> {
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "left",
    aud: ["auth"],
    acting: { for: personId },
    rid,
  });
  return await LeftClient.reads(
    { AccountDomain: context.env.AccountDomain, token },
    { accountId: personId },
    { repositories },
  );
}

/**
 * POST /left/reads, at a person's object: whether they may read each of these repositories, asked of it as them. One
 * that's gone answers nobody, and its work is still its owner's, so there it's whether the account it was in is theirs,
 * or an organization they own; and for one asked as its `owner`, that first. Four calls each at most (the account, its
 * Tenant, the repository's name and the Repo), of at most Left.SHOWN.
 */
async function reads(
  access: Account.ContextAccess,
  body: Left.ReadsBody,
): Promise<Left.Reads> {
  const { context } = access;
  const { entity } = context;
  if (entity.type !== "User") throw notFound();
  const owns = async (owner: string): Promise<boolean> => {
    const account = await accountByLogin(context.directory, owner);
    if (account === undefined) return false;
    if (account.id === entity.accountId) return true;
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "members",
      aud: ["repo"],
      acting: { for: entity.accountId },
      rid: access.rid,
    });
    const { owners } = await TenantClient.membersWhich(
      { TenantDomain: context.env.TenantDomain, token },
      { tenantId: account.id },
      { ids: [entity.accountId] },
    ).catch((error: unknown) => {
      // A person's account has no Tenant of members to ask.
      if (error instanceof HttpError && error.status === 404)
        return { owners: [] as readonly number[] };
      throw error;
    });
    return owners.includes(entity.accountId);
  };
  const each = body.repositories.slice(0, Left.SHOWN).map(async (asked) => {
    const [owner = "", name = ""] = asked.name.split("/");
    if (asked.owner && (await owns(owner))) return "owns";
    const repo = await repoByName(context.directory, owner, name);
    if (repo === undefined)
      return !asked.owner && (await owns(owner)) ? "owns" : "none";
    return (await CodespaceOps.askRepo(access, repo.id)) === undefined
      ? "none"
      : "reads";
  });
  return { login: entity.login, reads: await Promise.all(each) };
}

/** `left/tell`: who can open one is found, and its 30 days begin (5 calls at most). Its line on Home is the next step's. */
async function tell(access: Access, folder: string): Promise<void> {
  const { context } = access;
  const agent = requireAgent(context);
  const left = LeftSql.select(context.sql, folder);
  if (left === undefined || left.openTo !== null) return;
  const { person, all, ownerLogin } = await peopleOf(access, agent, null);
  const { repository } = left;
  const asked = repository === null ? (person === null ? [] : [person]) : all;
  const able: { readonly id: number; readonly login: string }[] = [];
  for (const id of asked) {
    const answer = await readsOf(
      access,
      id,
      repository === null ? [] : [{ name: repository, owner: false }],
    );
    if (repository === null || (answer.reads[0] ?? "none") !== "none")
      able.push({ id, login: answer.login });
  }
  let told = able.length > 0;
  let login = able[0]?.login ?? null;
  if (!told) {
    // Nobody of the agent's can: the repository's own people hear, or the organization's for its files.
    login =
      repository === null ? ownerLogin : (repository.split("/")[0] ?? null);
    told = login !== null && (await tellOwners(access, agent, login, left));
  }
  const now = Date.now();
  context.storage.transactionSync(() => {
    const goesAt = told && left.download !== null ? now + Left.KEEP_MS : null;
    LeftSql.setTold(context.sql, folder, {
      openTo: able.map((a) => a.id),
      login,
      goesAt,
    });
    if (goesAt !== null)
      QueueSql.enqueue(
        context.sql,
        { type: "left/drop", folder },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: goesAt },
      );
    if (!LeftSql.selectAll(context.sql).some((l) => l.openTo === null))
      queueLine(context);
  });
}

/** The people of the account named `login` hear of work of an agent's they alone can open. False: there's no such account. */
async function tellOwners(
  { context, rid }: Access,
  agent: Account.BotDef,
  login: string,
  left: Left.Val,
): Promise<boolean> {
  const account = await accountByLogin(context.directory, login);
  if (account === undefined) return false;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "left",
    aud: ["auth"],
    acting: { for: account.id },
    rid,
  });
  await LeftClient.notice(
    { AccountDomain: context.env.AccountDomain, token },
    { accountId: account.id },
    { agent: agent.login, repository: left.repository, at: Date.now() },
  );
  return true;
}

/** POST /left/notices, at a repository's owner or the agent's organization: said once for each agent and repository. */
function notice(context: Account.Context, n: Left.Notice, now: number): void {
  NoticeOps.record(
    context,
    "left:" + n.agent + ":" + (n.repository ?? ""),
    n.agent +
      " was retired with work githost couldn't save" +
      (n.repository === null ? "" : " to " + n.repository) +
      ". You can download it from its page for 30 days",
    "/agents/" + n.agent,
    now,
  );
}

/** Whether `viewer` may have this one, and so delete it (the rules at the top). */
async function mayOpen(
  access: Access,
  viewer: number,
  people: People,
  left: Left.Val,
): Promise<boolean> {
  const { repository } = left;
  if (repository === null) return mayLoose(viewer, people);
  const asked = { name: repository, owner: !people.all.includes(viewer) };
  if (asked.owner && !isOwners(left, people)) return false;
  const has = (await readsOf(access, viewer, [asked])).reads[0] ?? "none";
  return asked.owner ? has === "owns" : has !== "none";
}

/** Files in no repository: the person's the agent answers to, or its owner's once they've left. */
const mayLoose = (viewer: number, people: People): boolean =>
  people.person === null ? people.owner : viewer === people.person;

/**
 * Whether a repository's work is for its owner: none of the agent's people could open it when they were told, or
 * whoever could has left. Reading the repository isn't enough then, since anybody may read a public one.
 */
const isOwners = (left: Left.Val, people: People): boolean =>
  left.openTo !== null && !left.openTo.some((id) => people.all.includes(id));

/** GET /left: what's left, as this person sees it. Two calls: who's still here, and what they may read. */
async function view(access: Account.ContextAccess): Promise<Left.Page> {
  const { context } = access;
  const agent = requireAgent(context);
  const rows = LeftSql.selectAll(context.sql);
  const shown = rows.slice(0, Left.SHOWN);
  const principal = AccountOps.principalOf(access);
  if (shown.length === 0) return { left: [], more: 0 };
  const viewer =
    principal?.kind === "user" && principal.token === null
      ? principal.id
      : undefined;
  const people =
    viewer === undefined ? undefined : await peopleOf(access, agent, viewer);
  const among = viewer !== undefined && people?.all.includes(viewer) === true;
  const asOwner = (l: Left.Val): boolean =>
    !among && people !== undefined && isOwners(l, people);
  const named = shown.flatMap((l) =>
    l.repository === null ? [] : [{ name: l.repository, owner: asOwner(l) }],
  );
  const reads =
    viewer === undefined || named.length === 0
      ? []
      : (await readsOf(access, viewer, named)).reads;
  const has = new Map(named.map((n, i) => [n.name, reads[i] ?? "none"]));
  return {
    more: rows.length - shown.length,
    left: shown.map((l) => {
      const theirs =
        l.repository === null ? "none" : (has.get(l.repository) ?? "none");
      const hidden = l.repository !== null && theirs === "none";
      const may =
        l.repository === null
          ? viewer !== undefined &&
            people !== undefined &&
            mayLoose(viewer, people)
          : among
            ? !hidden
            : asOwner(l) && theirs === "owns";
      return {
        folder: hidden ? "" : l.folder,
        repository: hidden ? null : l.repository,
        hidden,
        why: hidden ? null : l.why,
        bytes: l.download?.bytes ?? null,
        files: l.download?.files ?? null,
        goesAt: l.goesAt,
        may,
        // For a repository's owner alone, their login would say whose the hidden one is.
        who: may || (hidden && l.openTo?.length === 0) ? null : l.openToLogin,
      };
    }),
  };
}

/** The row this person asked for, once they may have it; 404 for anything else, whichever it was. Two calls. */
async function requireOpen(
  access: Account.ContextAccess,
  folder: string,
): Promise<Left.Val> {
  const agent = requireAgent(access.context);
  AccountOps.requirePerson(access, "Downloading what an agent left");
  const viewer = AccountOps.principalOf(access)?.id;
  const left = LeftSql.select(access.context.sql, folder);
  if (left === undefined || viewer === undefined) throw notFound();
  const people = await peopleOf(access, agent, viewer);
  if (!(await mayOpen(access, viewer, people, left))) throw notFound();
  return left;
}

async function leftCall(
  { context, rid }: Access,
  runner: string,
  method: "GET" | "DELETE",
  name: string | null,
): Promise<WorkersResponse> {
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "left",
    aud: ["repo"],
    acting: { for: context.entity.accountId },
    rid,
  });
  return await RunnerQueueClient.left(
    { RunnerQueueDomain: context.env.RunnerQueueDomain, token },
    { runnerId: runner },
    method,
    name,
  );
}

/** GET /left/:folder: the download's bytes, passed through as they come. Three calls. */
async function open(
  access: Account.ContextAccess,
  folder: string,
): Promise<WorkersResponse> {
  const left = await requireOpen(access, folder);
  if (left.download === null) throw notFound();
  return await leftCall(access, left.runner, "GET", left.download.name);
}

/** DELETE /left/:folder: gone for good, by whoever may download it (3 calls). */
async function remove(
  access: Account.ContextAccess,
  folder: string,
): Promise<void> {
  const left = await requireOpen(access, folder);
  await drop(access, left.folder);
}

/**
 * One goes: its time is up, or somebody deleted it. Its download first, so a row that's gone means the bytes are
 * (1 call), then the agent's whole saved folder once nothing is left (1), its conversation too. Asked again after a
 * failure, it goes on from there.
 */
async function drop(access: Access, folder: string): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const left = LeftSql.select(sql, folder);
  if (left === undefined) return;
  if (left.download !== null)
    await dropped(
      await leftCall(access, left.runner, "DELETE", left.download.name),
    );
  if (LeftSql.selectAll(sql).every((l) => l.folder === folder))
    await dropped(await leftCall(access, left.runner, "DELETE", null));
  context.storage.transactionSync(() => {
    LeftSql.remove(sql, folder);
    if (!LeftSql.selectAll(sql).some((l) => !Left.isLoose(l)))
      queueLine(context);
  });
}

async function dropped(response: WorkersResponse): Promise<void> {
  await response.body?.cancel();
  if (!response.ok && response.status !== 404)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "githost couldn't delete it just now: try again in a minute",
    });
}

/** What one of the agent's people reads on Home, or undefined where nothing of a repository's is left. */
function lineFor(
  agent: string,
  rows: readonly Left.Val[],
  to: number,
): string | undefined {
  const work = rows.filter((l) => !Left.isLoose(l));
  if (work.length === 0) return undefined;
  const lead = agent + " was retired with work githost couldn't save";
  const theirs = work.filter((l) => l.openTo?.includes(to) === true);
  if (theirs.length === 0) {
    const who = work.find((l) => l.openToLogin !== null)?.openToLogin;
    return lead + (who == null ? "" : ". " + who + " can download it");
  }
  const names = [...new Set(theirs.flatMap((l) => l.repository ?? []))];
  const where =
    names.length === 0
      ? ""
      : " to " +
        (names.length > 2
          ? names.slice(0, 2).join(", ") +
            " and " +
            String(names.length - 2) +
            " more"
          : names.join(" and "));
  const loose = rows.find(
    (l) => Left.isLoose(l) && l.openTo?.includes(to) === true,
  )?.download?.files;
  const also =
    loose === undefined
      ? ""
      : ", and " +
        String(loose) +
        (loose === 1 ? " file was" : " files were") +
        " in no repository";
  return (
    lead +
    where +
    also +
    (theirs.every((l) => l.download === null)
      ? ". githost couldn't get it off its machine either, and keeps it until you delete it"
      : ". Download it within 30 days")
  );
}

export {
  drop,
  lineFor,
  note,
  notice,
  open,
  peopleOf,
  reads,
  remove,
  requireAgent,
  tell,
  view,
};
