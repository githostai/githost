// An approval is of what somebody read, and what a pull request changes depends on its base. One that changed
// after the approved commit was pushed may have changed since they read it: a page they opened before shows the
// old one. So an approval that names the base it was read on, as githost's own page does, is taken only on that
// one. One that names none, as from `gh pr review`, is refused once for each change of base, saying so: sent
// again, it's from somebody who knows. A base githost gave it counts like one a person did.
// The refusal says what merging it does now that it didn't, when the engine answers in time (explained).
import type { CodeActions } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as PullsSql from "./pulls-sql.ts";
import type * as Pulls from "./pulls.ts";

/** How long a refusal waits to say what differs, before it says that it can't. */
const DIFFERENCE_WAIT_MS = 4000;
/** The files a refusal names. */
const NAMED_FILES = 5;

/** An approval refused since its reviewer may have read another change. */
class BaseUnread extends HttpError {
  /** It's taken if sent again. */
  readonly tell: boolean;
  readonly said: string;
  readonly then: string;
  constructor(said: string, then: string, tell: boolean, differs?: string) {
    super({
      status: 422,
      type: "validation",
      message: `${said}${differs === undefined ? ", so it may change something else." : ". " + differs} ${then}`,
    });
    this.tell = tell;
    this.said = said;
    this.then = then;
  }
}

/** What `accountId` last read of an open pull request whose base has changed since, or null (Pulls.BaseSince). */
function baseSince(
  sql: Repo.Context["sql"],
  accountId: Repo.AccountId | null,
  row: PullsSql.PullRow,
): Pulls.BaseSince | null {
  const { number } = row;
  const review =
    accountId === null
      ? undefined
      : PullsSql.selectLastRead(sql, number, accountId);
  const read = review?.commit ?? row.headOid;
  const when =
    review?.at ?? PullsSql.selectHeadFirstAt(sql, number, row.headOid);
  if (when === undefined) return null;
  const was = PullsSql.selectBaseSince(sql, number, when);
  if (was === undefined || was.ref === row.baseRef) return null;
  return {
    ...was,
    oid: RefsSql.selectTipAt(sql, "refs/heads/" + was.ref, when) ?? null,
    read,
    reviewId: review?.reviewId ?? null,
  };
}

/** Refuse `accountId`'s approval of pull `number` at `commitOid` when they may have read it on another base than its own. */
function mustBeRead(
  sql: Repo.Context["sql"],
  accountId: Repo.AccountId,
  row: PullsSql.PullRow,
  verdict: {
    readonly event: Pulls.ReviewVerdict;
    readonly commitOid: Repo.Oid;
    /** The base the reviewer's page showed. */
    readonly base: string | undefined;
  },
): void {
  if (verdict.event !== "APPROVE") return;
  const { number, baseRef } = row;
  if (verdict.base !== undefined) {
    if (verdict.base !== baseRef)
      throw new BaseUnread(
        `#${String(number)} merges into ${baseRef} now, not ${verdict.base}`,
        `Once you've read what it does there, approve it for ${baseRef} (on its page, reload first).`,
        false,
      );
    return;
  }
  const since = PullsSql.selectHeadFirstAt(sql, number, verdict.commitOid) ?? 0;
  const left = PullsSql.selectBaseLeft(sql, number, since);
  if (left === undefined) return;
  const told = PullsSql.selectBaseTold(sql, number, accountId);
  if (told !== undefined && told >= left.at) return;
  const n = String(number);
  throw new BaseUnread(
    `#${n} merges into ${baseRef} now, not ${left.ref}`,
    "Read its changes as they are now, then send the same approval again.",
    true,
  );
}

/** `review`, which may call mustBeRead: a refusal it says once is kept as said, past the transaction it undoes. */
function telling<T>(
  { context }: Repo.ContextAccess,
  number: number,
  accountId: Repo.AccountId,
  now: Repo.Millis,
  review: () => T,
): T {
  try {
    return review();
  } catch (error) {
    if (error instanceof BaseUnread && error.tell)
      context.storage.transactionSync(() => {
        PullsSql.putBaseTold(context.sql, number, accountId, now);
      });
    throw error;
  }
}

/** What merging it does now that it didn't when they read it, in a sentence or two. */
function differs(
  row: PullsSql.PullRow,
  was: Pulls.BaseSince,
  now: CodeActions["compare"]["answer"],
): string {
  const { baseRef } = row;
  const why = now.since?.why;
  if (now.since?.carried !== true || now.files === null)
    return `githost can't tell what merging it does differently now, because ${why === "conflict" ? `it conflicts with ${baseRef}` : why === "large" ? "it's too large to compare" : `it shares no history with ${baseRef}`}: read the whole change.`;
  const commits = was.read === row.headOid ? "Its commits are the same" : "";
  if (now.totalFiles === 0)
    return commits === ""
      ? "Merging it changes exactly what it did before."
      : `${commits}, and merging it changes exactly what it did before.`;
  const names = now.files.slice(0, NAMED_FILES).map((f) => f.path);
  const more = now.totalFiles - names.length;
  const files = `${String(now.totalFiles)}${now.totalFilesCapped === true ? " or more files" : now.totalFiles === 1 ? " file" : " files"}: ${names.join(", ")}${more > 0 ? `, and ${String(more)} more` : ""}`;
  return `${commits === "" ? "Merging" : `${commits}, but merging`} it now does something else in ${files}.${now.since.fromStart === true ? ` It conflicts with ${baseRef}, so some of that may be there already.` : ""}`;
}

/** What `review` answers; a BaseUnread it throws says what differs, or that githost can't tell. At most 2 calls, and DIFFERENCE_WAIT_MS. */
async function explained<T>(
  access: Repo.ContextAccess,
  number: number,
  accountId: Repo.AccountId,
  review: () => T,
): Promise<T> {
  try {
    return review();
  } catch (error) {
    if (!(error instanceof BaseUnread)) throw error;
    const says = await difference(access, number, accountId);
    throw new BaseUnread(error.said, error.then, error.tell, says);
  }
}

async function difference(
  { context }: Repo.ContextAccess,
  number: number,
  accountId: Repo.AccountId,
): Promise<string | undefined> {
  const { sql } = context;
  const row = PullsSql.selectRow(sql, number);
  if (row === undefined) return undefined;
  const was = baseSince(sql, accountId, row);
  const onto = RefsSql.select(sql, "refs/heads/" + row.baseRef)?.oid;
  if (was === null || was.oid === null || onto === undefined) return undefined;
  const { oid: wasOnto, read } = was;
  const ask = async (): Promise<string | undefined> => {
    const answer = await context.ports.engine.code<
      CodeActions["compare"]["answer"]
    >(await codeGrant(context, null, "code", number), "compare", {
      base: read,
      head: row.headOid,
      onto,
      wasOnto,
      perPage: 1,
    });
    // An engine from before `wasOnto` answers something else: nothing is said of it.
    return answer.ok && answer.value.since?.fromStart !== undefined
      ? differs(row, was, answer.value)
      : undefined;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, DIFFERENCE_WAIT_MS, undefined);
  });
  try {
    return await Promise.race([ask(), late]);
  } catch (error) {
    // The refusal stands without it.
    console.error(`pulls/base: #${String(number)} not compared:`, error);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export { baseSince, explained, mustBeRead, telling };
