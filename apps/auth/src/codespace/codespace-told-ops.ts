// What the owner of a codespace's repository hears of it, and what they say of its person's access
// (githost/program#474). Both are asked and told by the person's own object, one codespace at a time.
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import type { OrgCodespaces } from "@githost/repo/tenant";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import { signService } from "../sign.ts";
import * as CodespaceActOps from "./codespace-act-ops.ts";
import * as CodespaceActor from "./codespace-actor.ts";
import * as CodespaceKeepOps from "./codespace-keep-ops.ts";
import * as CodespaceOps from "./codespace-ops.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import type * as Codespace from "./codespace.ts";

/** auth's own claim at a Tenant, for this object's person. */
async function tenantAs(
  context: Account.Context,
  purpose: "codespace-told" | "codespace-use" | "usage",
  rid: string,
): Promise<{
  readonly TenantDomain: Account.Context["env"]["TenantDomain"];
  readonly token: string;
}> {
  const { env, entity } = context;
  return {
    TenantDomain: env.TenantDomain,
    token: await signService({
      keys: env.SERVICE_KEYS,
      purpose,
      aud: ["repo"],
      acting: { for: entity.accountId },
      rid,
    }),
  };
}

/** What an owner may know of one: never its name, its branch or a way in. */
const toldOf = (c: Codespace.Val, repoId: number) => ({
  seq: c.seq,
  repoId,
  size: c.size,
  state: c.state,
  stateAt: c.stateAt,
  madeAt: c.createdAt,
  usedAt: c.lastUsedAt,
  git:
    c.git === null
      ? null
      : {
          ahead: c.git.ahead,
          uncommitted: c.git.uncommitted,
          at: c.git.at,
        },
  secrets: c.orgSecrets,
  accessEndedAt: c.accessEndedAt,
});

/** What a Tenant that isn't there would have heard: nobody is left to tell. Any other failure is tried again. */
async function unlessGone(call: Promise<void>): Promise<void> {
  try {
    await call;
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 404)) throw error;
  }
}

/**
 * Tell the repository's owner of one as it stands (1 call), and the owner before, where it moved (1). The
 * person's own repositories have nobody else to tell.
 */
async function tell(
  context: Account.Context,
  untold: CodespaceSql.Untold,
  rid: string,
): Promise<void> {
  const { sql, entity } = context;
  const c = CodespaceSql.selectById(sql, untold.id);
  const on = c?.on ?? null;
  const ownerId =
    on === null || on.ownerId === entity.accountId ? null : on.ownerId;
  const one = { accountId: entity.accountId, codespaceId: untold.id };
  if (untold.toldId !== null || ownerId !== null) {
    const tenant = await tenantAs(context, "codespace-told", rid);
    if (untold.toldId !== null && untold.toldId !== ownerId)
      await unlessGone(
        TenantClient.codespaceGone(tenant, { tenantId: untold.toldId }, one),
      );
    if (c !== undefined && on !== null && ownerId !== null)
      await unlessGone(
        TenantClient.codespaceTold(
          tenant,
          { tenantId: ownerId },
          one,
          toldOf(c, on.repoId),
        ),
      );
  }
  if (c === undefined) CodespaceSql.removeTold(sql, untold.id);
  else CodespaceSql.setTold(sql, untold, ownerId);
}

/**
 * Whether this object's person may use codespaces on `c`'s repository now, and why not, asked and kept: whose
 * the repository is, of its own object as them (1 call), then the rule, of that owner's Tenant (1). Throws
 * when either can't be asked, and then nothing kept changes: what isn't known is never a yes.
 */
async function askUse(
  context: Account.Context,
  c: Codespace.Val,
  rid: string,
): Promise<OrgCodespaces.Use> {
  if (c.on === null) return { may: true, yours: true };
  const { repoId } = c.on;
  const repo = await CodespaceOps.askRepo({ context, rid }, repoId);
  const ownerId = repo?.tenantId ?? c.on.ownerId;
  const use: OrgCodespaces.Use =
    repo === undefined
      ? { may: false, why: "no-access" }
      : await TenantClient.codespacesUse(
          await tenantAs(context, "codespace-use", rid),
          { tenantId: ownerId },
          repoId,
        );
  const { sql } = context;
  const now = Date.now();
  // Ended, what wasn't pushed is to be kept (codespace-keep-ops.ts); back, nothing is, and the next end keeps afresh.
  context.storage.transactionSync(() => {
    const before = CodespaceSql.selectById(sql, c.id);
    CodespaceSql.setAccess(sql, c.id, { may: use.may, ownerId }, now);
    // Its queue hears each no, and the yes after: only the keep brings its machine up between (codespace-act-ops.ts put).
    if (before !== undefined && !(use.may && before.accessEndedAt === null))
      CodespaceActor.ask(sql, c.id, {}, now);
    CodespaceActor.queueLook(sql);
    CodespaceActor.queueExpiry(sql);
    if (use.may) {
      CodespaceSql.dropKeep(sql, c.id);
      // Locked while its access had ended, when it was left up to have its work kept.
      const back = CodespaceSql.selectById(sql, c.id);
      if (
        c.accessEndedAt !== null &&
        back !== undefined &&
        back.locked !== null
      )
        CodespaceActOps.stopLocked(context, back, now);
    } else {
      const keep = CodespaceKeepOps.open(context, c, now);
      if (keep !== undefined) CodespaceActor.queueKeep(sql, keep, now);
      const ended = CodespaceSql.selectById(sql, c.id);
      if (ended !== undefined) CodespaceActOps.stopKept(context, ended, now);
    }
  });
  return use;
}

/** askUse, where only the answer matters. */
async function askAccess(
  context: Account.Context,
  c: Codespace.Val,
  rid: string,
): Promise<boolean> {
  return (await askUse(context, c, rid)).may;
}

/** How long one that couldn't be asked about waits. */
const LOOK_AGAIN_MS = 10 * 60_000;

/**
 * Whether one that's to be deleted since its person's access ended still goes: asked once more (2 calls), so what
 * nobody told this object costs them nothing. One that can't be asked about is left for LOOK_AGAIN_MS: undefined.
 */
async function goesStill(
  context: Account.Context,
  c: Codespace.Val,
): Promise<boolean | undefined> {
  try {
    return !(await askAccess(context, c, crypto.randomUUID()));
  } catch (error) {
    console.error(failureLine(`codespace/expire: asking ${c.id}`, error));
    CodespaceSql.postpone(context.sql, c, Date.now() + LOOK_AGAIN_MS);
    return undefined;
  }
}

/**
 * Ask about the one that has waited longest, if it's due, or about `id` alone, which couldn't be asked about
 * before (2 calls). Never throws: the one that couldn't be asked about, if so.
 */
async function lookNext(
  context: Account.Context,
  now: number,
  id?: string,
): Promise<string | undefined> {
  const c =
    id === undefined
      ? CodespaceSql.takeLook(context.sql, now, now + LOOK_AGAIN_MS)
      : CodespaceSql.selectById(context.sql, id);
  if (c === undefined) return undefined;
  try {
    await askAccess(context, c, crypto.randomUUID());
    return undefined;
  } catch (error) {
    console.error(failureLine(`codespace/look: asking ${c.id}`, error));
    return c.id;
  }
}

/** `POST /codespaces/:id/look` (S(auth, codespace-look), for this person): ask the rule again. */
async function look(access: Account.ContextAccess, id: string): Promise<void> {
  const { context, caller, rid } = access;
  const forId =
    caller.kind === "claims" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.acting.kind === "for"
      ? caller.opened.claims.acting.id
      : undefined;
  if (forId !== context.entity.accountId)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A codespace is looked at for its own person",
    });
  const c = CodespaceSql.selectById(context.sql, id);
  if (c === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  await askAccess(context, c, rid);
}

export {
  LOOK_AGAIN_MS,
  askAccess,
  askUse,
  goesStill,
  look,
  lookNext,
  tell,
  tenantAs,
};
