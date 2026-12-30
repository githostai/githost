// The signin aspect's D1 (auth's `signin`, migrations/d1-signin/): queries built apart from running
// them (backend-d1's Query<T>, run with @githost/directory/d1's reads, batches and writes), so a
// route that needs several runs one batch, and every write is one batch behind the schema guard.
// Every statement is by primary key or an index, over a bounded number of rows.
import {
  query,
  refuse,
  write,
  type Query,
  type Reads,
  type Writer,
} from "@githost/directory/d1";
import type * as Service from "../service/service.ts";
import type { SignInAct } from "./signin-acts.ts";

/**
 * The migrations this code was written against: the schema guard looks for the last. The first makes
 * the tables as they stood at githost/githost#377's fold, under the last name it replaced.
 */
const SIGNIN_MIGRATIONS: readonly string[] = [
  "0007-computer-joins.sql",
  "0008-role-compare-done.sql",
  "0009-sign-in-changes.sql",
  "0010-made-with.sql",
  "0011-stand-ins.sql",
  "0012-runner-list.sql",
];

/** Most identities one person may link, and most invites listed. */
const MAX_IDENTITIES = 10;
const MAX_INVITES = 1000;

/** A writer for the signin database, for the request's reads. */
function writer(reads: Reads): Writer {
  return { reads, expected: SIGNIN_MIGRATIONS };
}

/** An external identity: the provider, its issuer and the provider's stable id for the person. */
interface IdentityRef {
  readonly provider: Service.Provider;
  readonly issuer: string;
  readonly subject: string;
}

/** An identity as stored: whose it is, and when it was linked and last used. */
interface IdentityVal extends IdentityRef {
  readonly accountId: number;
  readonly email: string | null;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
}

type IdentityRow = {
  provider: string;
  issuer: string;
  subject: string;
  account_id: number;
  email: string | null;
  created_at: number;
  last_used_at: number | null;
};

const IDENTITY_COLUMNS =
  "provider, issuer, subject, account_id, email, created_at, last_used_at";

const PROVIDERS: ReadonlySet<string> = new Set<Service.Provider>([
  "github",
  "google",
  "oidc",
]);

function isProvider(value: string): value is Service.Provider {
  return PROVIDERS.has(value);
}

function fromIdentityRow(row: IdentityRow): IdentityVal {
  if (!isProvider(row.provider))
    throw new Error("identity row: unknown provider " + row.provider);
  return {
    provider: row.provider,
    issuer: row.issuer,
    subject: row.subject,
    accountId: row.account_id,
    email: row.email,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

function identityQuery(ref: IdentityRef): Query<IdentityRow[]> {
  return {
    sql:
      "SELECT " +
      IDENTITY_COLUMNS +
      " FROM identities WHERE provider = ? AND issuer = ? AND subject = ?",
    params: [ref.provider, ref.issuer, ref.subject],
  };
}

/** The identity, if it's linked to anyone. One subrequest. */
async function selectIdentity(
  reads: Reads,
  ref: IdentityRef,
): Promise<IdentityVal | undefined> {
  const [row] = await query(reads, identityQuery(ref));
  return row === undefined ? undefined : fromIdentityRow(row);
}

/** A way in with what it was added from: null where that was nothing that can leak. */
interface WayIn extends IdentityRef {
  readonly madeWith: TokenLine | null;
}

type WayInRow = {
  provider: string;
  issuer: string;
  subject: string;
  made_with: string | null;
};

/** Every way in of whoever `ref` signs in, itself among them. */
function waysInQuery(ref: IdentityRef): Query<WayInRow[]> {
  return {
    sql:
      "SELECT provider, issuer, subject, made_with FROM identities WHERE account_id = " +
      "(SELECT account_id FROM identities WHERE provider = ? AND issuer = ? AND subject = ?) LIMIT ?",
    params: [ref.provider, ref.issuer, ref.subject, MAX_IDENTITIES],
  };
}

function fromWayInRow(row: WayInRow): WayIn {
  if (!isProvider(row.provider))
    throw new Error("identity row: unknown provider " + row.provider);
  return {
    provider: row.provider,
    issuer: row.issuer,
    subject: row.subject,
    madeWith: lineOf(row.made_with),
  };
}

/** A person's linked identities, oldest first. One subrequest. */
async function selectIdentitiesOf(
  reads: Reads,
  accountId: number,
): Promise<(IdentityVal & WayIn)[]> {
  const rows = await query<IdentityRow & WayInRow>(reads, {
    sql:
      "SELECT " +
      IDENTITY_COLUMNS +
      ", made_with FROM identities WHERE account_id = ? ORDER BY created_at LIMIT ?",
    params: [accountId, MAX_IDENTITIES],
  });
  return rows.map((row) => ({
    ...fromIdentityRow(row),
    madeWith: lineOf(row.made_with),
  }));
}

// ---- who is making a change, for the audit log (migrations/d1-signin/0009-sign-in-changes.sql)

/** A batch's first statement: `act` in force for the rest, whose changes fail without one. */
function beginActQuery(act: SignInAct): Query<{ id: number }[]> {
  return {
    sql: "INSERT INTO sign_in_act (id, head) VALUES (1, ?) RETURNING id",
    params: [JSON.stringify(act)],
  };
}

/** The same for what somebody does with the link `hash`: following from the act that made it. */
function beginLinkActQuery(
  act: SignInAct,
  hash: string,
): Query<{ id: number }[]> {
  return {
    sql:
      "INSERT INTO sign_in_act (id, head) VALUES (1, json_set(?, '$.from', json_object(" +
      "'act', (SELECT act FROM links WHERE hash = ?), 'why', 'sign-in-link'))) RETURNING id",
    params: [JSON.stringify(act), hash],
  };
}

/** A batch's last statement: nobody is acting after it. */
function endActQuery(): Query<{ id: number }[]> {
  return { sql: "DELETE FROM sign_in_act RETURNING id", params: [] };
}

/** A change waiting to be taken to its Account's audit log. */
type ChangeRow = {
  seq: number;
  account_id: number;
  what: "method" | "link";
  made: number;
  head: string;
  detail: string;
};

/**
 * The changes due by `now`, those due longest first. One made after a change of its account's that was
 * put off waits until that one has gone, so an account's log has them in the order they were made.
 */
function dueChangesQuery(now: number, limit: number): Query<ChangeRow[]> {
  return {
    sql:
      "SELECT seq, account_id, what, made, head, detail FROM sign_in_changes " +
      "AS c WHERE due_at <= ? AND NOT EXISTS (SELECT 1 FROM sign_in_changes AS w " +
      "WHERE w.account_id = c.account_id AND w.seq < c.seq AND w.due_at > c.due_at) " +
      "ORDER BY due_at, seq LIMIT ?",
    params: [now, limit],
  };
}

/** One account's changes due by `now`, oldest first: what its person just did goes at once, before the sweep. */
function accountChangesQuery(
  accountId: number,
  now: number,
  limit: number,
): Query<ChangeRow[]> {
  return {
    sql:
      "SELECT seq, account_id, what, made, head, detail FROM sign_in_changes " +
      "AS c WHERE account_id = ? AND due_at <= ? AND NOT EXISTS (SELECT 1 FROM sign_in_changes AS w " +
      "WHERE w.account_id = c.account_id AND w.seq < c.seq AND w.due_at > c.due_at) " +
      "ORDER BY seq LIMIT ?",
    params: [accountId, now, limit],
  };
}

function deleteChangesQuery(seqs: readonly number[]): Query<{ seq: number }[]> {
  return {
    sql: "DELETE FROM sign_in_changes WHERE seq IN (SELECT value FROM json_each(?)) RETURNING seq",
    params: [JSON.stringify(seqs)],
  };
}

/** Put a failed delivery off: a minute, then twice as long each time, a day at most. */
function putOffChangesQuery(
  seqs: readonly number[],
  now: number,
): Query<{ seq: number }[]> {
  return {
    sql:
      "UPDATE sign_in_changes SET attempts = attempts + 1, " +
      "due_at = ? + min(86400000, 60000 * (1 << min(attempts, 11))) " +
      "WHERE seq IN (SELECT value FROM json_each(?)) RETURNING seq",
    params: [now, JSON.stringify(seqs)],
  };
}

/**
 * The full-access token something here was made with: whose, and its line, itself first, then what made
 * it, up to one made signed in (credential-sql.ts selectLine).
 */
interface TokenLine {
  readonly account: number;
  /** Empty where it was made in a browser they signed in to. */
  readonly tokens: readonly string[];
  /** The browser, and what else only a leak follows (lineage-ops.ts). */
  readonly from: readonly string[];
}

/** A line as `made_with` holds it: null where no token was used. */
const lineText = (line: TokenLine | null): string | null =>
  line === null ? null : JSON.stringify(line);

/** A line as `made_with` holds it, read back. */
function lineOf(text: string | null): TokenLine | null {
  if (text === null) return null;
  const value: unknown = JSON.parse(text);
  const account: unknown = Reflect.get(Object(value), "account");
  const tokens: unknown = Reflect.get(Object(value), "tokens");
  if (typeof account !== "number" || !Array.isArray(tokens))
    throw new Error("made_with: malformed line");
  // One kept before this has none.
  const from: unknown = Reflect.get(Object(value), "from");
  return {
    account,
    tokens: tokens.map(String),
    from: Array.isArray(from) ? from.map(String) : [],
  };
}

/** Link an identity to a person, as it's first used; refused when the person has MAX_IDENTITIES. */
function insertIdentityQuery(
  identity: IdentityVal,
  madeWith: TokenLine | null,
): readonly [Query<{ reason: string }[]>, Query<IdentityRow[]>] {
  return [
    refuse(
      "admission",
      "(SELECT count(*) FROM identities WHERE account_id = ?) >= ?",
      [identity.accountId, MAX_IDENTITIES],
    ),
    {
      sql:
        "INSERT INTO identities (" +
        IDENTITY_COLUMNS +
        ", made_with) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
        IDENTITY_COLUMNS,
      params: [
        identity.provider,
        identity.issuer,
        identity.subject,
        identity.accountId,
        identity.email,
        identity.createdAt,
        identity.lastUsedAt,
        lineText(madeWith),
      ],
    },
  ];
}

/**
 * Link an identity to a signed-in person: refused when the person has MAX_IDENTITIES; an identity
 * that's someone's already is left as it is. The batch's last result is whose the identity is now.
 */
function linkIdentityQuery(
  identity: IdentityVal,
  madeWith: TokenLine | null,
): readonly [
  Query<{ reason: string }[]>,
  Query<IdentityRow[]>,
  Query<IdentityRow[]>,
] {
  const [admission, insert] = insertIdentityQuery(identity, madeWith);
  return [
    admission,
    {
      ...insert,
      sql: insert.sql.replace(
        ") RETURNING ",
        ") ON CONFLICT (provider, issuer, subject) DO NOTHING RETURNING ",
      ),
    },
    identityQuery(identity),
  ];
}

/** A sign-in with this identity: when, and the provider's latest verified email if it sent one. */
function touchIdentityQuery(
  ref: IdentityRef,
  email: string | null,
  now: number,
): Query<IdentityRow[]> {
  return {
    sql:
      "UPDATE identities SET last_used_at = ?, email = coalesce(?, email) " +
      "WHERE provider = ? AND issuer = ? AND subject = ? RETURNING " +
      IDENTITY_COLUMNS,
    params: [now, email, ref.provider, ref.issuer, ref.subject],
  };
}

/**
 * Unlink an identity of `accountId`'s, refused ("stale") unless the person still has the `held`
 * identities the caller decided from, so two unlinks at once can't leave nobody a way in.
 */
function deleteIdentityQuery(
  ref: IdentityRef,
  accountId: number,
  held: number,
): readonly [Query<{ reason: string }[]>, Query<IdentityRow[]>] {
  return [
    refuse(
      "stale",
      "(SELECT count(*) FROM identities WHERE account_id = ?) != ?",
      [accountId, held],
    ),
    {
      sql:
        "DELETE FROM identities WHERE provider = ? AND issuer = ? AND subject = ? AND account_id = ? RETURNING " +
        IDENTITY_COLUMNS,
      params: [ref.provider, ref.issuer, ref.subject, accountId],
    },
  ];
}

/** Is any of these (verified, lowercased) emails already a person's? */
function emailInUseQuery(
  emails: readonly string[],
): Query<{ found: number }[]> {
  return {
    sql: "SELECT 1 AS found FROM identities WHERE email IN (SELECT value FROM json_each(?)) LIMIT 1",
    params: [JSON.stringify(emails)],
  };
}

// ---- settings

/** Every setting, as stored (JSON values). */
function settingsQuery(): Query<{ key: string; value: string }[]> {
  return { sql: "SELECT key, value FROM settings", params: [] };
}

function upsertSettingQuery(
  key: string,
  value: unknown,
): Query<{ key: string }[]> {
  return {
    sql:
      "INSERT INTO settings (key, value) VALUES (?, ?) " +
      "ON CONFLICT (key) DO UPDATE SET value = excluded.value RETURNING key",
    params: [key, JSON.stringify(value)],
  };
}

/** The signed list of githost-runner versions, as last read (release/runner-list.ts): one row, or none before the first. */
function runnerListQuery(): Query<
  { number: number; digest: string; kept: string }[]
> {
  return {
    sql: "SELECT number, digest, kept FROM runner_list WHERE id = 1",
    params: [],
  };
}

/**
 * Keep what was read, unless a newer list was taken meanwhile, or another one with this number: of two reads at once,
 * the one that got an older copy changes nothing.
 */
function keepRunnerListQuery(
  held: { readonly number: number; readonly digest: string } | undefined,
  kept: object,
): Query<{ id: number }[]> {
  return {
    sql:
      "INSERT INTO runner_list (id, number, digest, kept) VALUES (1, ?, ?, ?) " +
      "ON CONFLICT (id) DO UPDATE SET number = excluded.number, digest = excluded.digest, kept = excluded.kept " +
      "WHERE excluded.number > runner_list.number " +
      "OR (excluded.number = runner_list.number AND excluded.digest = runner_list.digest) RETURNING id",
    params: [held?.number ?? 0, held?.digest ?? "", JSON.stringify(kept)],
  };
}

/**
 * The first-administrator claim: refused ("claimed") when someone else has it. The same person's
 * claim again is no change, so a claim that stopped partway can be finished.
 */
function claimQuery(
  accountId: number,
  at: number,
): readonly [Query<{ reason: string }[]>, Query<{ key: string }[]>] {
  return [
    refuse(
      "claimed",
      "EXISTS (SELECT 1 FROM settings WHERE key = 'claimed' " +
        "AND json_extract(value, '$.accountId') IS NOT ?)",
      [accountId],
    ),
    {
      sql:
        "INSERT INTO settings (key, value) VALUES ('claimed', ?) " +
        "ON CONFLICT (key) DO NOTHING RETURNING key",
      params: [JSON.stringify({ accountId, at })],
    },
  ];
}

// ---- joins in progress

/**
 * This identity's join key: the one it has (a join that stopped), else `key`; either way stamped
 * now, so a join in progress is never old enough to sweep.
 */
function joinKeyQuery(
  ref: IdentityRef,
  key: string,
  at: number,
): Query<{ join_key: string }[]> {
  return {
    sql:
      "INSERT INTO joins (provider, issuer, subject, join_key, created_at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (provider, issuer, subject) DO UPDATE SET created_at = excluded.created_at " +
      "RETURNING join_key",
    params: [ref.provider, ref.issuer, ref.subject, key, at],
  };
}

/**
 * The sweep's take: at most `limit` joins started before `before` and never finished, deleted now,
 * so a join that starts again gets a fresh key the release can't touch. Their keys.
 */
function takeStaleJoinsQuery(
  before: number,
  limit: number,
): Query<{ join_key: string }[]> {
  return {
    sql:
      "DELETE FROM joins WHERE rowid IN (SELECT rowid FROM joins WHERE created_at < ? " +
      "ORDER BY created_at LIMIT ?) RETURNING join_key",
    params: [before, limit],
  };
}

/** The join is done: its identity is linked. */
function deleteJoinQuery(ref: IdentityRef): Query<{ join_key: string }[]> {
  return {
    sql: "DELETE FROM joins WHERE provider = ? AND issuer = ? AND subject = ? RETURNING join_key",
    params: [ref.provider, ref.issuer, ref.subject],
  };
}

// ---- sign-in links

type LinkRow = {
  hash: string;
  account_id: number;
  created_by: number;
  created_at: number;
  expires_at: number;
  /** The act it was made in, in its account's audit log; null for one from before that was kept. */
  act: string | null;
  /** The token it was made with (lineText), which a method added by following it carries. */
  made_with: string | null;
};

const LINK_COLUMNS =
  "hash, account_id, created_by, created_at, expires_at, act, made_with";

/** A person's sign-in link, replacing any they had: one statement each, in one batch. */
function issueLinkQueries(
  link: LinkRow,
): readonly [Query<LinkRow[]>, Query<LinkRow[]>] {
  return [
    {
      sql: "DELETE FROM links WHERE account_id = ? RETURNING " + LINK_COLUMNS,
      params: [link.account_id],
    },
    {
      sql:
        "INSERT INTO links (" +
        LINK_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING " +
        LINK_COLUMNS,
      params: [
        link.hash,
        link.account_id,
        link.created_by,
        link.created_at,
        link.expires_at,
        link.act,
        link.made_with,
      ],
    },
  ];
}

/** A link that's still good, by its code's hash. */
function liveLinkQuery(hash: string, now: number): Query<LinkRow[]> {
  return {
    sql:
      "SELECT " +
      LINK_COLUMNS +
      " FROM links WHERE hash = ? AND expires_at > ?",
    params: [hash, now],
  };
}

/** Revoke a person's link. */
function revokeLinkQuery(accountId: number): Query<LinkRow[]> {
  return {
    sql: "DELETE FROM links WHERE account_id = ? RETURNING " + LINK_COLUMNS,
    params: [accountId],
  };
}

/**
 * Everything that signs in as an account that's going: its identities, its link, and the invitation it
 * joined by, whose email can then be invited again.
 */
function forgetQueries(accountId: number): readonly Query<never[]>[] {
  return [
    "DELETE FROM identities WHERE account_id = ?",
    "DELETE FROM links WHERE account_id = ?",
    "DELETE FROM invites WHERE used_by = ?",
  ].map((sql) => ({ sql, params: [accountId] }));
}

/**
 * Follow a sign-in link with the identity a provider vouched for, in one batch: refused ("stale")
 * unless the link is good, and ("admission") when its account has MAX_IDENTITIES; the identity
 * linked to the link's account unless it's someone's already; then whose it is now; and the link
 * used up only when the identity is its account's, so one linked elsewhere leaves it usable.
 */
function useLinkQueries(
  hash: string,
  identity: Omit<IdentityVal, "accountId">,
  now: number,
): readonly [
  Query<{ reason: string }[]>,
  Query<{ reason: string }[]>,
  Query<IdentityRow[]>,
  Query<{ subject: string }[]>,
  Query<IdentityRow[]>,
  Query<LinkRow[]>,
  Query<WayInRow[]>,
] {
  const ofLink = "(SELECT account_id FROM links WHERE hash = ?)";
  return [
    refuse(
      "stale",
      "NOT EXISTS (SELECT 1 FROM links WHERE hash = ? AND expires_at > ?)",
      [hash, now],
    ),
    refuse(
      "admission",
      "(SELECT count(*) FROM identities WHERE account_id = " +
        ofLink +
        ") >= ? AND NOT EXISTS (SELECT 1 FROM identities " +
        "WHERE provider = ? AND issuer = ? AND subject = ?)",
      [
        hash,
        MAX_IDENTITIES,
        identity.provider,
        identity.issuer,
        identity.subject,
      ],
    ),
    {
      sql:
        "INSERT INTO identities (" +
        IDENTITY_COLUMNS +
        ", made_with) SELECT ?, ?, ?, account_id, ?, ?, ?, made_with FROM links WHERE hash = ? " +
        "ON CONFLICT (provider, issuer, subject) DO NOTHING RETURNING " +
        IDENTITY_COLUMNS,
      params: [
        identity.provider,
        identity.issuer,
        identity.subject,
        identity.email,
        identity.createdAt,
        identity.lastUsedAt,
        hash,
      ],
    },
    // One of theirs already, added from something: this link is how an administrator lets them back in with it.
    {
      sql:
        "UPDATE identities SET made_with = (SELECT made_with FROM links WHERE hash = ?1) " +
        "WHERE provider = ?2 AND issuer = ?3 AND subject = ?4 AND made_with IS NOT NULL " +
        "AND account_id = (SELECT account_id FROM links WHERE hash = ?1) RETURNING subject",
      params: [hash, identity.provider, identity.issuer, identity.subject],
    },
    identityQuery(identity),
    {
      sql:
        "DELETE FROM links WHERE hash = ? AND account_id = " +
        "(SELECT account_id FROM identities WHERE provider = ? AND issuer = ? AND subject = ?) " +
        "RETURNING " +
        LINK_COLUMNS,
      params: [hash, identity.provider, identity.issuer, identity.subject],
    },
    waysInQuery(identity),
  ];
}

// ---- invites

type InviteRow = {
  email: string;
  invited_by: number;
  created_at: number;
  used_by: number | null;
  used_at: number | null;
};

const INVITE_COLUMNS = "email, invited_by, created_at, used_by, used_at";

function fromInviteRow(row: InviteRow): Service.Invite {
  return {
    email: row.email,
    invitedBy: row.invited_by,
    createdAt: row.created_at,
    usedBy: row.used_by,
    usedAt: row.used_at,
  };
}

function invitesQuery(): Query<InviteRow[]> {
  return {
    sql:
      "SELECT " +
      INVITE_COLUMNS +
      " FROM invites ORDER BY created_at DESC LIMIT " +
      String(MAX_INVITES),
    params: [],
  };
}

/**
 * Invite an email; inviting it again keeps the first invitation. A new one only while the list
 * holds fewer than MAX_INVITES: past that, no row (the caller's 409).
 */
function insertInviteQuery(
  email: string,
  invitedBy: number,
  at: number,
): Query<InviteRow[]> {
  return {
    sql:
      "INSERT INTO invites (" +
      INVITE_COLUMNS +
      ") SELECT ?, ?, ?, NULL, NULL WHERE (SELECT count(*) FROM invites) < ? " +
      "OR EXISTS (SELECT 1 FROM invites WHERE email = ?) " +
      "ON CONFLICT (email) DO UPDATE SET email = excluded.email RETURNING " +
      INVITE_COLUMNS,
    params: [
      email.toLowerCase(),
      invitedBy,
      at,
      MAX_INVITES,
      email.toLowerCase(),
    ],
  };
}

/** Withdraw an invitation nobody has used. */
function deleteInviteQuery(email: string): Query<InviteRow[]> {
  return {
    sql:
      "DELETE FROM invites WHERE email = ? AND used_by IS NULL RETURNING " +
      INVITE_COLUMNS,
    params: [email.toLowerCase()],
  };
}

/** An unused invitation for one of these emails, if any. */
function openInviteQuery(emails: readonly string[]): Query<InviteRow[]> {
  return {
    sql:
      "SELECT " +
      INVITE_COLUMNS +
      " FROM invites WHERE used_by IS NULL AND email IN (SELECT value FROM json_each(?)) LIMIT 1",
    params: [JSON.stringify(emails.map((e) => e.toLowerCase()))],
  };
}

/** Mark an invitation used by the person it let in. */
function useInviteQuery(
  email: string,
  accountId: number,
  at: number,
): Query<InviteRow[]> {
  return {
    sql:
      "UPDATE invites SET used_by = ?, used_at = ? WHERE email = ? AND used_by IS NULL RETURNING " +
      INVITE_COLUMNS,
    params: [accountId, at, email.toLowerCase()],
  };
}

// ---- administrators

function upsertAdminQuery(
  accountId: number,
  since: number,
): Query<{ account_id: number }[]> {
  return {
    sql:
      "INSERT INTO admins (account_id, since) VALUES (?, ?) " +
      "ON CONFLICT (account_id) DO NOTHING RETURNING account_id",
    params: [accountId, since],
  };
}

/** The account just claimed is a stand-in, for good: no way to sign in is ever added to it (0011-stand-ins.sql). */
function insertStandInQuery(
  accountId: number,
): Query<{ account_id: number }[]> {
  return {
    sql: "INSERT INTO stand_ins (account_id) VALUES (?) RETURNING account_id",
    params: [accountId],
  };
}

function deleteAdminQuery(accountId: number): Query<{ account_id: number }[]> {
  return {
    sql: "DELETE FROM admins WHERE account_id = ? RETURNING account_id",
    params: [accountId],
  };
}

export type {
  IdentityRef,
  IdentityRow,
  IdentityVal,
  InviteRow,
  LinkRow,
  TokenLine,
  WayIn,
};
export type { ChangeRow };
export {
  beginActQuery,
  beginLinkActQuery,
  accountChangesQuery,
  deleteChangesQuery,
  dueChangesQuery,
  fromWayInRow,
  waysInQuery,
  endActQuery,
  putOffChangesQuery,
  issueLinkQueries,
  lineOf,
  liveLinkQuery,
  revokeLinkQuery,
  forgetQueries,
  useLinkQueries,
  deleteJoinQuery,
  joinKeyQuery,
  lineText,
  takeStaleJoinsQuery,
  linkIdentityQuery,
  MAX_IDENTITIES,
  MAX_INVITES,
  SIGNIN_MIGRATIONS,
  claimQuery,
  deleteAdminQuery,
  deleteIdentityQuery,
  deleteInviteQuery,
  emailInUseQuery,
  fromIdentityRow,
  fromInviteRow,
  identityQuery,
  insertIdentityQuery,
  insertInviteQuery,
  invitesQuery,
  keepRunnerListQuery,
  openInviteQuery,
  selectIdentitiesOf,
  selectIdentity,
  runnerListQuery,
  settingsQuery,
  touchIdentityQuery,
  insertStandInQuery,
  upsertAdminQuery,
  upsertSettingQuery,
  useInviteQuery,
  write,
  writer,
};
