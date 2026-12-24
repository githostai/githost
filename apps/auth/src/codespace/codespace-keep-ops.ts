// Keeping a codespace's work once its person's access to its repository ended (githost/program#474,
// 1296-1308). It doesn't open for them from then on (codespace-open-ops.ts), and whatever wasn't pushed goes
// back to the repository for its owners: its githostd is woken once, as a job of its own (`keep`), and pushes
// to `refs/heads/ended/<login>/<codespace>/<time>` with a credential that does that alone and lasts half
// an hour (credential-ops.ts verifyCodespaceToken). It's asked again until every clone says it was kept or had
// nothing to keep. Kept, the codespace goes ENDED_KEPT_MS after access ended; not kept, its disk is held KEPT_MS
// from then, the longest any saved disk lasts, and no longer (codespace-sql.ts setExpiry). Its person and its
// repository's owners are told as it first couldn't be kept (a refusal, or no answer by its credential's end),
// two days before it goes (codespace-act-ops.ts expire), and as it goes; and each of them as it's kept.
// Access back before then, it's theirs as it was, and nothing is kept.
import { reposByIds } from "@githost/directory/read";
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

/** A keep's ref's time, as an ended agent's is: `yyyymmddThhmmssZ` (repo's can.ts ENDED_NAME). */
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
      // Nothing of it was kept, its own repository's work included: its owners hear.
      failed(context, keep, c, "its codespace didn't answer", [], true, now);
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
 * In the caller's transaction: `keep` of `c` couldn't be kept, `why` (its githostd's words, kept for the logs
 * and never shown), with `repositories` the clones that couldn't be by name, if it said, and `because` what
 * somebody could do something about. Kept with it. Its person is told the first time, in githost's words. Its repository's owners are told the first time `owners`
 * says a clone of their own repository couldn't be kept, and never of another's.
 */
function failed(
  context: Account.Context,
  keep: CodespaceSql.Keep,
  c: Codespace.Val,
  why: string,
  repositories: readonly string[],
  owners: boolean,
  now: number,
  because?: Codespace.UnsavedFor,
): void {
  const { sql } = context;
  CodespaceSql.failKeep(
    sql,
    keep.id,
    why.slice(0, Codespace.SAVE_WHY_MAX),
    owners,
    now,
  );
  const at = c.expiresAt ?? now;
  // Each reason once: one somebody can do something about may come after a first that said nothing.
  const said = because === undefined ? "" : ":" + because;
  if (keep.failedAt === null || because !== undefined)
    NoticeOps.record(
      context,
      "codespace-unsaved:" + keep.id + said,
      "Your access to the repository of your codespace " +
        c.displayName +
        " ended, and what you hadn't pushed couldn't be saved " +
        (repositories.length === 0
          ? "yet"
          : "to " + listed(repositories) + " yet") +
        (because === "storage"
          ? ", because its owner's storage is used up"
          : because === "secrets"
            ? ", because it has keys in it that push protection refuses"
            : because === "slow"
              ? ", because a large file in it took too long to send"
              : "") +
        ". githost tries again each day until the codespace is deleted, " +
        inDays(at, now) +
        ". Its owner can " +
        (because === "storage"
          ? "free some storage, or "
          : because === "secrets"
            ? "turn push protection off there, or "
            : because === "slow"
              ? ""
              : "let it through, or ") +
        "give you access again: you'd find the codespace as you left it.",
      "/codespaces",
      now,
    );
  if (owners && (keep.ownersTold === null || because !== undefined))
    tellOwners(
      context,
      c,
      { ...keep, ownersTold: now },
      "failed",
      at,
      now,
      because,
    );
}

/** In the caller's transaction: its repository's owner is told of `keep` (a message, 1 call). */
function tellOwners(
  context: Account.Context,
  c: Codespace.Val,
  keep: Pick<CodespaceSql.Keep, "ref" | "ownersTold">,
  kind: Codespace.SaveKind,
  at: number,
  now: number,
  because?: Codespace.UnsavedFor,
): void {
  const { entity } = context;
  // Told only once a clone of their own repository couldn't be kept (failed), and of nothing else.
  if (keep.ownersTold === null) return;
  if (c.on === null || c.on.ownerId === entity.accountId) return;
  CodespaceActor.queueSaveNotice(
    context.sql,
    c.on,
    {
      kind,
      login: entity.login,
      ref: keep.ref,
      at,
      ...(because === undefined ? {} : { because }),
    },
    now,
  );
}

/** Whether `at` is the branch this save, `ref`, made, or one of them, and not an earlier save's. */
const isOf = (at: string, ref: string): boolean =>
  at === ref || at.startsWith(ref + "-");

/** The branches `clones` are saved on, those this save (`ref`) made first. */
function savedAt(clones: readonly Clone[], ref: string): readonly string[] {
  const all = [
    ...new Set(clones.flatMap((one) => ("kept" in one ? [one.kept.ref] : []))),
  ];
  return [
    ...all.filter((at) => isOf(at, ref)),
    ...all.filter((at) => !isOf(at, ref)),
  ];
}

/** In the caller's transaction: its repository's owner is told what was kept there, if anything was (a message). */
function tellSaved(
  context: Account.Context,
  c: Codespace.Val,
  clones: readonly Clone[],
  keep: Pick<CodespaceSql.Keep, "ref" | "ownersTold">,
  now: number,
): void {
  const { entity } = context;
  if (c.on === null || c.on.ownerId === entity.accountId) return;
  // Its own repository's alone: what was kept in another isn't theirs to hear of.
  const own = clones.filter((one) => "own" in one);
  const [ref, ...more] = savedAt(own, keep.ref);
  if (ref === undefined) return;
  // They heard of an earlier save as it was made. Told since that this one couldn't be, they hear it wasn't needed.
  const already = !isOf(ref, keep.ref);
  if (already && keep.ownersTold === null) return;
  CodespaceActor.queueSaveNotice(
    context.sql,
    c.on,
    {
      kind: "saved",
      login: entity.login,
      ref,
      at: now,
      ...(more.length === 0 ? {} : { more: more.length }),
      ...(already ? { already } : {}),
    },
    now,
  );
}

/**
 * POST /notices/codespace-save at owner `ownerId` (1 call), with repository `repoId`'s name as the directory has it
 * now, if it's still theirs (1, or 2 where a copy hasn't heard of it). Throws as it fails.
 */
async function tellOwner(
  context: Account.Context,
  { ownerId, repoId }: CodespaceActor.SaveNoticeTo,
  notice: Codespace.SaveNotice,
): Promise<void> {
  const { env } = context;
  const repo = (await reposByIds(context.directory, [repoId])).get(repoId);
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
    repo?.ownerId === ownerId ? { ...notice, name: repo.name } : notice,
  );
}

type Clone = Codespace.KeepClone;

const MAX_CLONES = 64;
const MAX_FIELD = 1000;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const isField = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && v.length <= MAX_FIELD;

const nameOf = Codespace.keepCloneName;

const isRepository = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(v);

/** "a", "a and b", "a, b and c". */
function listed(names: readonly string[]): string {
  const last = names.at(-1) ?? "";
  return names.length < 2
    ? last
    : names.slice(0, -1).join(", ") + " and " + last;
}

/**
 * The body of POST /codespaces/keep/:id. Each kept ref is under ended/: this save's, or an earlier one's for a clone
 * nothing changed in since, as its access came back and ended again, or an agent saved it itself (ended.rs `send`).
 */
function answerOf(body: unknown): Codespace.KeepAnswer {
  const record = typeof body === "object" && body !== null ? body : {};
  const failed: unknown = Reflect.get(record, "failed");
  if (failed !== undefined && !isField(failed))
    throw invalid("failed must say why");
  const clones = clonesOf(Reflect.get(record, "clones"));
  return failed === undefined ? { clones } : { clones, failed };
}

function clonesOf(clones: unknown): readonly Clone[] {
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
    const own: unknown = Reflect.get(one, "own");
    if (own !== undefined && (own !== true || !isRepository(repository)))
      throw invalid("own is true, beside its repository");
    const where: Codespace.KeepWhere = isRepository(repository)
      ? own === true
        ? { repository, own }
        : { repository }
      : isField(url)
        ? { url }
        : {};
    const given: unknown = Reflect.get(one, "left");
    const left = Codespace.leftOf(given);
    if (given !== undefined && left === undefined)
      throw invalid("left is {files, named}, the first few by name");
    const beside = left === undefined ? {} : { left };
    if (typeof kept === "object" && kept !== null) {
      const at: unknown = Reflect.get(kept, "ref");
      const sha: unknown = Reflect.get(kept, "sha");
      if (
        !Codespace.isEndedRef(at) ||
        Codespace.savedOn(at) === undefined ||
        !isField(sha)
      )
        throw invalid(
          "kept must be {ref, sha}, the ref under ended/ and named for its time",
        );
      return { path, ...where, kept: { ref: at, sha }, ...beside };
    }
    if (Reflect.get(one, "nothing") === true)
      return { path, ...where, nothing: true, ...beside };
    if (isField(failed)) {
      const because = Codespace.unsavedFor(Reflect.get(one, "because"));
      return {
        path,
        ...where,
        failed,
        ...(because === undefined ? {} : { because }),
      };
    }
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
  const said = answerOf(body);
  const { clones } = said;
  if (keep.keptAt !== null) return;
  const now = Date.now();
  // A clone that failed holds it: nothing githost can take goes unsaved. One it can't take (unkept) is
  // named to its person as it's kept, and goes with its disk.
  const why =
    said.failed ??
    clones.flatMap((one) => ("failed" in one ? [one.failed] : []))[0];
  const savedAs = savedAt(clones, keep.ref)[0] ?? null;
  const unkept = [
    ...new Set(clones.flatMap((one) => ("unkept" in one ? [nameOf(one)] : []))),
  ];
  const left = Codespace.leftIn(clones);
  context.storage.transactionSync(() => {
    const c = CodespaceSql.selectById(sql, keep.codespaceId);
    if (why !== undefined) {
      CodespaceSql.answerKeep(sql, id, JSON.stringify(said));
      const unsaved = clones.filter((one) => "failed" in one);
      // Nothing stands in its way: it's on its way in parts, and nobody has anything to do.
      if (
        said.failed === undefined &&
        unsaved.every((one) => one.because === "parts")
      )
        return;
      const whys = new Set(unsaved.map((one) => one.because));
      const [because] = whys.size === 1 ? whys : [];
      // Its owners hear only when the work in their own repository is what wasn't kept, or nothing was.
      const owners =
        said.failed !== undefined || unsaved.some((one) => "own" in one);
      if (c !== undefined)
        failed(
          context,
          keep,
          c,
          why,
          [...new Set(unsaved.map(nameOf))],
          owners,
          now,
          because,
        );
      return;
    }
    CodespaceSql.answerKeep(sql, id, JSON.stringify(said), now);
    CodespaceSql.setSavedAs(sql, keep.codespaceId, savedAs);
    CodespaceSql.setExpiry(sql, keep.codespaceId);
    if (c === undefined) return;
    tellSaved(context, c, clones, keep, now);
    NoticeOps.record(
      context,
      "codespace-kept:" + id,
      "Your access to the repository of your codespace " +
        c.displayName +
        " ended, so it closed. " +
        (savedAs === null
          ? unkept.length > 0 || left !== null
            ? ""
            : "It held nothing you hadn't pushed there."
          : "What you hadn't pushed " +
            (isOf(savedAs, keep.ref) ? "was" : "had already been") +
            " saved at " +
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
          : (savedAs === null ? "" : " ") +
            "Work you hadn't pushed in " +
            listed(unkept) +
            " couldn't be saved to githost, and goes with the codespace.") +
        (left === null
          ? ""
          : " " +
            (left.files === 1
              ? "A file was"
              : String(left.files) + " files were") +
            " too large to save or couldn't be read, and " +
            (left.files === 1 ? "goes" : "go") +
            " with the codespace: " +
            Codespace.leftNames(left) +
            ".") +
        " If your access comes back within 7 days, you'll find it as you left it.",
      "/codespaces",
      now,
    );
  });
}

export { answer, ask, endedTime, inDays, open, tellOwner, tellOwners };
