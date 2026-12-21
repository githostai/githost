// Keeping a codespace's work once its person's access to its repository ended (githost/program#474,
// 1296-1308). It doesn't open for them from then on (codespace-open-ops.ts), and whatever wasn't pushed goes
// back to the repository for its owners: its githostd is woken once, as a job of its own (`keep`), and pushes
// to `refs/heads/ended/<login>/<codespace>/<time>` with a credential that does that alone and lasts half
// an hour (credential-ops.ts verifyCodespaceToken). It's asked again until every clone says it was kept or had
// nothing to keep, and the codespace is deleted ENDED_KEPT_MS after access ended (codespace-sql.ts setExpiry):
// its disk is held that long for it, and no longer, whatever stops it being kept. Its person is told once,
// as it's kept or as it's deleted unkept. Access back before then, it's theirs as it was, and nothing is kept.
import { gitIdentity } from "@githost/lib/git-identity";
import { HttpError } from "@githost/lib/http-error";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import type * as Account from "../account/account.ts";
import * as Credential from "../credential/credential.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import { signService } from "../sign.ts";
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

type Clone = Codespace.KeepClone;

const MAX_CLONES = 64;
const MAX_FIELD = 1000;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const isField = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && v.length <= MAX_FIELD;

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
      return { path, kept: { ref: at, sha } };
    }
    if (Reflect.get(one, "nothing") === true) return { path, nothing: true };
    if (Reflect.get(one, "elsewhere") === true)
      return { path, elsewhere: true };
    if (isField(failed)) return { path, failed };
    throw invalid("each clone is kept, nothing, elsewhere or failed");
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
  // A clone that failed holds it: nothing of its repository's goes unsaved. Another repository's can't be
  // saved there, and goes with its disk, as on GitHub, where all of it does.
  const kept =
    said.failed === undefined && clones.every((one) => !("failed" in one));
  const savedAs =
    clones.flatMap((one) => ("kept" in one ? [one.kept.ref] : []))[0] ?? null;
  context.storage.transactionSync(() => {
    CodespaceSql.answerKeep(sql, id, JSON.stringify(said), kept ? now : null);
    if (!kept) return;
    CodespaceSql.setSavedAs(sql, keep.codespaceId, savedAs);
    CodespaceSql.setExpiry(sql, keep.codespaceId);
    const c = CodespaceSql.selectById(sql, keep.codespaceId);
    if (c === undefined) return;
    NoticeOps.record(
      context,
      "codespace-kept:" + id,
      "Your access to the repository of your codespace " +
        c.displayName +
        " ended, so it closed. " +
        (savedAs === null
          ? "It held nothing you hadn't pushed."
          : "What you hadn't pushed was saved to the repository, for its owners, at " +
            savedAs.slice("refs/heads/".length) +
            ".") +
        " If your access comes back within 7 days, you'll find it as you left it.",
      "/codespaces",
      now,
    );
  });
}

export { answer, ask, open };
