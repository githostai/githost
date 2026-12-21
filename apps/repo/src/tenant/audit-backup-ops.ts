// An owner's audit log in the instance's backup, and brought back from one (githost/githost#197): a site
// administrator's, or the scheduled backup's acting for one, through api; the restore, the instance's
// own restore's alone.
//
// Read a page at a time with no snapshot. An entry is written once and never changed, so each row read
// is whole. The walk ends at the highest seq when it began (`through`): what's written meanwhile is the
// next backup's. Kept names are read the same way, by rowid. A name can be closed (`until`) or removed
// while the walk goes on, so one read before then comes back as it stood when read.
//
// Brought back below every entry of this instance's own: a backup's entry `seq` goes in at
// `seq - (top + 1)`, where `top` is the highest seq in the backup's log, so the restored log reads as
// older than anything written here, the restore's own entries included, and keeps its order. Each is kept
// under RESTORED_ORIGIN with its old seq, so readers can say it came from a backup and a page sent again
// changes nothing. An object's copies on the old instance (`r12`, `a7`) become this owner's entries,
// since the objects they came from have new numbers here.
//
// Each id in an entry is turned into the one the same thing has here, by the names the page carries:
// an account by login, a repository by its full name, a team by slug, a Project by owner and number.
// The caller names only what its restore put back (scripts/backup-audit.ts), so an old login can't
// name a stranger who took it. An id with no name here gets a number nothing here can have
// (AuditMoved.absent), and the names the log kept for it come back under that number. An entry with an
// id too large for that is left out, counted in `left`.
import { batch, primaryReads } from "@githost/directory/d1";
import { MAX_LOOKUP, reposByIds, reposByNames } from "@githost/directory/read";
import {
  MAX_PROJECTS_PAGE,
  projectByNumberQuery,
  projectsByIds,
} from "@githost/directory/project-reads";
import { RESTORED_ORIGIN } from "@githost/lib/audit";
import type * as Audit from "@githost/lib/audit";
import * as AuditMoved from "@githost/lib/audit-moved";
import { HttpError } from "@githost/lib/http-error";
import { directoryPort } from "../repo/ports.ts";
import * as AuditBackup from "./audit-backup.ts";
import * as AuditBackupSql from "./audit-backup-sql.ts";
import * as ReachSql from "./reach/reach-sql.ts";
import type * as Tenant from "./tenant.ts";
import {
  isInt,
  isIntOrNull,
  isObject,
  isStr,
  type Json,
} from "./tenant-parse.ts";

type Kind = AuditMoved.Kind;
type Ids = Readonly<Record<Kind, ReadonlySet<number>>>;

const KINDS: readonly Kind[] = ["account", "repository", "team", "project"];

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "invalid", message });
};

/** Every id `entry` holds, by kind. */
const idsOfEntry = (entry: Audit.Entry): Ids =>
  AuditMoved.idsIn((to) => AuditMoved.entry(entry, to));

const idsOfName = (n: {
  readonly kind: Audit.Named;
  readonly id: string;
}): Ids => AuditMoved.idsIn((to) => AuditMoved.named(n.kind, n.id, to));

/**
 * The first of `items` whose ids, together, the directory names in one read of each kind: at least
 * one. An entry that alone holds more (a token for hundreds of repositories) is named as far as the
 * first MAX_LOOKUP of each kind; the rest come back as nothing.
 */
function withinLookup<T>(
  items: readonly T[],
  idsOf: (item: T) => Ids,
): { readonly taken: T[]; readonly ids: Record<Kind, number[]> } {
  const ids: Record<Kind, Set<number>> = {
    account: new Set(),
    repository: new Set(),
    team: new Set(),
    project: new Set(),
  };
  let taken = 0;
  for (const item of items) {
    const more = idsOf(item);
    const over = KINDS.some(
      (k) => new Set([...ids[k], ...more[k]]).size > MAX_LOOKUP,
    );
    if (over && taken > 0) break;
    for (const k of KINDS) for (const id of more[k]) ids[k].add(id);
    taken++;
    if (over) break;
  }
  const capped = (k: Kind): number[] =>
    [...ids[k]].filter((id) => id > 0).slice(0, MAX_LOOKUP);
  return {
    taken: items.slice(0, taken),
    ids: {
      account: capped("account"),
      repository: capped("repository"),
      team: capped("team"),
      project: capped("project").slice(0, MAX_PROJECTS_PAGE),
    },
  };
}

/** What `ids` are called here now. The directory (3, only for the kinds a page holds). */
async function namesNow(
  { env, directory, sql }: Tenant.Context,
  ids: Readonly<Record<Kind, readonly number[]>>,
): Promise<AuditBackup.Named> {
  const [accounts, repos, projects] = await Promise.all([
    ids.account.length === 0
      ? new Map<number, string>()
      : directoryPort(env, directory).logins(ids.account),
    reposByIds(directory, ids.repository),
    projectsByIds(directory, ids.project),
  ]);
  return {
    account: Object.fromEntries(
      [...accounts].map(([id, login]) => [String(id), login]),
    ),
    repository: Object.fromEntries(
      [...repos].map(([id, r]) => [String(id), r.owner + "/" + r.name]),
    ),
    team: Object.fromEntries(
      ReachSql.teamsByIds(sql, ids.team).map((t) => [String(t.teamId), t.slug]),
    ),
    project: Object.fromEntries(
      [...projects].map(([id, p]) => [
        String(id),
        p.ownerLogin + "/" + String(p.number),
      ]),
    ),
  };
}

/** `GET /audit/backup?after=&through=`: a page of entries, oldest first. The directory (≤3). */
async function entriesPage(
  { context }: Tenant.ContextAccess,
  q: {
    readonly after: number | undefined;
    readonly through: number | undefined;
  },
): Promise<AuditBackup.EntriesPage & { readonly through: number }> {
  const { sql } = context;
  const through = q.through ?? AuditBackupSql.selectTop(sql);
  const after = q.after ?? AuditBackupSql.selectStart(sql);
  const found = AuditBackupSql.selectEntries(
    sql,
    after,
    through,
    AuditBackup.MAX_PAGE + 1,
  ).map((r) => ({
    seq: r.seq,
    // Written by the audit_entry trigger, or kept as sent by insertCopies or a restore.
    entry: JSON.parse(r.entry) as Audit.Entry,
  }));
  const { taken, ids } = withinLookup(
    found.slice(0, AuditBackup.MAX_PAGE),
    (e) => idsOfEntry(e.entry),
  );
  return {
    entries: taken,
    named: await namesNow(context, ids),
    next: taken.length < found.length ? (taken.at(-1)?.seq ?? null) : null,
    through,
  };
}

/** `GET /audit/backup/names?after=`: a page of the names the log kept. The directory (≤3). */
async function namesPage(
  { context }: Tenant.ContextAccess,
  after: number,
): Promise<AuditBackup.NamesPage> {
  const found = AuditBackupSql.selectNames(
    context.sql,
    after,
    AuditBackup.MAX_PAGE + 1,
  );
  const { taken, ids } = withinLookup(
    found.slice(0, AuditBackup.MAX_PAGE),
    idsOfName,
  );
  return {
    names: taken.map((r) => ({
      kind: r.kind,
      id: r.id,
      since: r.since,
      until: r.until,
      name: r.name,
      goneAt: r.gone_at,
      goneWhy: r.gone_why,
    })),
    named: await namesNow(context, ids),
    next: taken.length < found.length ? (taken.at(-1)?.rowid ?? null) : null,
  };
}

const NAMED_KINDS: readonly string[] = [
  "sign-in",
  "account",
  "repository",
  "team",
  "token",
  "key",
];

const isStrOrNull = (v: unknown): v is string | null => v === null || isStr(v);

const isEntry = (v: unknown): v is Audit.Entry =>
  isObject(v) &&
  v.v === 1 &&
  isStr(v.act) &&
  typeof v.admin === "boolean" &&
  (v.through === null || isObject(v.through)) &&
  (v.from === null || isObject(v.from)) &&
  isStr(v.what) &&
  isInt(v.at) &&
  isObject(v.on) &&
  isStr(v.on.kind) &&
  (v.by === null ||
    (isObject(v.by) &&
      isInt(v.by.id) &&
      isIntOrNull(v.by.owner) &&
      Array.isArray(v.by.chain) &&
      v.by.chain.every(isInt))) &&
  (v.who === null || (isObject(v.who) && isStr(v.who.kind))) &&
  (v.before === null || isObject(v.before)) &&
  (v.after === null || isObject(v.after));

const isSavedEntry = (v: unknown): v is AuditBackup.SavedEntry =>
  isObject(v) && isInt(v.seq) && isEntry(v.entry);

const isSavedName = (v: unknown): v is AuditBackup.SavedName =>
  isObject(v) &&
  isStr(v.kind) &&
  NAMED_KINDS.includes(v.kind) &&
  isStr(v.id) &&
  isInt(v.since) &&
  isIntOrNull(v.until) &&
  isStrOrNull(v.name) &&
  isIntOrNull(v.goneAt) &&
  isStrOrNull(v.goneWhy) &&
  (v.name === null) === (v.goneAt !== null && v.goneWhy !== null);

const isNamesOf = (v: unknown): v is Readonly<Record<string, string>> =>
  isObject(v) &&
  Object.entries(v).every(([id, name]) => /^\d{1,16}$/.test(id) && isStr(name));

const isNamed = (v: unknown): v is AuditBackup.Named =>
  isObject(v) &&
  KINDS.every((k) => {
    const of = v[k];
    return isNamesOf(of) && Object.keys(of).length <= MAX_LOOKUP;
  });

/** `POST /audit/backup`'s body: {top, entries, names, named}, as the pages gave them. */
function parseRestore(body: Json): AuditBackup.RestorePage {
  const { top, entries, names, named } = body;
  if (!isInt(top) || !Number.isSafeInteger(top))
    return invalid("top is the highest seq in the backup's log");
  if (
    !Array.isArray(entries) ||
    entries.length > AuditBackup.MAX_PAGE ||
    !entries.every(isSavedEntry) ||
    entries.some((e) => e.seq > top)
  )
    return invalid(
      "entries: at most " +
        String(AuditBackup.MAX_PAGE) +
        " as a backup has them, none past top",
    );
  if (
    !Array.isArray(names) ||
    names.length > AuditBackup.MAX_PAGE ||
    !names.every(isSavedName)
  )
    return invalid(
      "names: at most " +
        String(AuditBackup.MAX_PAGE) +
        " as a backup has them",
    );
  if (!isNamed(named))
    return invalid(
      "named: {account, repository, team, project}, each at most " +
        String(MAX_LOOKUP) +
        " ids to names",
    );
  return { top, entries, names, named };
}

/**
 * Which ids here the page's names are: the directory, in one batch (accounts, retired agents too, since
 * what they did is theirs still), repositories under the names they have now, Projects by owner and
 * number, and teams from this org's own table. The directory (≤3).
 */
async function here(
  { env, sql }: Tenant.Context,
  named: AuditBackup.Named,
): Promise<(kind: Kind, id: number) => number | undefined> {
  // A restore resolves what its earlier requests made, which a replica may not have yet: the primary
  // (#475). Its own Reads rather than the unit's, which may have started on a replica: only a
  // restore calls this, and it opens none besides.
  const directory = primaryReads(env.directory);
  const logins = Object.values(named.account).map((l) => l.toLowerCase());
  const repoNames = Object.values(named.repository);
  const projectNames = Object.values(named.project).flatMap((full) => {
    const at = full.lastIndexOf("/");
    const number = Number(full.slice(at + 1));
    return at > 0 && Number.isSafeInteger(number)
      ? [{ full, owner: full.slice(0, at), number }]
      : [];
  });
  const [accounts, repos, projects] = await Promise.all([
    logins.length === 0
      ? new Map<string, number>()
      : directoryPort(env, directory).ids(logins, "retired-too"),
    repoNames.length === 0
      ? []
      : reposByNames(
          directory,
          repoNames.map((full) => {
            const [owner = "", name = ""] = full.split("/");
            return { owner, name };
          }),
        ),
    projectNames.length === 0
      ? []
      : batch(
          directory,
          projectNames.map((p) => projectByNumberQuery(p.owner, p.number)),
        ),
  ]);
  const repoIds = new Map(
    repoNames.flatMap((full, i) => {
      const repo = repos[i];
      // An old name's repository isn't the one restored under it.
      return repo === undefined || repo.redirected
        ? []
        : [[full, repo.id] as const];
    }),
  );
  const projectIds = new Map(
    projectNames.flatMap((p, i) => {
      const row = projects[i]?.[0];
      return row === undefined ? [] : [[p.full, row.id] as const];
    }),
  );
  const teamIds = new Map(
    ReachSql.teamsBySlugs(sql, Object.values(named.team)).map((t) => [
      t.slug,
      t.teamId,
    ]),
  );
  const found: Record<Kind, (name: string) => number | undefined> = {
    account: (login) => accounts.get(login.toLowerCase()),
    repository: (full) => repoIds.get(full),
    team: (slug) => teamIds.get(slug),
    project: (full) => projectIds.get(full),
  };
  return (kind, id) => {
    const name = named[kind][String(id)];
    return name === undefined ? undefined : found[kind](name);
  };
}

/** Thrown inside a move for an id too large to carry: the entry or name it's in is left out. */
class TooLarge extends Error {}

/**
 * `POST /audit/backup`: a page of a backup's entries and kept names put back, every id turned into this
 * instance's. The same page again changes nothing. 409 for entries from another backup than those here. The directory (≤3), then one transaction.
 */
async function restore(
  { context }: Tenant.ContextAccess,
  page: AuditBackup.RestorePage,
): Promise<AuditBackup.Restored> {
  const resolve = await here(context, page.named);
  const missing = (kind: Kind): string[] =>
    Object.entries(page.named[kind]).flatMap(([id, name]) =>
      resolve(kind, Number(id)) === undefined ? [name] : [],
    );
  const unfound: AuditBackup.Restored["unfound"] = {
    account: missing("account"),
    repository: missing("repository"),
    team: missing("team"),
    project: missing("project"),
  };
  const to: AuditMoved.To = (kind, id) => {
    const moved = resolve(kind, id) ?? AuditMoved.absent(id);
    if (moved === undefined) throw new TooLarge();
    return moved;
  };
  const { sql } = context;
  return context.storage.transactionSync(() => {
    // Entries from another backup would land on these ones' numbers, and be lost without a word.
    const before = AuditBackupSql.selectRestoredTop(sql, RESTORED_ORIGIN);
    if (page.entries.length > 0 && before !== undefined && before !== page.top)
      throw new HttpError({
        status: 409,
        type: "conflict",
        message:
          "This owner's audit log was restored from another backup, so this one's entries can't go beside it",
      });
    let restored = 0;
    let left = 0;
    for (const { seq, entry } of page.entries) {
      let moved: Audit.Entry;
      try {
        moved = AuditMoved.entry(entry, to);
      } catch (e) {
        // Too large to carry, or written by a later githost about something this one can't read.
        if (e instanceof TooLarge || e instanceof RangeError) {
          left++;
          continue;
        }
        throw e;
      }
      if (
        AuditBackupSql.insertEntry(
          sql,
          seq - (page.top + 1),
          seq,
          moved,
          RESTORED_ORIGIN,
        )
      )
        restored++;
    }
    for (const n of page.names) {
      let id: string;
      try {
        id = AuditMoved.named(n.kind, n.id, to);
      } catch (e) {
        if (e instanceof TooLarge) continue;
        throw e;
      }
      if (AuditBackupSql.insertName(sql, { ...n, id })) restored++;
    }
    return { restored, left, unfound };
  });
}

export { entriesPage, namesPage, parseRestore, restore };
