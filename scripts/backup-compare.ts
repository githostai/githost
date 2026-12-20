// What a backup held against what a restore brought back (`pnpm backup compare <backup> <copy>`): the
// second folder is a backup of the instance the first was restored onto (docs/selfhost/backup.md, "What
// to rehearse"). Both are read from disk, so it needs no token and asks no instance anything.
//
// - Accounts, field by field, agents' grants among them, and who may join.
// - Each repository: every ref where it was, its git data whole (`git fsck` on the copy's own packs, where
//   the folder has them), who has access, and every row of every table with the same values
//   (backup-rows.ts). More rows are expected: a restore writes events of its own.
// - Each Project's rows and each owner's statuses, the same way.
// - Each owner's audit log, entry by entry: when, who by name, what and why (auditKeys).
//
// What it doesn't compare, it says (`notCompared`), so finding nothing is never read as more than it is.
// Ids aren't compared, since each instance gives its own; nor is an account's `formerIds`, to which a
// restore adds the backup's id. The acceptance interface's accounts and repositories are left out, as a
// restore leaves them out. What the copy has besides is named apart from what differs: whoever claimed
// the second instance is there.
import { execFile } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import {
  INTERFACE_OWN,
  localPath,
  type Contents,
  type Grants,
  verifyExport,
} from "./backup.ts";
import { projectDir } from "./backup-projects.ts";
import {
  compareProject,
  compareRows,
  compareStatuses,
  NOT_BY_ROW,
  type Rows,
} from "./backup-rows.ts";
import { auditDir } from "./backup-audit.ts";
import { statusesDir, statusOwners } from "./backup-statuses.ts";

const run = promisify(execFile);

type Line = Readonly<Record<string, unknown>>;

interface Compared {
  /** What was looked at, counted. */
  readonly accounts: number;
  readonly repositories: number;
  readonly refs: number;
  readonly projects: number;
  readonly statuses: number;
  /** The rows looked for by value, in repositories, Projects and statuses. */
  readonly rows: number;
  /** What wasn't compared, each a line that says why. */
  readonly notCompared: readonly string[];
  /** The audit log's entries compared, of every owner. */
  readonly audit: number;
  /** What the copy lacks or has otherwise, each a line that says where. */
  readonly differs: readonly string[];
  /** The copy's accounts and repositories that the backup doesn't have. */
  readonly extra: readonly string[];
}

const json = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

const ownerOf = (name: string): string =>
  name.slice(0, name.includes("/") ? name.indexOf("/") : undefined);
const interfaces = (name: string): boolean =>
  INTERFACE_OWN.has(ownerOf(name).toLowerCase());

/** The keys that hold ids, each instance's own. */
const IDS: ReadonlySet<string> = new Set(["id", "formerIds"]);

/** A value with its keys in order, a list in its members' order, and no ids: only what it says. */
function plain(v: unknown): unknown {
  if (Array.isArray(v))
    return v
      .map((x): unknown => plain(x))
      .sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1));
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k]) => !IDS.has(k))
      .sort(([x], [y]) => (x < y ? -1 : 1))
      .map(([k, x]) => [k, plain(x)]),
  );
}

/** Whether two values say the same; one left out says what a null does. */
const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(plain(a ?? null)) === JSON.stringify(plain(b ?? null));

/** The fields `a` and `b` differ in. */
const fieldsOf = (a: Line, b: Line): string[] =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (k) => !IDS.has(k) && !same(a[k], b[k]),
  );

/** accounts.jsonl: the instance's sign-in, then its accounts by login. */
function accountsOf(dir: string): {
  readonly signin: Line;
  readonly accounts: ReadonlyMap<string, Line>;
} {
  const [head, ...lines] = readFileSync(join(dir, "accounts.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Line);
  return {
    signin: (head?.["signin"] ?? {}) as Line,
    accounts: new Map(
      lines
        .map((a): [string, Line] => [String(a["login"]).toLowerCase(), a])
        .filter(([login]) => !interfaces(login)),
    ),
  };
}

/** A repository's refs as its export has them. */
function refsOf(repo: string): Map<string, string> {
  const [head, ...rows] = readFileSync(
    join(repo, "tables", "refs.jsonl"),
    "utf8",
  )
    .split("\n")
    .filter((l) => l !== "");
  const { columns } = JSON.parse(head ?? "{}") as { columns: string[] };
  const name = columns.indexOf("name");
  const oid = columns.indexOf("oid");
  return new Map(
    rows.map((l) => {
      const row = JSON.parse(l) as unknown[];
      return [String(row[name]), String(row[oid])];
    }),
  );
}

/**
 * Git's own check of an export: a repository of its packs and refs alone, and `git fsck` in it. Null
 * where the folder was brought without its packs: then nothing here says the git data is whole.
 */
async function fsck(
  repo: string,
  refs: ReadonlyMap<string, string>,
): Promise<string[] | null> {
  const { objects } = json(join(repo, "contents.json")) as Contents;
  const packs = objects.filter((o) => o.path.endsWith(".pack"));
  if (refs.size === 0 && packs.length === 0) return [];
  if (!packs.some((o) => existsSync(join(repo, localPath(o.path)))))
    return null;
  // Beside the export, so its packs are linked and not copied.
  const git = mkdtempSync(join(repo, ".fsck-"));
  try {
    await run("git", ["init", "--quiet", "--bare", git]);
    const into = join(git, "objects", "pack");
    mkdirSync(into, { recursive: true });
    for (const [i, o] of packs.entries()) {
      const pack = join(into, `pack-${String(i)}.pack`);
      linkSync(join(repo, localPath(o.path)), pack);
      await run("git", ["index-pack", pack], { cwd: git });
    }
    writeFileSync(
      join(git, "packed-refs"),
      [...refs].map(([ref, oid]) => `${oid} ${ref}\n`).join(""),
    );
    await run("git", ["fsck", "--full", "--no-dangling", "--no-progress"], {
      cwd: git,
      maxBuffer: 1 << 28,
    });
    return [];
  } catch (e) {
    const { stderr, message } = e as Error & { stderr?: string };
    const why = stderr === undefined || stderr === "" ? message : stderr;
    return [`git fsck: ${why.trim().slice(0, 500)}`];
  } finally {
    rmSync(git, { recursive: true, force: true });
  }
}

/** What comparing one thing found, and what it didn't look at. */
interface Found {
  readonly differs: readonly string[];
  readonly rows: Rows | undefined;
  /** Whether git's check ran, on the copy's own packs. */
  readonly checked: boolean;
}

/** The files a repository keeps that aren't git's (CI logs, release assets), by what's in them. */
const filesOf = (repo: string): string[] =>
  (json(join(repo, "contents.json")) as Contents).objects
    .filter((o) => !o.path.startsWith("packs/") && !o.path.includes("/events/"))
    .map((o) => o.sha256);

/** What differs between one repository's two exports. */
async function repository(
  here: string,
  there: string,
  want: ReadonlyMap<string, string>,
): Promise<Found> {
  const { objects } = json(join(there, "contents.json")) as Contents;
  const files = objects.map((o) => join(there, localPath(o.path)));
  // A folder may be brought without its packs and stored files: then they're known by contents.json.
  const without = files.length > 0 && !files.some((f) => existsSync(f));
  const gone = new Set(without ? files.map((f) => `missing ${f}`) : []);
  const whole = (await verifyExport(there)).filter((p) => !gone.has(p));
  if (whole.length > 0)
    return { differs: whole, rows: undefined, checked: false };
  const got = refsOf(there);
  // The acceptance interface's own accounts are left out of a restore, and so out of what it grants.
  const grants = (dir: string): unknown => {
    const file = join(dir, "grants.json");
    if (!existsSync(file)) return null;
    const g = json(file) as Partial<Grants>;
    return {
      ...g,
      collaborators: (g.collaborators ?? []).filter(
        (c) => !interfaces(c.login),
      ),
      shutOut: (g.shutOut ?? []).filter((login) => !interfaces(login)),
    };
  };
  const held = new Set(filesOf(there));
  const lost = filesOf(here).filter((sha256) => !held.has(sha256)).length;
  const rows = compareRows(here, there, interfaces);
  const git = await fsck(there, got);
  return {
    differs: [
      ...[...want]
        .filter(([ref, oid]) => got.get(ref) !== oid)
        .map(([ref, oid]) => `${ref} is ${got.get(ref) ?? "gone"}, not ${oid}`),
      ...[...got.keys()]
        .filter((ref) => !want.has(ref))
        .map((ref) => `${ref} wasn't in the backup`),
      ...(same(grants(here), grants(there)) ? [] : ["who has access differs"]),
      ...(lost > 0
        ? [`${String(lost)} stored files aren't there as they were`]
        : []),
      ...rows.differs,
      ...(git ?? []),
    ],
    rows,
    checked: git !== null,
  };
}

/**
 * What differs in whether a repository was deleted, by its two exports' manifests: deleted in both, by the
 * same person, with the time it had left less what passed between them, or there in both. One undeleted
 * there since the restore differs, and says so.
 */
function deletion(here: string, there: string): string[] {
  interface Told {
    readonly exported_at: string;
    readonly deleted?: {
      readonly by: string | null;
      readonly left_ms: number;
    } | null;
  }
  // A wiki's folder says nothing of it: it's as its repository is.
  const told = (repo: string): Told | undefined => {
    const file = join(repo, "manifest.json");
    return existsSync(file) ? (json(file) as Told) : undefined;
  };
  const [was, is] = [told(here), told(there)];
  const [a, b] = [was?.deleted ?? null, is?.deleted ?? null];
  if (a === null)
    return b === null ? [] : ["it's deleted, and wasn't in the backup"];
  if (b === null) return ["it isn't deleted, and was in the backup"];
  const passed =
    Date.parse(is?.exported_at ?? "") - Date.parse(was?.exported_at ?? "");
  const used = a.left_ms - b.left_ms;
  return [
    ...(a.by === b.by
      ? []
      : [`deleted by ${b.by ?? "nobody"}, not ${a.by ?? "nobody"}`]),
    ...(used >= 0 && used <= passed
      ? []
      : [
          `it can be undeleted for ${String(b.left_ms)} ms more, and had ${String(a.left_ms)} ms left ${String(passed)} ms earlier`,
        ]),
  ];
}

/** Everything in `dir`'s backup against `copy`'s, both as `pnpm backup backup` writes them. */
async function compareBackups(
  dir: string,
  copy: string,
  say: (line: string) => void = () => undefined,
): Promise<Compared> {
  interface Report {
    readonly done: readonly string[];
    readonly failed: readonly unknown[];
    readonly projects: readonly string[] | null;
  }
  const differs: string[] = [];
  const extra: string[] = [];
  const [was, is] = [dir, copy].map(
    (d) => json(join(d, "backup.json")) as Report,
  ) as [Report, Report];
  for (const [d, r] of [
    [dir, was],
    [copy, is],
  ] as const)
    if (r.failed.length > 0)
      differs.push(
        `${basename(d)} isn't whole: ${String(r.failed.length)} failed when it was taken (its backup.json)`,
      );

  const a = accountsOf(dir);
  const b = accountsOf(copy);
  for (const field of fieldsOf(a.signin, b.signin))
    // A restore leaves joining by invitation, for the administrator to open (backup.ts restoreSignin).
    if (field !== "join" || b.signin["join"] !== "invite")
      differs.push(`signing in: ${field} differs`);
  for (const [login, account] of a.accounts) {
    const there = b.accounts.get(login);
    if (there === undefined) differs.push(`${login}: not there`);
    else
      for (const field of fieldsOf(account, there))
        differs.push(`${login}: ${field} differs`);
  }
  for (const login of b.accounts.keys())
    if (!a.accounts.has(login)) extra.push(login);

  const repositories = was.done.filter((n) => !interfaces(n));
  const back = new Map(is.done.map((n) => [n.toLowerCase(), n]));
  let refs = 0;
  let rows = 0;
  let unchecked = 0;
  const skipped = new Map<string, number>();
  const took = (r: Rows | undefined): void => {
    if (r === undefined) return;
    rows += r.compared;
    for (const [t, n] of Object.entries(r.skipped))
      skipped.set(t, (skipped.get(t) ?? 0) + n);
  };
  for (const [i, name] of repositories.entries()) {
    say(`${String(i + 1)} of ${String(repositories.length)} repositories`);
    const here = join(dir, ...name.split("/"));
    const want = refsOf(here);
    refs += want.size;
    const there = back.get(name.toLowerCase());
    if (there === undefined) {
      differs.push(`${name}: not there`);
      continue;
    }
    const found = await repository(here, join(copy, ...there.split("/")), want);
    took(found.rows);
    if (!found.checked) unchecked++;
    differs.push(
      ...[
        ...found.differs,
        ...deletion(here, join(copy, ...there.split("/"))),
      ].map((f) => `${name}: ${f}`),
    );
  }
  const held = new Set(repositories.map((n) => n.toLowerCase()));
  for (const name of is.done)
    if (!interfaces(name) && !held.has(name.toLowerCase())) extra.push(name);

  const projects = (was.projects ?? []).filter((n) => !interfaces(n));
  for (const name of projects) {
    const there = projectDir(copy, name);
    if (!existsSync(there)) {
      differs.push(`Project ${name}: not there`);
      continue;
    }
    const found = compareProject(projectDir(dir, name), there);
    took(found);
    differs.push(...found.differs.map((f) => `Project ${name}: ${f}`));
  }

  const file = (d: string, owner: string): string =>
    join(statusesDir(d), "tables", `${owner}.jsonl`);
  // A login may come back in other capitals: each owner's file there, by its login in small ones.
  const spoke = new Map(statusOwners(copy).map((o) => [o.toLowerCase(), o]));
  let statuses = 0;
  for (const owner of statusOwners(dir).filter((o) => !interfaces(o))) {
    const there = spoke.get(owner.toLowerCase()) ?? owner;
    const found = compareStatuses(file(dir, owner), file(copy, there));
    took(found);
    statuses += found.compared;
    differs.push(...found.differs.map((f) => `${owner}: ${f}`));
  }
  const audit = compareAudit(dir, copy);
  differs.push(...audit.differs);

  const notCompared = [
    "the ids each instance gives, the former ids a restore keeps beside an account, and who may see a restored repository or Project: each is private until it's published",
    ...[...skipped].map(
      ([t, n]) =>
        `${t}: ${String(n)} rows (${NOT_BY_ROW[t] ?? "a table githost doesn't know, which a restore leaves in the backup"})`,
    ),
    ...(unchecked > 0
      ? [
          `the git data of ${String(unchecked)} repositories: the copy's folder has no packs, so clone each and run git fsck`,
        ]
      : []),
  ];
  return {
    accounts: a.accounts.size,
    repositories: repositories.length,
    refs,
    projects: projects.length,
    statuses,
    rows,
    notCompared,
    audit: audit.entries,
    differs,
    extra,
  };
}

/**
 * Each owner's audit entries in `d`, counted by what a reader sees of each: when, who did it by the
 * name the backup gave them, what, and why. Ids aren't compared, since each instance gives its own; a
 * restored log is in the copy beside the entries the restore wrote, which are more.
 */
function auditKeys(d: string): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  const file = join(auditDir(d), "contents.json");
  if (!existsSync(file)) return out;
  for (const table of Object.keys((json(file) as Contents).tables)) {
    if (table.endsWith(".names") || interfaces(table)) continue;
    const keys = new Map<string, number>();
    for (const l of readFileSync(
      join(auditDir(d), "tables", `${table}.jsonl`),
      "utf8",
    )
      .split("\n")
      .filter(Boolean)) {
      const { entry, named } = JSON.parse(l) as {
        entry: {
          at: number;
          what: string;
          from: { why: string } | null;
          by: { id: number } | null;
        };
        named: { account: Record<string, string> };
      };
      const by =
        entry.by === null
          ? "nobody"
          : (named.account[String(entry.by.id)] ?? "someone unnamed");
      const key = `${new Date(entry.at).toISOString()} ${entry.what} by ${by}${entry.from === null ? "" : `, ${entry.from.why}`}`;
      keys.set(key, (keys.get(key) ?? 0) + 1);
    }
    out.set(table.toLowerCase(), keys);
  }
  return out;
}

/** Every audit entry the backup in `dir` holds against the copy's: how many, and each one it lacks. */
function compareAudit(
  dir: string,
  copy: string,
): { readonly entries: number; readonly differs: string[] } {
  let entries = 0;
  const differs: string[] = [];
  const logged = auditKeys(copy);
  for (const [owner, keys] of auditKeys(dir)) {
    const there = logged.get(owner) ?? new Map<string, number>();
    for (const [key, n] of keys) {
      entries += n;
      const m = there.get(key) ?? 0;
      if (m < n)
        differs.push(
          `${owner}: audit log has ${String(m)} of ${String(n)} entries ${key}`,
        );
    }
  }
  return { entries, differs };
}

export type { Compared };
export { compareAudit, compareBackups };
