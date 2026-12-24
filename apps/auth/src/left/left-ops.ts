// The left aspect's ops (githost#780), at a retired agent's object. What its own machine at githost couldn't save is
// noted as the machine answers the retire (`note`), and then, a row at a time off the queue: whoever can open it is
// found and told, and its 30 days begin (`tell`); its people get their one notification (`line`); and it goes (`drop`).
// Nothing is deleted before somebody who can open it was told: the machine has the only copy.
//
// Who may have it, asked again at each request:
// - a repository's: who retired the agent and the person it answers to, each only while they may read that
//   repository, since retiring an agent never gave anyone its repositories, and only while they're in the organization
//   it's in;
// - where none of those could when they were told, or whoever could has left, or the repository is gone (`isPassedOn`):
//   the agent's owner, for a repository in its own account (`ours`, compared by id, since a login may be somebody
//   else's now); and for any other, as the files in no repository. Never whoever owns that other account: a
//   repository's name is only what the clone's remote says, and they have nothing to do with the agent;
// - the files in no repository: the person it answers to alone, since they may hold that person's secret, or an
//   organization's owners once that person has left it;
// - deleting goes with downloading, so nobody deletes what they couldn't have looked at. No agent does either.
// Somebody told who only loses the repository later has nothing of it, and it goes at its time.
// Anyone else isn't told there's any.
import type { Response as WorkersResponse } from "@cloudflare/workers-types";
import {
  accountByLogin,
  accountsByIds,
  isAgentId,
  repoByName,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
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
 * download and the machine is worth asking again. `kept` null: the machine never came up to say. `rest`: what it says
 * of everything else, `saved` where that's on githost and `none` where its folder wasn't there.
 */
function note(
  context: Account.Context,
  runner: string,
  kept: readonly Inbound.KeptWork[] | null,
  why: string,
  rest: "saved" | "none" | "unsaved",
): boolean {
  const { sql } = context;
  // What's said of the whole folder has the name of a clone at its top: one row, of the one that names a repository.
  const byFolder = new Map<string, Inbound.KeptWork>();
  for (const k of (kept ?? []).filter(Inbound.isUnsaved))
    if ((byFolder.get(k.repo)?.repository ?? null) === null)
      byFolder.set(k.repo, k);
  const unsaved = [...byFolder.values()];
  const rows =
    unsaved.length > 0
      ? unsaved.map((k) => ({
          folder: k.repo,
          repository: k.repository ?? null,
          why: k.notes[0] ?? why,
          download:
            k.download === undefined
              ? null
              : { ...k.download, missing: k.download.missing ?? null },
        }))
      : rest !== "unsaved"
        ? []
        : [{ folder: ".", repository: null, why, download: null }];
  // With no folder there, only what was said of the folder as a whole is over: it went once an earlier try was done, and
  // nothing says that what one named and couldn't save is on githost now.
  const still =
    rest === "none"
      ? LeftSql.selectAll(sql).flatMap((l) =>
          l.folder === "." ? [] : l.folder,
        )
      : [];
  if (kept !== null || rest !== "unsaved")
    settle(
      context,
      new Set([...rows.map((row) => row.folder), ...still]),
      kept ?? [],
    );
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

/** Whether some of what's left has no download yet, and its machine is still worth asking. */
const asksAgain = (context: Account.Context): boolean =>
  LeftSql.selectAll(context.sql).some(
    (left) => left.download === null && left.tries < Left.MAX_TRIES,
  );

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

/** In the caller's transaction: its machine kept a folder nothing ever ran in, which goes (`forget`). */
function queueForget(context: Account.Context, runner: string): void {
  QueueSql.ensure(
    context.sql,
    { type: "left/forget", runner },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** `left/forget`: the whole saved folder (1 call). */
async function forget(access: Access, runner: string): Promise<void> {
  await dropped(await leftCall(access, runner, "DELETE", null));
}

/** The people who may hear of it: who retired the agent, where that's a person, and the person it answers to. */
interface People {
  readonly person: number | null;
  readonly all: readonly number[];
  /** Whether the viewer asked about owns the organization the agent is in. */
  readonly owner: boolean;
  /** The agent's owner: a person, or an organization. */
  readonly ownerLogin: string;
  readonly ofOrganization: boolean;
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
  // A person's own agent: nobody leaves, and an administrator who retired it is none of its people.
  if (owner.type === "User")
    return {
      person: owner.id,
      all: [owner.id],
      ofOrganization: false,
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
    ofOrganization: true,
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
 * POST /left/reads, at a person's object: whether they may read each of these repositories, asked of it as them, or
 * it's gone. Two calls each at most (the directory, the Repo), of at most Left.SHOWN.
 */
async function reads(
  access: Account.ContextAccess,
  body: Left.ReadsBody,
): Promise<Left.Reads> {
  const { context } = access;
  const { entity } = context;
  if (entity.type !== "User") throw notFound();
  const each = body.repositories.slice(0, Left.SHOWN).map(async (full) => {
    const [owner = "", name = ""] = full.split("/");
    const repo = await repoByName(context.directory, owner, name);
    if (repo === undefined) return "gone";
    return (await CodespaceOps.askRepo(access, repo.id)) === undefined
      ? "none"
      : "reads";
  });
  return { login: entity.login, reads: await Promise.all(each) };
}

/** `left/tell`: who can open one is found, and its 30 days begin (6 calls at most). Telling its people is the next step's. */
async function tell(access: Access, folder: string): Promise<void> {
  const { context } = access;
  const agent = requireAgent(context);
  const left = LeftSql.select(context.sql, folder);
  if (left === undefined || left.openTo !== null) return;
  const { person, all, ownerLogin, ofOrganization } = await peopleOf(
    access,
    agent,
    null,
  );
  const { repository } = left;
  const logins = new Map<number, string>();
  const able: number[] = [];
  for (const id of repository === null
    ? person === null
      ? []
      : [person]
    : all) {
    const answer = await readsOf(
      access,
      id,
      repository === null ? [] : [repository],
    );
    logins.set(id, answer.login);
    if (repository === null || answer.reads[0] === "reads") able.push(id);
  }
  const ours =
    repository !== null &&
    (await accountByLogin(context.directory, repository.split("/")[0] ?? ""))
      ?.id === agent.ownerId;
  // Passed on to one person, or to the organization's owners, who hear by a notice.
  const passedTo =
    able.length > 0
      ? null
      : ours
        ? ofOrganization
          ? null
          : agent.ownerId
        : person;
  if (able.length === 0 && passedTo === null)
    await tellOwners(access, agent, left);
  const first = able[0] ?? passedTo;
  const login = first === null ? ownerLogin : (logins.get(first) ?? ownerLogin);
  const now = Date.now();
  context.storage.transactionSync(() => {
    const goesAt = left.download === null ? null : now + Left.KEEP_MS;
    LeftSql.setTold(context.sql, folder, {
      openTo: able,
      ours,
      passedTo,
      login,
      goesAt,
    });
    if (goesAt !== null)
      QueueSql.enqueue(
        context.sql,
        { type: "left/drop", folder },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: goesAt },
      );
    // Files in no repository are the page's alone to say.
    const rows = LeftSql.selectAll(context.sql);
    if (
      rows.every((l) => l.openTo !== null) &&
      rows.some((l) => !Left.isLoose(l))
    )
      queueLine(context);
  });
}

/** The owners of the agent's organization hear of work they alone can open (1 call). */
async function tellOwners(
  { context, rid }: Access,
  agent: Account.BotDef,
  left: Left.Val,
): Promise<void> {
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "left",
    aud: ["auth"],
    acting: { for: agent.ownerId },
    rid,
  });
  await LeftClient.notice(
    { AccountDomain: context.env.AccountDomain, token },
    { accountId: agent.ownerId },
    { agent: agent.login, repository: left.repository, at: Date.now() },
  );
}

/** POST /left/notices, at the agent's organization: said once for each agent and repository. */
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

/** Whether `viewer` may have one, and so delete it (the rules at the top). `has`: what they have of its repository. */
function mayOpen(
  viewer: number,
  people: People,
  left: Left.Val,
  has: Left.Has | undefined,
): boolean {
  const loose =
    people.person === null ? people.owner : viewer === people.person;
  if (left.repository === null) return loose;
  if (has === "reads" && people.all.includes(viewer)) return true;
  // Not before its people were told: whose repository it is (`ours`) is found out then.
  const { openTo } = left;
  const passedOn =
    openTo !== null &&
    (has === "gone" || !openTo.some((id) => people.all.includes(id)));
  return passedOn && (left.ours ? people.owner : loose);
}

/**
 * GET /left: what's left, as this person sees it, and nothing to anybody but the agent's people and its owner's. Two
 * steps, three calls: who's still here (2), and what they may read (1).
 */
async function view(access: Account.ContextAccess): Promise<Left.Page> {
  const { context } = access;
  const agent = requireAgent(context);
  const rows = LeftSql.selectAll(context.sql);
  const shown = rows.slice(0, Left.SHOWN);
  const principal = AccountOps.principalOf(access);
  const none = { left: [], more: 0 };
  if (
    shown.length === 0 ||
    principal?.kind !== "user" ||
    principal.token !== null
  )
    return none;
  const viewer = principal.id;
  const people = await peopleOf(access, agent, viewer);
  if (!people.owner && !people.all.includes(viewer)) return none;
  const named = shown.flatMap((l) => l.repository ?? []);
  const { reads: answers } =
    named.length === 0 ? { reads: [] } : await readsOf(access, viewer, named);
  const has = new Map(named.map((name, i) => [name, answers[i]]));
  return {
    more: rows.length - shown.length,
    left: shown.map((l) => {
      const theirs = l.repository === null ? undefined : has.get(l.repository);
      const may = mayOpen(viewer, people, l, theirs);
      // Whoever may have it reads the repository's name in it.
      const hidden = l.repository !== null && theirs !== "reads" && !may;
      return {
        id: l.id,
        folder: hidden ? "" : l.folder,
        repository: hidden ? null : l.repository,
        hidden,
        why: hidden ? null : l.why,
        bytes: l.download?.bytes ?? null,
        files: l.download?.files ?? null,
        missing: may ? (l.download?.missing ?? null) : null,
        goesAt: l.goesAt,
        may,
        who: may ? null : l.openToLogin,
      };
    }),
  };
}

/** The row this person asked for, once they may have it; 404 for anything else, whichever it was. Two calls. */
async function requireOpen(
  access: Account.ContextAccess,
  id: number,
): Promise<Left.Val> {
  const agent = requireAgent(access.context);
  AccountOps.requirePerson(access, "Downloading what an agent left");
  const viewer = AccountOps.principalOf(access)?.id;
  const left = Number.isSafeInteger(id)
    ? LeftSql.selectById(access.context.sql, id)
    : undefined;
  if (left === undefined || viewer === undefined) throw notFound();
  const people = await peopleOf(access, agent, viewer);
  // Nobody else's object is asked anything.
  if (!people.owner && !people.all.includes(viewer)) throw notFound();
  const has =
    left.repository === null
      ? undefined
      : (await readsOf(access, viewer, [left.repository])).reads[0];
  if (!mayOpen(viewer, people, left, has)) throw notFound();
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

/** GET /left/:id: the download's bytes, passed through as they come, and what to call them. Four calls. */
async function open(
  access: Account.ContextAccess,
  id: number,
): Promise<WorkersResponse> {
  const left = await requireOpen(access, id);
  if (left.download === null) throw notFound();
  const zip = await leftCall(access, left.runner, "GET", left.download.name);
  const headers = new Headers({
    "content-disposition": `attachment; filename="${fileName(access.context.entity.login, left)}"`,
  });
  for (const name of ["content-length", "content-type"]) {
    const value = zip.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Response(zip.body, { status: zip.status, headers });
}

/** "scout-site.zip": the agent, and which of its folders. */
function fileName(login: string, left: Left.Val): string {
  const what = Left.isLoose(left) ? "files" : left.folder;
  return (
    (login.slice(login.indexOf("/") + 1) + "-" + what)
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/[-.]+$/, "")
      .slice(0, 100) + ".zip"
  );
}

/** DELETE /left/:id: gone for good, by whoever may download it (5 calls). */
async function remove(
  access: Account.ContextAccess,
  id: number,
): Promise<void> {
  const left = await requireOpen(access, id);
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
    if (
      !Left.isLoose(left) &&
      !LeftSql.selectAll(sql).some((l) => !Left.isLoose(l))
    )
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

/** What one of the agent's people is told, or undefined where nothing of a repository's is left. */
function lineFor(
  agent: string,
  rows: readonly Left.Val[],
  to: number,
): string | undefined {
  const work = rows.filter((l) => !Left.isLoose(l));
  if (work.length === 0) return undefined;
  const lead = agent + " was retired with work githost couldn't save";
  const theirs = work.filter(
    (l) => l.openTo?.includes(to) === true || l.passedTo === to,
  );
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
  asksAgain,
  drop,
  forget,
  queueForget,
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
