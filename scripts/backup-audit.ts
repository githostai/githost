// A backup's audit logs (githost/githost#197): who changed who may do what, for every person and
// organization, kept with the owner and not in any repository.
//
// In a backup folder they're `_audit/`: tables/<owner>.jsonl, one entry a line, oldest first, and
// tables/<owner>.names.jsonl, the names the log kept as they were then, one a line, with contents.json
// holding each file's rows and sha256, so the check that reads a repository's export reads this too
// (backup.ts verifyExport). No login has a dot or starts with an underscore, so neither can be taken
// for another owner's file or a repository's folder.
//
// Each line carries what the ids it holds were called where the backup was taken, when it was taken
// (`named`), which is how another instance finds the same accounts, repositories, teams and Projects
// under its own numbers. A restore sends only the names of what it put back: an account it left out,
// a repository that isn't back or a Project that wasn't restored is left unnamed, and comes back as a
// number nothing there has, so an old login never names a stranger.
//
// A restore runs last, once everything an entry can name is back. An entry the backup took while
// entries were still on their way to their owner (repo's audit_out) is in the log it went to, and
// isn't in the backup if it hadn't arrived.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  log,
  pages,
  requireGone,
  unlessGone,
  verifyExport,
  type Client,
  type Contents,
} from "./backup.ts";

type Kind = "account" | "repository" | "team" | "project";
const KINDS: readonly Kind[] = ["account", "repository", "team", "project"];

/** What ids are called, by kind (repo's audit-backup.ts Named). */
type Named = Record<Kind, Record<string, string>>;

/** One entry as the instance gives it: what a restore needs of it, and the rest as it came. */
interface SavedEntry {
  readonly seq: number;
  readonly entry: unknown;
}

interface SavedName {
  readonly kind: string;
  readonly id: string;
}

/** A line of either file: the row, and the names of the ids it holds. */
type Line<T> = T & { readonly named: Named };

/** The most the instance takes at once (repo's audit-backup.ts MAX_PAGE, the directory's MAX_LOOKUP). */
const RESTORE_PAGE = 100;
const MAX_NAMED = 100;
/** The most one restore page weighs: well under what a request carries. */
const MAX_BYTES = 1 << 20;

/** Where a backup keeps its audit logs. */
export const auditDir = (dir: string): string => join(dir, "_audit");

const api = (login: string): string =>
  `/api/admin/accounts/${encodeURIComponent(login)}/audit`;

const noNames = (): Named => ({
  account: {},
  repository: {},
  team: {},
  project: {},
});

/** The ids a row holds, as `named` gives them: what its own line keeps of the page's names. */
function namesOf(row: unknown, named: Named): Named {
  const ids = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "number" && Number.isSafeInteger(v)) ids.add(String(v));
    else if (typeof v === "string") {
      ids.add(v);
      // A key or what may use it: `r12.3`, its repository's number inside.
      const scope = /^r(-?\d+)(\.\d+)?$/.exec(v);
      if (scope !== null) ids.add(scope[1] ?? "");
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === "object" && v !== null)
      Object.values(v).forEach(walk);
  };
  walk(row);
  const out = noNames();
  for (const k of KINDS)
    for (const [id, name] of Object.entries(named[k]))
      if (ids.has(id)) out[k][id] = name;
  return out;
}

/** What a backup saved of the instance's audit logs: of how many owners, and how many entries. */
export interface AuditBackedUp {
  readonly owners: number;
  readonly entries: number;
}

async function readAll<T>(
  c: Client,
  first: string,
  rows: (page: Record<string, unknown>) => readonly T[],
  nextOf: (page: Record<string, unknown>, cursor: string) => string | null,
): Promise<Line<T>[]> {
  const lines: Line<T>[] = [];
  for (let path: string | null = first; path !== null;) {
    const page: Record<string, unknown> = await c.json("GET", path);
    const named = page.named as Named;
    for (const r of rows(page)) lines.push({ ...r, named: namesOf(r, named) });
    const next = page.next as number | null;
    path = next === null ? null : nextOf(page, String(next));
  }
  return lines;
}

/** Back up every owner's audit log into `dir`'s `_audit`, whole or not at all. */
export async function backupAudit(
  c: Client,
  dir: string,
): Promise<AuditBackedUp> {
  const to = auditDir(dir);
  const tmp = `${to}.partial`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(join(tmp, "tables"), { recursive: true });
  const contents: Contents = { tables: {}, objects: [] };
  let entries = 0;
  const gone: string[] = [];
  const write = (table: string, lines: readonly unknown[]): void => {
    if (lines.length === 0) return;
    const text = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
    writeFileSync(join(tmp, "tables", `${table}.jsonl`), text);
    contents.tables[table] = {
      rows: lines.length,
      sha256: createHash("sha256").update(text).digest("hex"),
    };
  };
  try {
    for await (const accounts of pages<{ name: string; type: string }>(
      c,
      "/api/admin/export/accounts?limit=500",
    ))
      for (const { name, type } of accounts) {
        if (type !== "User" && type !== "Organization") continue;
        // The first page says where the walk ends, so what's written meanwhile is the next backup's.
        let through: string | null = null;
        const saved = await unlessGone(gone, name, async () => {
          const logged = await readAll<SavedEntry>(
            c,
            api(name),
            (p) => {
              through ??= String(p.through);
              return p.entries as SavedEntry[];
            },
            (_, next) => `${api(name)}?after=${next}&through=${through ?? ""}`,
          );
          const names = await readAll<SavedName>(
            c,
            `${api(name)}/names`,
            (p) => p.names as SavedName[],
            (_, next) => `${api(name)}/names?after=${next}`,
          );
          return { logged, names };
        });
        if (saved === undefined) continue;
        const { logged, names } = saved;
        write(name, logged);
        write(`${name}.names`, names);
        entries += logged.length;
      }
    await requireGone(c, gone);
    contents.complete = true;
    writeFileSync(
      join(tmp, "contents.json"),
      JSON.stringify(contents, null, 2) + "\n",
    );
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  rmSync(to, { recursive: true, force: true });
  renameSync(tmp, to);
  const owners = new Set(
    Object.keys(contents.tables).map((t) => t.replace(/\.names$/, "")),
  );
  return { owners: owners.size, entries };
}

const linesOf = <T>(dir: string, table: string): Line<T>[] => {
  const file = join(auditDir(dir), "tables", `${table}.jsonl`);
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Line<T>)
    : [];
};

/** The owners whose audit logs the backup in `dir` holds. */
export function auditOwners(dir: string): string[] {
  const file = join(auditDir(dir), "contents.json");
  if (!existsSync(file)) return [];
  return [
    ...new Set(
      Object.keys(
        (JSON.parse(readFileSync(file, "utf8")) as Contents).tables,
      ).map((t) => t.replace(/\.names$/, "")),
    ),
  ];
}

/**
 * What a restore put back, which the names an audit log carries may name: an account by login (one it
 * left out isn't), a repository by its full name, a Project by `owner/number`. Teams are the org's
 * own, which its restore brought back with it.
 */
export interface AuditBack {
  readonly leftOut: ReadonlySet<string>;
  readonly repositories: ReadonlySet<string>;
  readonly projects: ReadonlySet<string>;
}

/** `named` without the names of what isn't back. */
function backOnly(named: Named, back: AuditBack): Named {
  const keep = (
    of: Record<string, string>,
    here: (name: string) => boolean,
  ): Record<string, string> =>
    Object.fromEntries(Object.entries(of).filter(([, n]) => here(n)));
  return {
    account: keep(named.account, (l) => !back.leftOut.has(l.toLowerCase())),
    repository: keep(named.repository, (n) => back.repositories.has(n)),
    team: named.team,
    project: keep(named.project, (p) => back.projects.has(p)),
  };
}

/**
 * Rows in pages the instance takes at once: at most RESTORE_PAGE, MAX_NAMED ids of each kind named
 * and MAX_BYTES. A row that alone names more is sent with the first MAX_NAMED of each.
 */
function* restorePages<T>(
  lines: readonly Line<T>[],
  back: AuditBack,
): Generator<{ rows: T[]; named: Named }> {
  let rows: T[] = [];
  let named = noNames();
  let bytes = 0;
  for (const line of lines) {
    const { named: own, ...row } = line;
    const mine = backOnly(own, back);
    const size = JSON.stringify(line).length;
    const over =
      rows.length >= RESTORE_PAGE ||
      bytes + size > MAX_BYTES ||
      KINDS.some(
        (k) => Object.keys({ ...named[k], ...mine[k] }).length > MAX_NAMED,
      );
    if (over && rows.length > 0) {
      yield { rows, named };
      rows = [];
      named = noNames();
      bytes = 0;
    }
    rows.push(row as T);
    bytes += size;
    for (const k of KINDS)
      for (const [id, n] of Object.entries(mine[k]))
        if (Object.keys(named[k]).length < MAX_NAMED) named[k][id] = n;
  }
  if (rows.length > 0) yield { rows, named };
}

/** What restoring an owner's log did: what went in, and how many entries had to be left out. */
export interface AuditRestored {
  readonly restored: number;
  readonly left: number;
}

/** A page put back, as the instance answers it (repo's audit-backup.ts Restored). */
interface PageRestored extends AuditRestored {
  readonly unfound: Readonly<Record<string, readonly string[]>>;
}

/**
 * Put `owner`'s audit log back, below anything the instance has written. Sent again, a page changes
 * nothing, so one whose answer was lost is asked again.
 */
export async function restoreAudit(
  c: Client,
  dir: string,
  owner: string,
  back: AuditBack,
): Promise<AuditRestored> {
  const problems = await verifyExport(auditDir(dir));
  if (problems.length > 0)
    throw new Error(`the audit logs aren't whole:\n  ${problems.join("\n  ")}`);
  const entries = linesOf<SavedEntry>(dir, owner);
  const names = linesOf<SavedName>(dir, `${owner}.names`);
  const top = entries.reduce((m, e) => Math.max(m, e.seq), 0);
  let restored = 0;
  let left = 0;
  // What its entries name that nobody here has, by kind, each once however many pages name it.
  const unfound = new Map<string, Set<string>>();
  const send = async (body: object): Promise<void> => {
    const answer = await c.json<PageRestored>("POST", api(owner), {
      body: { top, entries: [], names: [], ...body },
      again: true,
    });
    restored += answer.restored;
    left += answer.left;
    for (const [kind, names] of Object.entries(answer.unfound)) {
      const seen = unfound.get(kind) ?? new Set<string>();
      for (const n of names) seen.add(n);
      unfound.set(kind, seen);
    }
  };
  for (const page of restorePages(names, back))
    await send({ names: page.rows, named: page.named });
  for (const page of restorePages(entries, back))
    await send({ entries: page.rows, named: page.named });
  const counts = [...unfound].filter(([, s]) => s.size > 0);
  if (counts.length > 0)
    log(
      `${owner}'s audit log names some that aren't here, so they read as absent: ${counts.map(([k, s]) => `${String(s.size)} ${k}`).join(", ")}`,
    );
  return { restored, left };
}
