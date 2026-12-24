// Changes to how people sign in, on their way to the audit log at each one's Account. The identities
// and an administrator's links are in this D1 and the log isn't, so a change's own batch writes a row
// beside it (migrations/d1-signin/0009-sign-in-changes.sql) and the sweep cron takes the row on: the
// Account writes the entry (audit/audit-sign-ins.ts), dated when the change was made, and the row
// goes. Delivered twice, the Account keeps one.
//
// A run takes at most CHANGES_BATCH changes, in at most CHANGES_BATCH + 2 subrequests, whatever is
// waiting. An Account that doesn't answer has its changes put off, longer each time, so they never
// hold up the rest; none is ever dropped.
import { failureLine } from "@githost/lib/failure-line";
import type { Reads } from "@githost/directory/d1";
import { query } from "@githost/directory/d1";
import * as AuditClient from "../audit/audit-client.ts";
import type * as AuditSignIns from "../audit/audit-sign-ins.ts";
import type { Env } from "../cloudflare.ts";
import { signService } from "../sign.ts";
import { sha256b64url } from "./seal.ts";
import * as SignInD1 from "./signin-d1.ts";
import type { SignInAct } from "./signin-acts.ts";

/** The most changes one run takes, 360 an hour in its every other minute: with the rest of the cron, the subrequests one of auth's may make (resources.ts). */
const CHANGES_BATCH = 12;

/**
 * An identity's id in the log: a digest, since what a provider of the operator's own sends as its
 * subject can be an email address, and an entry is never changed.
 */
const identityId = async (i: SignInD1.IdentityRef): Promise<string> =>
  await sha256b64url(JSON.stringify([i.provider, i.issuer, i.subject]));

/** A waiting row as the Account takes it. */
async function changeOf(
  row: SignInD1.ChangeRow,
): Promise<AuditSignIns.SignInChange> {
  // Written by this D1's triggers, from a SignInAct and the columns they name.
  const act = JSON.parse(row.head) as SignInAct;
  const made = row.made === 1;
  if (row.what === "link") {
    const { expiresAt } = JSON.parse(row.detail) as { expiresAt: number };
    return { act, what: "link", made, expiresAt };
  }
  const i = JSON.parse(row.detail) as SignInD1.IdentityRef & {
    readonly email: string | null;
  };
  return {
    act,
    what: "method",
    made,
    identity: await identityId(i),
    provider: i.provider,
    issuer: i.issuer,
    email: i.email,
  };
}

type DeliverEnv = Pick<Env, "AccountDomain" | "SERVICE_KEYS">;

/** Take the oldest due changes to their Accounts: how many went, and how many are put off. */
const deliverChanges = async (
  env: DeliverEnv,
  signin: Reads,
  now: number,
): Promise<Delivered> =>
  await deliver(
    env,
    signin,
    await query(signin, SignInD1.dueChangesQuery(now, CHANGES_BATCH)),
    now,
  );

/**
 * Take one account's own changes to it now, as its person makes one (3 subrequests). What doesn't go, or
 * more than CHANGES_BATCH, is the sweep's; the change is made either way, so a failure is only logged.
 */
async function deliverChangesOf(
  env: DeliverEnv,
  signin: Reads,
  accountId: number,
  now: number,
): Promise<void> {
  try {
    const due = SignInD1.accountChangesQuery(accountId, now, CHANGES_BATCH);
    await deliver(env, signin, await query(signin, due), now);
  } catch (error) {
    console.error(
      failureLine(
        `sign-in changes: a${String(accountId)}'s wait for the sweep`,
        error,
      ),
    );
  }
}

interface Delivered {
  readonly delivered: number;
  readonly failed: number;
}

/** Each account's `rows` to it, then the delivered gone and the rest put off. */
async function deliver(
  env: DeliverEnv,
  signin: Reads,
  rows: readonly SignInD1.ChangeRow[],
  now: number,
): Promise<Delivered> {
  if (rows.length === 0) return { delivered: 0, failed: 0 };
  const accounts = Map.groupBy(rows, (r) => r.account_id);
  const delivered: number[] = [];
  const failed: number[] = [];
  await Promise.all(
    [...accounts].map(async ([accountId, own]) => {
      const seqs = own.map((r) => r.seq);
      try {
        const token = await signService({
          keys: env.SERVICE_KEYS,
          purpose: "sign-in-changes",
          aud: ["auth"],
          acting: { for: accountId },
          rid: crypto.randomUUID(),
        });
        await AuditClient.postSignInChanges(
          { AccountDomain: env.AccountDomain, token },
          { accountId },
          { changes: await Promise.all(own.map(changeOf)) },
        );
        delivered.push(...seqs);
      } catch (error) {
        console.error(
          failureLine(
            `sign-in changes: a${String(accountId)} didn't take ${String(own.length)}`,
            error,
          ),
        );
        failed.push(...seqs);
      }
    }),
  );
  await SignInD1.write(SignInD1.writer(signin), [
    SignInD1.deleteChangesQuery(delivered),
    SignInD1.putOffChangesQuery(failed, now),
  ]);
  return { delivered: delivered.length, failed: failed.length };
}

export { CHANGES_BATCH, deliverChanges, deliverChangesOf, identityId };
