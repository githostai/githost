// When a site administrator steps into somebody's account, repository or organization, they're told (githost#766):
// who, what, and why in the administrator's words. A person hears about what's theirs; an organization's owners
// about what's its own. Never whoever did it.
//
// It hangs on the audit log, so no route has to ask for it. Every entry about what this Tenant owns ends up here:
// its own as it's written (audit-acts.ts), and the copies its Accounts and repositories send (audit-copies.ts). One
// marked `admin` queues a telling in the same transaction, and so does one that uses an administrator's sign-in
// link, whose act names the link's. An act is told once however many entries it makes, wherever they were written:
// each reader's Inbox keeps one line per event, and the event is the act's.
//
// The line can be read and cleared by whoever is signed in. The entry can't: the log refuses a change or a
// deletion, and the reason is kept beside it.
import { isAgentId, namedByIds } from "@githost/directory/read";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "../../inbox/inbox-client.ts";
import type * as Inbox from "../../inbox/inbox.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as OwnersSql from "../reach/owners-sql.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import { within } from "../reach/within.ts";
import type * as Tenant from "../tenant.ts";

/** `told/stepped-in`: act `act` was a site administrator's here, or used a link one made; told to the owners after `after`. */
interface SteppedInMessage {
  readonly type: "told/stepped-in";
  readonly act: string;
  readonly at: number;
  /** The last owner told; 0: from the first. A person's Tenant has one reader. */
  readonly after: number;
}

/** Owners told by one message: an Inbox call each, and the directory's one for the names. */
const OWNERS_EACH = 4;

/** An act's entries read for its line, which one of them says (leadOf). */
const ENTRIES_READ = 10;

/** Whether an entry follows from an administrator's sign-in link being used, which its reader hears whoever did it. */
const usesLink = (e: Audit.Act): boolean =>
  e.from?.why === "sign-in-link" && e.from.act !== null;

/**
 * The entry that says what an administrator's act did: the account or agent itself where it changed, since its
 * tokens end and its session stops because of that, and are written first; else the first.
 */
const leadOf = (entries: readonly Audit.Entry[]): Audit.Entry | undefined => {
  const theirs = entries.filter((e) => e.admin);
  return (
    theirs.find((e) => e.what === "agent" || e.what === "account") ?? theirs[0]
  );
};

const enqueue = (
  { sql }: Pick<Tenant.Kept, "sql">,
  act: string,
  at: number,
  now: number,
): void =>
  QueueSql.enqueue(
    sql,
    { type: "told/stepped-in", act, at, after: 0 } satisfies SteppedInMessage,
    { priority: Queue.PRIORITY_IDLE, scheduled: now },
  );

/**
 * The act an entry is told as. What follows from an act elsewhere may be an act of its own, told as the one it came
 * from; as its own where nothing here says what that one was.
 */
function toldAs(sql: Tenant.Kept["sql"], e: Audit.Entry): string {
  const from = e.from?.act ?? null;
  return usesLink(e) ||
    from === null ||
    AuditSql.entriesOf(sql, from, 1).length === 0
    ? e.act
    : from;
}

/**
 * Queue the telling of each act among the copies `entries` that needs one, in the transaction that kept them. One
 * whose entries came before is told already: revoking somebody sends a copy from each agent they made.
 */
function queueCopies(
  context: Tenant.Kept,
  entries: readonly Audit.Entry[],
  now: number,
): void {
  const acts = new Map(
    entries
      // A repository put back writes what that changed as it finishes; the asking was told before it began.
      .filter((e) => (e.admin && e.from?.why !== "restored") || usesLink(e))
      .map((e) => [toldAs(context.sql, e), e.at]),
  );
  for (const [act, at] of acts) {
    const here = entries.filter((e) => e.act === act).length;
    if (AuditSql.entriesOf(context.sql, act, here + 1).length <= here)
      enqueue(context, act, at, now);
  }
}

/** Queue the telling of the act in force, where a site administrator makes it. Inside the act, after its change. */
function queueOwn(context: Tenant.Kept, now: number): void {
  const { sql } = context;
  const cause = AuditSql.currentCause(sql);
  // An act that changed nothing wrote no entry, and there's nothing to tell.
  if (cause?.admin === true && AuditSql.entriesOf(sql, cause.act, 1).length > 0)
    enqueue(context, cause.act, now, now);
}

/** What one line needs to say: what the entry names, as it's called. */
interface Names {
  /** An account, agent or team; "someone" where nothing knows it. */
  readonly account: (id: number | string) => string;
  readonly team: (id: number | string) => string;
  readonly repository: (id: number | string) => string;
}

const ROLE: Readonly<Record<string, string>> = {
  read: "Read",
  triage: "Triage",
  write: "Write",
  maintain: "Maintain",
  admin: "Admin",
};

const roleOf = (state: Audit.State | null): string =>
  ROLE[String(state?.["role"])] ?? "a role";

const memberAs = (state: Audit.State | null): string =>
  state?.["role"] === "owner" ? "an owner" : "a member";

const MADE: ReadonlySet<Audit.What> = new Set([
  "account",
  "agent",
  "repository",
]);

/** A moment in a line, which can't know its reader's zone and so says its own: "Dec 21, 2026, 2:05 PM UTC". */
const moment = (at: number): string =>
  new Date(at).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }) + " UTC";

/**
 * What the act did, as the line says it after who did it. The acts an administrator makes have words of their own;
 * any other says plainly that something changed and where to read it, so a new one is never silent.
 */
function did(e: Audit.Entry, tenantId: number, names: Names): string {
  const { what, who, on, before, after } = e;
  const mine = (id: number | string | undefined): boolean =>
    Number(id) === tenantId;
  const whom = (): string => {
    if (who === null) return "someone";
    if (who.kind === "team") return "the team " + names.team(who.id);
    if (who.kind === "everyone") return "everyone in the organization";
    return mine(who.id) ? "you" : names.account(who.id);
  };
  const where =
    on.kind === "repository"
      ? names.repository(on.id)
      : on.kind === "team"
        ? "the team " + names.team(on.id)
        : on.kind === "agent" || on.kind === "account"
          ? names.account(on.id)
          : names.account(tenantId);
  const account = mine(on.id) ? "your account" : where + "'s account";
  switch (what) {
    case "role":
      return after === null
        ? "took away " + whom() + "'s role in " + where
        : before === null
          ? "gave " + whom() + " " + roleOf(after) + " in " + where
          : "changed " +
            whom() +
            "'s role in " +
            where +
            " to " +
            roleOf(after);
    case "member":
      return after === null
        ? "removed " + whom() + " from " + where
        : (before === null ? "added " : "made ") +
            whom() +
            (before === null ? " to " + where + " as " : " ") +
            memberAs(after) +
            (before === null ? "" : " of " + where);
    case "team-member":
      return after === null
        ? "removed " + whom() + " from " + where
        : before === null
          ? "added " + whom() + " to " + where
          : "changed " + whom() + "'s place in " + where;
    case "sign-in":
      return after === null
        ? "ended the sign-in link for " + account
        : "made a link that signs in to " + account;
    case "site-admin":
      return after === null
        ? "ended " + whom() + "'s time as a site administrator"
        : "made " + whom() + " a site administrator";
    case "token":
      return after === null
        ? "ended a token of " + account
        : "made a token for " + account;
    case "agent":
    case "account": {
      if (before === null)
        return "made " + (what === "agent" ? where : account);
      const thing = what === "agent" ? where : account;
      const moved = (field: string): boolean =>
        typeof before[field] !== "number" && typeof after?.[field] === "number";
      if (moved("revokedAt")) return "revoked " + thing;
      if (moved("retiredAt")) return "retired " + thing;
      if (
        typeof before["revokedAt"] === "number" ||
        typeof before["retiredAt"] === "number"
      )
        return "restored " + thing;
      return "changed " + thing;
    }
    case "stop":
      return after === null
        ? "lifted " + where + "'s suspension"
        : "suspended " + where;
    case "repository":
      return before === null
        ? "made the repository " + where
        : "changed the repository " + where;
    case "restore": {
      const to = after?.["wasAt"];
      return (
        "asked to put " +
        (on.kind === "repository" ? where : account) +
        " back as it was" +
        (typeof to === "number" ? " at " + moment(to) : " before")
      );
    }
    default:
      return on.kind === "account"
        ? "made a change to " + account
        : "made a change to " + where;
  }
}

/** What whoever's told should look at after act `e`, where there's something only they can put right; else "". */
const lookAt = (e: Audit.Entry): string =>
  e.what === "restore" && e.on.kind !== "repository"
    ? " Tokens and keys ended since then may work again. Look through them."
    : "";

/** A reason as the line ends with it: in the administrator's words, or that there were none. */
const because = (reason: string | null): string =>
  reason === null
    ? "They gave no reason."
    : "Their reason: “" + reason + (/[.!?…]$/.test(reason) ? "”" : ".”");

/**
 * The line for act `act`: null where the log has nothing to tell of it. An administrator's says who, what and why.
 * A sign-in link's use says who made the link and why, from the act that made it, and what to do if it wasn't them.
 */
function lineOf(
  sql: Tenant.Kept["sql"],
  act: string,
  tenantId: number,
  names: Names,
): string | null {
  const entries = AuditSql.entriesOf(sql, act, ENTRIES_READ);
  const used = entries.find(usesLink);
  if (used !== undefined) {
    const madeBy = used.from?.act ?? "";
    const made = AuditSql.entriesOf(sql, madeBy, 1)[0];
    const maker =
      made?.by === undefined || made.by === null
        ? "a site administrator"
        : names.account(made.by.id) + ", a site administrator,";
    return (
      "Somebody signed in to your account with the link " +
      maker +
      " made. " +
      because(AuditSql.reasonFor(sql, madeBy)) +
      " If that wasn't you, sign out everywhere."
    );
  }
  const first = leadOf(entries);
  if (first === undefined) return null;
  const reason = AuditSql.reasonFor(sql, act);
  const by =
    first.by === null
      ? "A site administrator "
      : names.account(first.by.id) + ", a site administrator, ";
  return (
    by +
    did(first, tenantId, names) +
    "." +
    // Something made for them needs no reason to be wondered at.
    (reason === null && first.before === null && MADE.has(first.what)
      ? ""
      : " " + because(reason)) +
    lookAt(first)
  );
}

/** Whose Inboxes hear of what happened here, after `after`: a person's own, or the organization's owners. */
function readersOf(context: Tenant.Kept, after: number): readonly number[] {
  const { entity, sql } = context;
  if (entity.kind === "User") return after === 0 ? [entity.tenantId] : [];
  return OwnersSql.selectOwnerIds(sql).filter((id) => id > after);
}

/** Every id the act's line may name, for the directory's one read. */
function idsOf(
  sql: Tenant.Kept["sql"],
  act: string,
  tenantId: number,
): number[] {
  const entries = AuditSql.entriesOf(sql, act, ENTRIES_READ);
  const from = entries.find(usesLink)?.from?.act;
  const made =
    from === undefined || from === null ? [] : AuditSql.entriesOf(sql, from, 1);
  const said = entries.find(usesLink) ?? leadOf(entries);
  const first = [...(said === undefined ? [] : [said]), ...made];
  return [tenantId, ...first.flatMap((e) => AuditSql.accountIds(e))];
}

/**
 * `told/stepped-in`: the act's line to its next OWNERS_EACH readers, and another message while more follow. The
 * directory names whoever it's about (1), then each Inbox (1). An Inbox that isn't there (404, 410) is let go;
 * any other failure throws, and the drain tries again, each Inbox keeping one line per event.
 */
async function tell(
  context: Tenant.Context,
  message: SteppedInMessage,
): Promise<void> {
  const { sql, entity, env } = context;
  const { tenantId } = entity;
  const { act, at, after } = message;
  const entries = AuditSql.entriesOf(sql, act, ENTRIES_READ);
  const first = entries.find(usesLink) ?? leadOf(entries);
  if (first === undefined) return;
  // Whoever did it knows. A link's use is told to the person it signed in as, who may not be who used it.
  const doer = usesLink(first) ? null : (first.by?.id ?? null);
  const waiting = readersOf(context, after);
  const readers = waiting.slice(0, OWNERS_EACH);
  const hear = readers.filter((id) => id !== doer);
  if (hear.length > 0) {
    const found = await namedByIds(
      context.directory,
      idsOf(sql, act, tenantId),
    );
    const login = (id: number | string): string =>
      found.accounts.get(Number(id))?.login ??
      found.agents.get(Number(id))?.login ??
      DirectorySql.selectAccount(sql, Number(id))?.login ??
      "someone";
    const owner = login(tenantId);
    const line = lineOf(sql, act, tenantId, {
      account: login,
      team: (id) =>
        ReachSql.teamsByIds(sql, [Number(id)])[0]?.slug ?? "since deleted",
      repository: (id) => {
        const name = DirectorySql.selectRepo(sql, Number(id))?.name;
        return name === undefined
          ? "a repository of " + owner
          : owner + "/" + name;
      },
    });
    if (line === null) return;
    const delivery: Inbox.Delivery = {
      event: "stepped-in-" + String(tenantId) + "-" + act,
      repo: null,
      subject: {
        type: "AccountNotice",
        title: line,
        url:
          env.PUBLIC_ORIGIN +
          (entity.kind === "User"
            ? "/settings/security-log"
            : "/orgs/" + encodeURIComponent(owner) + "/settings/audit-log"),
      },
      reason: "account",
      involved: null,
      actor:
        doer === null
          ? null
          : {
              accountId: doer,
              kind: isAgentId(doer) ? "Bot" : "User",
              ownerId: null,
            },
      retiredMentionId: null,
      watch: null,
      state: null,
      look: false,
      admin: false,
      // An administrator's act on what's theirs: blocking one doesn't hide it.
      yours: true,
      at,
    };
    const token = await mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "deliver", anonymous: true },
      rid: crypto.randomUUID(),
    });
    for (const accountId of hear)
      try {
        await within(
          InboxClient.deliver(
            { InboxDomain: env.InboxDomain, token },
            { accountId },
            delivery,
          ),
        );
      } catch (error) {
        if (
          !(error instanceof HttpError) ||
          (error.status !== 404 && error.status !== 410)
        )
          throw error;
        console.error(
          `stepped-in: no Inbox for a${String(accountId)} to hear act ${act}`,
        );
      }
  }
  const last = readers.at(-1);
  if (last !== undefined && waiting.length > readers.length)
    QueueSql.enqueue(
      sql,
      { ...message, after: last },
      { priority: Queue.PRIORITY_IDLE },
    );
}

const steppedInPolicies: Queue.Policies<SteppedInMessage> = {
  "told/stepped-in": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued in the transaction that wrote the entry: the only way the person, or an organization's owners, hear in their Inbox that a site administrator stepped in (githost#766); the entry itself stays in their log if it's lost. A failed call throws, and the drain tries it again; the Inbox keeps one per event.",
    cost: 1 + OWNERS_EACH,
    // The act's entries, read by its index up to four times, the owners (at most 100, by role), the reason, a team
    // and a repository by key, and the queue's own. An act of 40 entries, with one owner to tell, measured 93 for two.
    rows: { read: 4 * ENTRIES_READ + 115, written: 4 },
  },
};

export type { SteppedInMessage as Message };
export { lineOf, steppedInPolicies as policies, queueCopies, queueOwn, tell };
