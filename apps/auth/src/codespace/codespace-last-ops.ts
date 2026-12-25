// What only a codespace has, saved before it's deleted for its age (githost/githost#925). Nobody pressed that delete, so
// nothing goes with it: three days before, or as it's due where it's kept for less, its githostd is woken once from its
// saved disk, as a job of its own (`keep` with `downloads`), and sends all that was never pushed, its person's and its
// agents', as ZIPs (crates/githostd/src/last_zips.rs). Nothing is pushed, and nobody but its person can open one.
//
// It's up for that alone. Nobody gets in, it's given no secret and no credential, and its setup doesn't run
// (Codespace.closedBy, while `askedUntil` is set and as it goes down after); it asks for no minutes and no place. It isn't a use of it, so what its
// machine says of itself then changes nothing kept here (`hears`), its time least of all. Its person's start, or an
// agent's, comes after it's down again, and then the downloads go: everything in them is on its disk.
//
// One that couldn't be saved is asked again a day on, then after twice as long each time, its delete waiting LAST_MOST_MS
// at most, and its person hears the first time. Once saved they hear what there is and until when, DOWNLOAD_KEPT_MS on, whatever becomes of the codespace.
//
// Who may open one, asked again each time (`requireDownload`): the codespace's person, by a full credential, and never an
// agent, a fine-grained token, a repository's or an organization's owner, or an administrator who stepped in. One of a
// repository's work also takes that they may read that repository now, by its id; where it's deleted, that it was theirs,
// or that they're still in the organization it was in.
import { wordsShown } from "@githost/lib/failure-line";
import type { Response as WorkersResponse } from "@cloudflare/workers-types";
import {
  accountsByLogins,
  reposByIds,
  reposByNames,
} from "@githost/directory/read";
import { gitIdentity } from "@githost/lib/git-identity";
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import type { MachineState } from "@githost/lib/machine-state";
import { inAgentFolder, inWords } from "@githost/lib/machine-unpushed";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import * as TenantClient from "@githost/repo/tenant";
import * as AccountOps from "../account/account-ops.ts";
import type * as Account from "../account/account.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import { signService } from "../sign.ts";
import * as CodespaceActor from "./codespace-actor.ts";
import * as CodespaceLastSql from "./codespace-last-sql.ts";
import * as CodespaceOps from "./codespace-ops.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as Codespace from "./codespace.ts";

const DAY_MS = 24 * 60 * 60_000;
/** How long after an answer that machine's last words may still come. */
const CLOSING_MS = 5 * 60_000;
/** How soon a start that waits for that looks again, at the earliest. */
const WAIT_MS = 30_000;
/** How many downloads a notice names. */
const NAMED = 3;
/** Downloads a page shows. */
const SHOWN = 100;

const notFound = (): HttpError =>
  new HttpError({
    status: 404,
    type: "not-found",
    message: "There's nothing of that here to download",
  });

/** In the caller's transaction: the next whose files are to be saved begins, if one is due. */
function begin(context: Account.Context, now: number): void {
  const { sql, entity } = context;
  const c = CodespaceLastSql.takeDue(sql, now);
  // A closed account's has nobody to open a download, and one whose access came back late has no disk left.
  if (
    c === undefined ||
    c.expiresAt === null ||
    c.accessEndedAt !== null ||
    entity.retiredAt !== null ||
    CodespaceSql.cameBackLate(sql, c.id)
  )
    return;
  const id = crypto.randomUUID();
  CodespaceLastSql.insert(sql, c.id, id, c.expiresAt);
  CodespaceActor.queueLast(sql, id, now);
}

/**
 * One is asked for its files (1 call), and looked at again once an answer should have come; or, that time over, it's
 * asked later. Undefined: nothing more is to be asked. Throws when its queue can't be asked.
 */
async function ask(
  context: Account.Context,
  id: string,
  now: number,
): Promise<number | undefined> {
  const { sql, env, entity } = context;
  const last = CodespaceLastSql.select(sql, id);
  const c =
    last === undefined
      ? undefined
      : CodespaceSql.selectById(sql, last.codespaceId);
  if (last === undefined || last.doneAt !== null || c === undefined)
    return undefined;
  // Its access ended meanwhile, and what's kept then is codespace-keep-ops.ts's.
  if (c.accessEndedAt !== null || entity.type !== "User") {
    CodespaceLastSql.remove(sql, c.id);
    return undefined;
  }
  if (last.askedUntil !== null) {
    if (last.askedUntil > now) return last.askedUntil;
    context.storage.transactionSync(() => {
      CodespaceLastSql.setClosing(sql, id, now + CLOSING_MS);
      failed(context, last, c, "its codespace didn't answer", now);
      if (wantsUp(context, c.id)) drop(context, c.id);
    });
    return now + Codespace.lastAgainMs(last.tries + 1);
  }
  const again =
    last.failedAt === null
      ? now
      : last.failedAt + Codespace.lastAgainMs(last.tries);
  if (again > now) return again;
  // Its delete waits no longer (codespace-sql.ts listExpired).
  if (last.dueAt + Codespace.LAST_MOST_MS <= now) return undefined;
  const until = now + Codespace.LAST_ASKED_MS;
  CodespaceLastSql.setAsked(sql, id, until);
  try {
    await RunnerQueueClient.keepCodespace(
      {
        RunnerQueueDomain: env.RunnerQueueDomain,
        token: await signService({
          keys: env.SERVICE_KEYS,
          purpose: "codespace",
          aud: ["repo"],
          acting: { for: entity.accountId },
          rid: crypto.randomUUID(),
        }),
      },
      { runnerId: c.id },
      {
        id,
        downloads: c.displayName,
        author: gitIdentity(entity.login, entity.accountId, env.PUBLIC_ORIGIN),
      },
    );
  } catch (error) {
    // It may have been taken all the same, so what its machine says is still that one's for a while.
    CodespaceLastSql.setClosing(sql, id, now + CLOSING_MS);
    throw error;
  }
  console.log("codespace/last: began", c.id);
  return until;
}

/** Whether its person, or an agent, has asked for it since it was last down. */
function wantsUp(context: Account.Context, id: string): boolean {
  return CodespaceSql.selectById(context.sql, id)?.state === "Queued";
}

/** In the caller's transaction: it couldn't all be saved, `why` (for the logs). Its person hears the first time. */
function failed(
  context: Account.Context,
  last: CodespaceLastSql.Last,
  c: Codespace.Val,
  why: string,
  now: number,
): void {
  console.error("codespace/last: not saved", c.id, wordsShown(why));
  CodespaceLastSql.setFailed(
    context.sql,
    last.id,
    why.slice(0, Codespace.SAVE_WHY_MAX),
    now,
  );
  if (last.failedAt !== null) return;
  NoticeOps.record(
    context,
    "codespace-last:" + last.id + ":failed",
    "Nobody has used your codespace " +
      c.displayName +
      " for a while, so githost deletes it, but couldn't save the work in it that was never pushed. " +
      "It goes on trying for 30 days, and keeps the codespace until then. " +
      "Open the codespace to keep it.",
    "/codespaces/" + c.name,
    now,
  );
}

/**
 * In the caller's transaction: somebody uses it, so nothing is saved for its delete, and what was is on its disk. Not
 * while its machine is up for that: once it's down, `hears` and `answer` come here.
 */
function used(context: Account.Context, id: string, now: number): void {
  const last = CodespaceLastSql.selectOf(context.sql, id);
  if (last === undefined || last.askedUntil !== null) return;
  drop(context, id, (last.closingUntil ?? 0) > now);
}

/** Until when a start of `id` waits for its machine to be down after its files were saved; undefined: it needn't. */
function waits(
  context: Account.Context,
  id: string,
  now: number,
): number | undefined {
  const last = CodespaceLastSql.selectOf(context.sql, id);
  const until = last?.askedUntil ?? last?.closingUntil ?? 0;
  return last?.askedUntil != null || until > now
    ? Math.max(until, now + WAIT_MS)
    : undefined;
}

function drop(
  context: Account.Context,
  id: string,
  closing: boolean = true,
): void {
  const { sql } = context;
  if (CodespaceLastSql.removeDownloads(sql, id))
    CodespaceActor.queueDrop(sql, id, Date.now());
  // Its machine's last words are still to come: the row goes with them.
  if (!closing) CodespaceLastSql.remove(sql, id);
}

/**
 * In the caller's transaction: whether what a codespace's machine said of its state is its own, and kept. Up only to have
 * its files saved, and until it's down after that, it isn't. Its person's start waited for that: it's asked again.
 */
function hears(
  context: Account.Context,
  id: string,
  state: MachineState,
  now: number,
): boolean {
  const { sql } = context;
  const last = CodespaceLastSql.selectOf(sql, id);
  if (last === undefined) return true;
  if (last.askedUntil !== null) return false;
  const down = state === "Shutdown" || state === "Failed";
  if (last.closingUntil !== null && last.closingUntil > now) {
    // A new machine's first word.
    if (state === "Starting" || state === "Queued") {
      CodespaceLastSql.setClosed(sql, last.id);
      used(context, id, now);
      return true;
    }
    if (down) {
      CodespaceLastSql.setClosed(sql, last.id);
      if (wantsUp(context, id)) {
        used(context, id, now);
        CodespaceActor.queueAsk(sql, id, now);
      }
    }
    return false;
  }
  // Down as it was: told again, that begins no new time.
  if (down) {
    const c = CodespaceSql.selectById(sql, id);
    return c === undefined || !(c.state === "Shutdown" || c.state === "Failed");
  }
  used(context, id, now);
  return true;
}

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

const isText = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && v.length <= 1_000;

/** A repository's address on githost, or its wiki's, which goes by the repository. */
const REPOSITORY =
  /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100}?)(?:\.wiki)?$/;

type Sent = Omit<
  Codespace.Download,
  "id" | "runner" | "codespace" | "repoId" | "repoOwnerId" | "madeAt" | "goesAt"
>;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

function sentOf(v: unknown): Sent {
  const get = (name: string): unknown => Reflect.get(Object(v), name);
  const name = get("name");
  const bytes = get("bytes");
  const files = get("files");
  const commits = get("commits");
  const missing = get("missing");
  const filesOnly = get("filesOnly") ?? false;
  const path = get("path") ?? null;
  const agent = get("agent") ?? null;
  const repository = get("repository") ?? null;
  if (
    typeof name !== "string" ||
    !Inbound.LEFT_NAME.test(name) ||
    !isCount(bytes) ||
    !isCount(files) ||
    !isCount(commits) ||
    !isCount(missing) ||
    typeof filesOnly !== "boolean" ||
    !(path === null || isText(path)) ||
    !(agent === null || isText(agent)) ||
    !(repository === null || typeof repository === "string")
  )
    throw invalid(
      "a download is {name, bytes, files, commits, missing, filesOnly?, path?, agent?, repository?}",
    );
  return {
    name,
    bytes,
    files,
    commits,
    missing,
    filesOnly,
    path,
    agent,
    // Whatever a clone's address says: an odd one stops none of the others (`whose`).
    repository: repository?.slice(0, 200) ?? null,
  };
}

/** `body` as an answer, or undefined where it's a keep's of another kind. */
function answerOf(body: unknown):
  | {
      readonly downloads: readonly Sent[];
      readonly failed: string | undefined;
    }
  | undefined {
  const downloads: unknown = Reflect.get(Object(body), "downloads");
  if (downloads === undefined) return undefined;
  if (!Array.isArray(downloads) || downloads.length > Codespace.MAX_DOWNLOADS)
    throw invalid(
      "downloads is a list of at most " + String(Codespace.MAX_DOWNLOADS),
    );
  const failed: unknown = Reflect.get(Object(body), "failed");
  if (failed !== undefined && typeof failed !== "string")
    throw invalid("failed must say why");
  // Clones first, those with the most in them before the rest: how the notice names them, and the page lists them.
  const inOrder = downloads.map(sentOf).toSorted((a, b) => {
    const kind = Number(a.path === null) - Number(b.path === null);
    if (kind !== 0) return kind;
    return a.commits === b.commits ? b.files - a.files : b.commits - a.commits;
  });
  return { downloads: inOrder, failed };
}

type Whose = {
  readonly repoId: number | null;
  readonly ownerId: number | null;
};

/**
 * What each clone's address names now (2 calls at most): the repository, under a name it had before too; else whose it
 * would be, by the address's first part, an old login of theirs too, since one that's deleted leaves only that.
 */
async function whose(
  context: Account.Context,
  addresses: readonly string[],
): Promise<ReadonlyMap<string, Whose>> {
  const of = new Map<string, Whose>();
  const named = [...new Set(addresses)].flatMap((address) => {
    const [, owner, name] = REPOSITORY.exec(address) ?? [];
    return owner === undefined || name === undefined
      ? []
      : [{ address, owner, name }];
  });
  if (named.length > 0)
    for (const [i, repo] of (
      await reposByNames(context.directory, named)
    ).entries()) {
      const address = named[i]?.address;
      if (address !== undefined && repo !== undefined)
        of.set(address, { repoId: repo.id, ownerId: repo.ownerId });
    }
  const ownerOf = (address: string): string => address.split("/")[0] ?? "";
  const rest = addresses.filter((a) => !of.has(a) && ownerOf(a) !== "");
  if (rest.length === 0) return of;
  const owners = await accountsByLogins(context.directory, [
    ...new Set(rest.map(ownerOf)),
  ]);
  for (const address of rest) {
    const owner = owners.get(ownerOf(address).toLowerCase());
    if (owner !== undefined)
      of.set(address, { repoId: null, ownerId: owner.id });
  }
  return of;
}

/**
 * POST /codespaces/keep/:id with `downloads`: its githostd sent what only it had, or `failed` says why not all of it. Each
 * clone's repository is found by its name now, whose id decides who may open it after (`whose`, 2 calls). A clone has only
 * that name: where the repository was deleted and another made with the same one, it's the other that's asked about, as
 * nothing here could tell them apart.
 */
async function answer(
  access: Account.ContextAccess,
  id: string,
  body: unknown,
): Promise<boolean> {
  const said = answerOf(body);
  if (said === undefined) return false;
  const { context, caller } = access;
  const { sql, entity } = context;
  const asked = (): CodespaceLastSql.Last => {
    const last = CodespaceLastSql.select(sql, id);
    if (
      last === undefined ||
      caller.kind !== "claims" ||
      caller.opened.claims.kind !== "runner" ||
      caller.opened.claims.owner !== entity.accountId ||
      caller.opened.claims.runner !== last.codespaceId
    )
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
    return last;
  };
  asked();
  const of = await whose(
    context,
    said.downloads.flatMap((d) => d.repository ?? []),
  );
  context.storage.transactionSync(() => {
    const now = Date.now();
    const last = asked();
    // Answered before, or asked for no more: it goes to sleep all the same.
    if (last.askedUntil === null) return;
    CodespaceLastSql.setClosing(sql, id, now + CLOSING_MS);
    const c = CodespaceSql.selectById(sql, last.codespaceId);
    if (c === undefined) return;
    for (const d of said.downloads) {
      const repo = d.repository === null ? undefined : of.get(d.repository);
      CodespaceLastSql.putDownload(sql, {
        ...d,
        runner: c.id,
        codespace: c.displayName,
        repoId: repo?.repoId ?? null,
        repoOwnerId: repo?.ownerId ?? null,
        madeAt: now,
      });
    }
    if (wantsUp(context, c.id)) {
      drop(context, c.id);
      return;
    }
    if (said.failed !== undefined) {
      failed(context, last, c, said.failed, now);
      return;
    }
    CodespaceLastSql.setDone(sql, id, now);
    console.log("codespace/last: saved", c.id, said.downloads.length);
    // What an earlier try sent and this one didn't is in this one's: its bytes go with the rest.
    CodespaceLastSql.removeOthers(sql, c.id, now);
    tell(context, last, c, now);
    CodespaceActor.queueExpiry(sql);
  });
  return true;
}

const counted = (n: number, one: string): string =>
  String(n) + " " + one + (n === 1 ? "" : "s");

/** A repository githost doesn't know, by its folder: in an agent's, as "its folder notes" where that agent left it. */
function folderNamed(path: string, agent: string | null): string {
  const at = inAgentFolder(path);
  if (at === undefined) return path;
  return agent === null
    ? at.rest + " in " + at.agent + "'s folder"
    : "its folder " + at.rest;
}

/** "builder-7 left 3 commits and 2 files in heron/atlas". */
function named(d: Codespace.Download, login: string): string {
  const what = [
    ...(d.commits === 0 ? [] : [counted(d.commits, "commit")]),
    ...(d.files === 0 ? [] : [counted(d.files, "file")]),
  ];
  return (
    (d.agent === null || d.agent === login ? "you" : d.agent) +
    " left " +
    (what.length === 0 ? "work" : inWords(what)) +
    (d.path === null
      ? " in no repository"
      : " in " + (d.repository ?? folderNamed(d.path, d.agent))) +
    (d.filesOnly
      ? ", whose commits couldn't be read, so all its files are saved without them"
      : "")
  );
}

/** In the caller's transaction: its person hears what there is to download, and it goes 30 days on. Nothing: no word. */
function tell(
  context: Account.Context,
  last: CodespaceLastSql.Last,
  c: Codespace.Val,
  now: number,
): void {
  const { sql, entity } = context;
  const downloads = CodespaceLastSql.downloadsOf(sql, c.id);
  if (downloads.length === 0) return;
  CodespaceLastSql.setGoes(sql, c.id, now + Codespace.DOWNLOAD_KEPT_MS);
  const left = (c.expiresAt ?? now) - now;
  const days = Math.round(left / DAY_MS);
  const more = downloads.length - NAMED;
  const missing = downloads.reduce((n, d) => n + d.missing, 0);
  NoticeOps.record(
    context,
    "codespace-last:" + last.id,
    (days < 1
      ? "Your codespace " +
        c.displayName +
        " is deleted now, as nobody had used it for as long as you keep one. "
      : "Your codespace " +
        c.displayName +
        " is deleted in about " +
        (days === 1 ? "a day" : String(days) + " days") +
        ", as nobody has used it for a while. Open it to keep it as it is. ") +
      "Work in it was never pushed, so githost saved it for you to download, for 30 days: " +
      downloads
        .slice(0, NAMED)
        .map((d) => named(d, entity.login))
        .join("; ") +
      (more > 0 ? "; and " + String(more) + " more" : "") +
      "." +
      (missing === 0
        ? ""
        : " " +
          String(missing) +
          (missing === 1 ? " file or folder" : " files or folders") +
          " couldn't be read, and " +
          (missing === 1 ? "isn't" : "aren't") +
          " in them.") +
      Codespace.unbegunWords(c),
    "/codespaces#downloads",
    now,
  );
}

/** In the caller's transaction: what its person's told of `c`, soon deleted: nothing more where that said it. */
function told(context: Account.Context, c: Codespace.Val): boolean {
  const last = CodespaceLastSql.selectOf(context.sql, c.id);
  if (last === undefined) return false;
  return last.doneAt === null
    ? last.failedAt !== null
    : CodespaceLastSql.downloadsOf(context.sql, c.id).length > 0;
}

/** Whether it was looked through, so what its machine said was never pushed is no longer the word on that. */
const lookedThrough = (context: Account.Context, c: Codespace.Val): boolean =>
  CodespaceLastSql.selectOf(context.sql, c.id)?.doneAt != null;

/**
 * In the caller's transaction, as `c` is deleted for its age: its person hears where what was only there couldn't be
 * saved. With nothing of it to download, whatever a try sent and never said goes too.
 */
function goes(context: Account.Context, c: Codespace.Val, now: number): void {
  const last = CodespaceLastSql.selectOf(context.sql, c.id);
  if (last === undefined) return;
  const some = CodespaceLastSql.downloadsOf(context.sql, c.id).length > 0;
  if (!some) CodespaceActor.queueDrop(context.sql, c.id, now);
  if (last.doneAt !== null) return;
  if (some)
    CodespaceLastSql.setGoes(
      context.sql,
      c.id,
      now + Codespace.DOWNLOAD_KEPT_MS,
    );
  NoticeOps.record(
    context,
    "codespace-last:" + last.id + ":gone",
    "Your codespace " +
      c.displayName +
      " is deleted now, as nobody had used it. githost tried for 30 days to save the work in it that was never pushed, and couldn't" +
      (some
        ? " save all of it. What it saved is there to download for 30 days."
        : "."),
    some ? "/codespaces#downloads" : "/codespaces",
    now,
  );
}

/** In the caller's transaction: a codespace is deleted, and not for its age: its downloads go with it. */
function removed(context: Account.Context, id: string): void {
  if (CodespaceLastSql.removeDownloads(context.sql, id))
    CodespaceActor.queueDrop(context.sql, id, Date.now());
}

/** In the caller's transaction: the next downloads whose time is up go. */
function over(context: Account.Context, now: number): void {
  const runner = CodespaceLastSql.selectOver(context.sql, now);
  if (runner !== undefined) removed(context, runner);
}

/** All of `runner`'s downloads, or one by name: asked of its queue (1 call). */
async function call(
  context: Account.Context,
  runner: string,
  method: "GET" | "DELETE",
  name: string | null,
): Promise<WorkersResponse> {
  return await RunnerQueueClient.left(
    {
      RunnerQueueDomain: context.env.RunnerQueueDomain,
      token: await signService({
        keys: context.env.SERVICE_KEYS,
        purpose: "left",
        aud: ["repo"],
        acting: { for: context.entity.accountId },
        rid: crypto.randomUUID(),
      }),
    },
    { runnerId: runner },
    method,
    name,
  );
}

/** `codespace/drop`: the bytes of `runner`'s downloads, unless it has made others since (1 call). */
async function dropped(
  context: Account.Context,
  runner: string,
): Promise<void> {
  if (CodespaceLastSql.downloadsOf(context.sql, runner).length > 0) return;
  await settled(await call(context, runner, "DELETE", null));
}

async function settled(response: WorkersResponse): Promise<void> {
  await response.body?.cancel();
  if (!response.ok && response.status !== 404)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "githost couldn't delete it just now: try again in a minute",
    });
}

/** GET /codespaces/downloads: this person's, and nothing to anybody else. */
function list(
  access: Account.ContextAccess,
): readonly Codespace.DownloadSeen[] {
  CodespaceOps.requirePerson(access);
  const { sql } = access.context;
  const there = new Map<string, string | null>();
  return CodespaceLastSql.listDownloads(sql, Date.now(), SHOWN).map((d) => {
    const name =
      there.get(d.runner) ??
      CodespaceSql.selectById(sql, d.runner)?.name ??
      null;
    there.set(d.runner, name);
    return { ...d, there: name };
  });
}

/**
 * The one asked for, once its person may have it: 404 for anybody else and for any other, whichever it was. The
 * repository, asked as them (1); where they can't read it, whether it's still there (1), and then whether they're in the
 * organization it was in (1). One that can't be asked throws, so nothing unknown passes for a yes.
 */
async function requireDownload(
  access: Account.ContextAccess,
  id: number,
): Promise<Codespace.Download> {
  const { context, rid } = access;
  const { entity } = context;
  AccountOps.requirePerson(access, "Downloading what a codespace had");
  CodespaceOps.requirePerson(access);
  const download = Number.isSafeInteger(id)
    ? CodespaceLastSql.selectDownload(context.sql, id)
    : undefined;
  if (
    download === undefined ||
    download.goesAt === null ||
    download.goesAt <= Date.now()
  )
    throw notFound();
  const { repository, repoId, repoOwnerId } = download;
  if (repository === null) return download;
  if (repoId !== null) {
    if ((await CodespaceOps.askRepo(access, repoId)) !== undefined)
      return download;
    if ((await reposByIds(context.directory, [repoId])).has(repoId))
      throw notFound();
  }
  if (repoOwnerId === null) throw notFound();
  if (repoOwnerId === entity.accountId) return download;
  const { members } = await TenantClient.membersWhich(
    {
      TenantDomain: context.env.TenantDomain,
      token: await signService({
        keys: context.env.SERVICE_KEYS,
        purpose: "members",
        aud: ["repo"],
        acting: { for: entity.accountId },
        rid,
      }),
    },
    { tenantId: repoOwnerId },
    { ids: [entity.accountId] },
  );
  if (!members.includes(entity.accountId)) throw notFound();
  return download;
}

/** GET /codespaces/downloads/:id: its bytes, passed through as they come, and what to call them (4 calls at most). */
async function open(
  access: Account.ContextAccess,
  id: number,
): Promise<WorkersResponse> {
  const download = await requireDownload(access, id);
  const zip = await call(access.context, download.runner, "GET", download.name);
  const headers = new Headers({
    "content-disposition": `attachment; filename="${fileName(download)}"`,
  });
  for (const name of ["content-length", "content-type"]) {
    const value = zip.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Response(zip.body, { status: zip.status, headers });
}

/** "quiet-harbor-atlas.zip": the codespace, and which of its clones. */
function fileName(d: Codespace.Download): string {
  const what = d.path === null ? "files" : (d.path.split("/").at(-1) ?? "");
  const whose = d.agent === null ? "" : (d.agent.split("/").at(-1) ?? "") + "-";
  return (
    (d.codespace + "-" + whose + what)
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "")
      .slice(0, 100) + ".zip"
  );
}

/** DELETE /codespaces/downloads/:id: gone for good, by whoever may open it (4 calls at most). */
async function remove(
  access: Account.ContextAccess,
  id: number,
): Promise<void> {
  const download = await requireDownload(access, id);
  await settled(
    await call(access.context, download.runner, "DELETE", download.name),
  );
  CodespaceLastSql.removeDownload(access.context.sql, id);
}

export {
  answer,
  ask,
  begin,
  dropped,
  hears,
  list,
  lookedThrough,
  open,
  over,
  remove,
  removed,
  told,
  goes,
  used,
  waits,
};
