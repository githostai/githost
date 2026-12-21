// Keeping a codespace's work once its person's access to its repository ended (githost/program#474,
// 1296-1308). It doesn't open for them from then on (codespace-open-ops.ts), and whatever wasn't pushed goes
// back to the repository for its owners: its githostd is woken once, as a job of its own (`keep`), and pushes
// to `refs/heads/ended/<login>/<codespace>/<time>` with a credential that does that alone and lasts half
// an hour (credential-ops.ts verifyCodespaceToken). It's asked again until every clone says it was kept or had
// nothing to keep. Kept, the codespace goes ENDED_KEPT_MS after access ended; not kept, its disk is held KEPT_MS
// from then, the longest any saved disk lasts, and no longer (codespace-sql.ts setExpiry). Its person and its
// repository's owners are told as it first couldn't be kept (a refusal, or no answer by its credential's end),
// two days before it goes (codespace-act-ops.ts expire), and as it goes; its person once more as it's kept.
// Access back before then, it's theirs as it was, and nothing is kept.
import { gitIdentity } from "@githost/lib/git-identity";
import { HttpError } from "@githost/lib/http-error";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import type * as Account from "../account/account.ts";
import * as Credential from "../credential/credential.ts";
import * as NoticeClient from "../notice/notice-client.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import { signService } from "../sign.ts";
import * as CodespaceActor from "./codespace-actor.ts";
import * as CodespaceOps from "./codespace-ops.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as Codespace from "./codespace.ts";

/** A keep's ref's time, as an ended agent's is: `yyyymmddThhmmssZ` (repo's can.ts ENDED_TIME). */
function endedTime(now: number): string {
  return new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
}

/**
 * In the caller's transaction, as its access is found ended: one keep for `c`, unless it has one. Whether
 * this made it, so its asking is queued.
 */
function open(
  context: Account.Context,
  c: Codespace.Val,
  now: number,
): string | undefined {
  const person = CodespaceOps.livePerson(context);
  if (person === undefined) return undefined;
  const id = crypto.randomUUID();
  return CodespaceSql.openKeep(context.sql, {
    id,
    codespaceId: c.id,
    ref:
      "refs/heads/ended/" + person.login + "/" + c.name + "/" + endedTime(now),
  })
    ? id
    : undefined;
}

/**
 * Ask codespace's queue to keep its work (1 call), with a credential made now, which replaces any before.
 * Answers when to look again: nothing more when it's kept, gone, or its person is; else once the credential
 * has run out, when an answer should have come. Throws when the queue can't be asked.
 */
async function ask(
  context: Account.Context,
  id: string,
  now: number,
): Promise<number | undefined> {
  const { sql, env, entity } = context;
  const keep = CodespaceSql.selectKeep(sql, id);
  const c =
    keep === undefined
      ? undefined
      : CodespaceSql.selectById(sql, keep.codespaceId);
  const person = CodespaceOps.livePerson(context);
  if (
    keep === undefined ||
    keep.keptAt !== null ||
    c === undefined ||
    person === undefined
  )
    return undefined;
  // Its last credential ran out with no answer: that's a failure to keep it, told as one.
  if (keep.tokenEndsAt !== null && keep.tokenEndsAt <= now)
    context.storage.transactionSync(() => {
      failed(context, keep, c, "its codespace didn't answer", now);
    });
  const token = Credential.mint("m", entity.accountId);
  const hash = await Credential.hash(token);
  const endsAt = now + Codespace.KEEP_TOKEN_MS;
  context.storage.transactionSync(() => {
    CodespaceSql.setKeepToken(sql, id, hash, endsAt);
  });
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
      ref: keep.ref,
      token,
      author: gitIdentity(person.login, person.accountId, env.PUBLIC_ORIGIN),
    },
  );
  return endsAt;
}

const DAY_MS = 24 * 60 * 60_000;

/** "in about 3 days", "in about a day". */
function inDays(at: number, now: number): string {
  const days = Math.max(1, Math.round((at - now) / DAY_MS));
  return "in about " + (days === 1 ? "a day" : String(days) + " days");
}

/**
 * In the caller's transaction: `keep` of `c` couldn't be kept, `why`. Kept with it; the first time, its
 * person and its repository's owners are told, while its disk is there to keep.
 */
function failed(
  context: Account.Context,
  keep: CodespaceSql.Keep,
  c: Codespace.Val,
  why: string,
  now: number,
): void {
  const { sql } = context;
  const reason = why.slice(0, Codespace.SAVE_WHY_MAX);
  CodespaceSql.failKeep(sql, keep.id, reason, now);
  if (keep.failedAt !== null) return;
  const at = c.expiresAt ?? now;
  NoticeOps.record(
    context,
    "codespace-unsaved:" + keep.id,
    "Your access to the repository of your codespace " +
      c.displayName +
      " ended, and what you hadn't pushed couldn't be saved to the repository yet (" +
      reason +
      "). githost tries again until the codespace is deleted, " +
      inDays(at, now) +
      ", and the repository's owners have been told.",
    "/codespaces",
    now,
  );
  tellOwners(context, c, { ...keep, failed: reason }, "failed", at, now);
}

/** In the caller's transaction: its repository's owner is told of `keep` (a message, 1 call). */
function tellOwners(
  context: Account.Context,
  c: Codespace.Val,
  keep: Pick<CodespaceSql.Keep, "ref" | "failed">,
  kind: Codespace.SaveKind,
  at: number,
  now: number,
): void {
  const { entity } = context;
  if (c.on === null || c.on.ownerId === entity.accountId) return;
  CodespaceActor.queueSaveNotice(
    context.sql,
    c.on.ownerId,
    { kind, login: entity.login, ref: keep.ref, why: keep.failed ?? "", at },
    now,
  );
}

/** POST /notices/codespace-save at owner `ownerId` (1 call). Throws as it fails. */
async function tellOwner(
  context: Account.Context,
  ownerId: number,
  notice: Codespace.SaveNotice,
): Promise<void> {
  const { env } = context;
  await NoticeClient.codespaceSaveNotice(
    {
      AccountDomain: env.AccountDomain,
      token: await signService({
        keys: env.SERVICE_KEYS,
        purpose: "codespace-save",
        aud: ["auth"],
        acting: { for: ownerId },
        rid: crypto.randomUUID(),
      }),
    },
    { accountId: ownerId },
    notice,
  );
}

type Clone = Codespace.KeepClone;

const MAX_CLONES = 64;
const MAX_FIELD = 1000;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const isField = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && v.length <= MAX_FIELD;

const isRepository = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(v);

/** A clone's remote, for its person: "owner/name", or its URL; "a clone at <path>" with neither. */
const nameOf = (one: Clone): string =>
  "repository" in one
    ? one.repository
    : "url" in one
      ? one.url
      : "a clone at " + one.path;

/** "a", "a and b", "a, b and c". */
function listed(names: readonly string[]): string {
  const last = names.at(-1) ?? "";
  return names.length < 2
    ? last
    : names.slice(0, -1).join(", ") + " and " + last;
}

/** The body of POST /codespaces/keep/:id, each kept ref being `ref` or `<ref>-<folder>`. */
function answerOf(body: unknown, ref: string): Codespace.KeepAnswer {
  const record = typeof body === "object" && body !== null ? body : {};
  const failed: unknown = Reflect.get(record, "failed");
  if (failed !== undefined && !isField(failed))
    throw invalid("failed must say why");
  const clones = clonesOf(Reflect.get(record, "clones"), ref);
  return failed === undefined ? { clones } : { clones, failed };
}

function clonesOf(clones: unknown, ref: string): readonly Clone[] {
  if (!Array.isArray(clones) || clones.length > MAX_CLONES)
    throw invalid("clones must be a list of at most " + String(MAX_CLONES));
  return clones.map((one: unknown): Clone => {
    if (typeof one !== "object" || one === null)
      throw invalid("each clone must be an object");
    const path: unknown = Reflect.get(one, "path");
    if (!isField(path)) throw invalid("each clone needs its path");
    const kept: unknown = Reflect.get(one, "kept");
    const failed: unknown = Reflect.get(one, "failed");
    const unkept: unknown = Reflect.get(one, "unkept");
    const repository: unknown = Reflect.get(one, "repository");
    const url: unknown = Reflect.get(one, "url");
    if (repository !== undefined && !isRepository(repository))
      throw invalid("repository is owner/name");
    if (url !== undefined && (!isField(url) || repository !== undefined))
      throw invalid("url is a remote's, without a repository");
    const where: Codespace.KeepWhere = isRepository(repository)
      ? { repository }
      : isField(url)
        ? { url }
        : {};
    if (typeof kept === "object" && kept !== null) {
      const at: unknown = Reflect.get(kept, "ref");
      const sha: unknown = Reflect.get(kept, "sha");
      if (
        !isField(at) ||
        !(at === ref || at.startsWith(ref + "-")) ||
        !isField(sha)
      )
        throw invalid(
          "kept must be {ref, sha}, at the keep's ref or one beginning with it and -",
        );
      return { path, ...where, kept: { ref: at, sha } };
    }
    if (Reflect.get(one, "nothing") === true)
      return { path, ...where, nothing: true };
    if (isField(failed)) return { path, ...where, failed };
    if (isField(unkept)) return { path, ...where, unkept };
    throw invalid("each clone is kept, nothing, failed or unkept");
  });
}

/**
 * POST /codespaces/keep/:id: its githostd's answer, as the codespace's runner. Every clone kept or with
 * nothing to keep, it's kept: no credential of it is good after, it may be deleted when its time comes, and its
 * person is told once. One that failed leaves it to be asked again (its message's next look), its disk kept.
 */
function answer(
  access: Account.ContextAccess,
  id: string,
  body: unknown,
): void {
  const { context, caller } = access;
  const { sql } = context;
  const keep = CodespaceSql.selectKeep(sql, id);
  if (
    keep === undefined ||
    caller.kind !== "claims" ||
    caller.opened.claims.kind !== "runner" ||
    caller.opened.claims.owner !== context.entity.accountId ||
    caller.opened.claims.runner !== keep.codespaceId
  )
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const said = answerOf(body, keep.ref);
  const { clones } = said;
  if (keep.keptAt !== null) return;
  const now = Date.now();
  // A clone that failed holds it: nothing githost can take goes unsaved. One it can't take (unkept) is
  // named to its person as it's kept, and goes with its disk.
  const why =
    said.failed ??
    clones.flatMap((one) => ("failed" in one ? [one.failed] : []))[0];
  const savedAs =
    clones.flatMap((one) => ("kept" in one ? [one.kept.ref] : []))[0] ?? null;
  const unkept = [
    ...new Set(clones.flatMap((one) => ("unkept" in one ? [nameOf(one)] : []))),
  ];
  context.storage.transactionSync(() => {
    const c = CodespaceSql.selectById(sql, keep.codespaceId);
    if (why !== undefined) {
      CodespaceSql.answerKeep(sql, id, JSON.stringify(said));
      if (c !== undefined) failed(context, keep, c, why, now);
      return;
    }
    CodespaceSql.answerKeep(sql, id, JSON.stringify(said), now);
    CodespaceSql.setSavedAs(sql, keep.codespaceId, savedAs);
    CodespaceSql.setExpiry(sql, keep.codespaceId);
    if (c === undefined) return;
    NoticeOps.record(
      context,
      "codespace-kept:" + id,
      "Your access to the repository of your codespace " +
        c.displayName +
        " ended, so it closed. " +
        (savedAs === null
          ? "It held nothing you hadn't pushed there."
          : "What you hadn't pushed was saved at " +
            savedAs.slice("refs/heads/".length) +
            " in " +
            listed([
              ...new Set(
                clones.flatMap((one) => ("kept" in one ? [nameOf(one)] : [])),
              ),
            ]) +
            ".") +
        (unkept.length === 0
          ? ""
          : " Work you hadn't pushed in " +
            listed(unkept) +
            " couldn't be saved to githost, and goes with the codespace.") +
        " If your access comes back within 7 days, you'll find it as you left it.",
      "/codespaces",
      now,
    );
  });
}

export { answer, ask, inDays, open, tellOwner, tellOwners };
