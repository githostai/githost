// An approval is of what somebody read, and what a pull request changes depends on its base. One that changed
// after the approved commit was pushed may have changed since they read it: a page they opened before shows the
// old one. So an approval that names the base it was read on, as githost's own page does, is taken only on that
// one. One that names none, as from `gh pr review`, is refused once for each change of base, saying so: sent
// again, it's from somebody who knows. A base githost gave it counts like one a person did.
import { HttpError } from "@githost/lib/http-error";
import type * as Repo from "../repo/repo.ts";
import * as PullsSql from "./pulls-sql.ts";
import type * as Pulls from "./pulls.ts";

/** An approval refused since its reviewer may have read another change; `tell` when it's taken if sent again. */
class BaseUnread extends HttpError {
  readonly tell: boolean;
  constructor(message: string, tell: boolean) {
    super({ status: 422, type: "validation", message });
    this.tell = tell;
  }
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
        `this pull request merges into ${baseRef} now, not ${verdict.base}, so it may change something else: reload it and read it again before you approve`,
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
    `Read it again, then send the same approval again: #${n} merges into ${baseRef} now, not ${left.ref}, so it may change something else. gh pr diff ${n} shows what`,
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

export { mustBeRead, telling };
