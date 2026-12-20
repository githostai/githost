// What a backup held against what a restore brought back (`pnpm backup compare <backup> <copy>`): the
// second folder is a backup of the instance the first was restored onto (docs/selfhost/backup.md, "What
// to rehearse"). Both are read from disk, so it needs no token and asks no instance anything.
//
// - Accounts, field by field, agents' grants among them, and who may join.
// - Each repository: every ref where it was, its git data whole (`git fsck` on the copy's own packs),
//   who has access, and no table with fewer rows. More is expected: a restore writes events of its own.
// - Each Project's tables and each owner's statuses, by rows.
// - Each owner's audit log, entry by entry: when, who by name, what and why (auditKeys).
//
// Ids aren't compared, since each instance gives its own. The acceptance interface's accounts and
// repositories are left out, as a restore leaves them out. What the copy has besides is named apart from
// what differs: whoever claimed the second instance is there.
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
  verifyExport,
} from "./backup.ts";
import { projectDir } from "./backup-projects.ts";
import { auditDir } from "./backup-audit.ts";
import { statusesDir } from "./backup-statuses.ts";

const run = promisify(execFile);

/** Tables whose rows are the export's own account of it: people nobody here is come back as no one. */
const NOT_COUNTED: ReadonlySet<string> = new Set(["people", "sqlite_sequence"]);

type Line = Readonly<Record<string, unknown>>;

interface Compared {
  /** What was looked at, counted. */
  readonly accounts: number;
  readonly repositories: number;
  readonly refs: number;
  readonly projects: number;
  readonly statuses: number;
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

/** A value with its keys in order, a list in its members' order, and no ids: only what it says. */
function plain(v: unknown): unknown {
  if (Array.isArray(v))
    return v
      .map((x): unknown => plain(x))
      .sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1));
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k]) => k !== "id")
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
    (k) => k !== "id" && !same(a[k], b[k]),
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

/** Each table with fewer rows in `there` than in `here`, as contents.json counts them. */
function fewer(here: string, there: string): string[] {
  const rows = (dir: string): Contents["tables"] =>
    (json(join(dir, "contents.json")) as Contents).tables;
  const got = rows(there);
  return Object.entries(rows(here)).flatMap(([t, { rows: n }]) => {
    const m = got[t]?.rows ?? 0;
    return m < n && !NOT_COUNTED.has(t)
      ? [`${t} has ${String(m)} rows, not ${String(n)}`]
      : [];
  });
}

/** Git's own check of an export: a repository of its packs and refs alone, and `git fsck` in it. */
async function fsck(
  repo: string,
  refs: ReadonlyMap<string, string>,
): Promise<string[]> {
  const { objects } = json(join(repo, "contents.json")) as Contents;
  const packs = objects.filter((o) => o.path.endsWith(".pack"));
  if (refs.size === 0 && packs.length === 0) return [];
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

/** What differs between one repository's two exports. */
async function repository(
  here: string,
  there: string,
  want: ReadonlyMap<string, string>,
): Promise<string[]> {
  const whole = await verifyExport(there);
  if (whole.length > 0) return whole;
  const got = refsOf(there);
  const grants = (dir: string): unknown => {
    const file = join(dir, "grants.json");
    return existsSync(file) ? json(file) : null;
  };
  return [
    ...[...want]
      .filter(([ref, oid]) => got.get(ref) !== oid)
      .map(([ref, oid]) => `${ref} is ${got.get(ref) ?? "gone"}, not ${oid}`),
    ...[...got.keys()]
      .filter((ref) => !want.has(ref))
      .map((ref) => `${ref} wasn't in the backup`),
    ...(same(grants(here), grants(there)) ? [] : ["who has access differs"]),
    ...fewer(here, there),
    ...(await fsck(there, got)),
  ];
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
  for (const [i, name] of repositories.entries()) {
    say(`${String(i + 1)} of ${String(repositories.length)} repositories`);
    const here = join(dir, ...name.split("/"));
    const want = refsOf(here);
    refs += want.size;
    const there = back.get(name.toLowerCase());
    const found =
      there === undefined
        ? ["not there"]
        : [
            ...(await repository(here, join(copy, ...there.split("/")), want)),
            ...deletion(here, join(copy, ...there.split("/"))),
          ];
    differs.push(...found.map((f) => `${name}: ${f}`));
  }
  const held = new Set(repositories.map((n) => n.toLowerCase()));
  for (const name of is.done)
    if (!interfaces(name) && !held.has(name.toLowerCase())) extra.push(name);

  const projects = (was.projects ?? []).filter((n) => !interfaces(n));
  for (const name of projects) {
    const there = projectDir(copy, name);
    const found = existsSync(there)
      ? fewer(projectDir(dir, name), there)
      : ["not there"];
    differs.push(...found.map((f) => `Project ${name}: ${f}`));
  }

  const statuses = (d: string): Map<string, number> => {
    const file = join(statusesDir(d), "contents.json");
    if (!existsSync(file)) return new Map();
    return new Map(
      Object.entries((json(file) as Contents).tables)
        .filter(([owner]) => !interfaces(owner))
        .map(([owner, t]) => [owner.toLowerCase(), t.rows]),
    );
  };
  const said = statuses(dir);
  const here = statuses(copy);
  for (const [owner, n] of said) {
    const m = here.get(owner) ?? 0;
    if (m < n)
      differs.push(`${owner}: ${String(m)} statuses, not ${String(n)}`);
  }
  const audit = compareAudit(dir, copy);
  differs.push(...audit.differs);
  return {
    accounts: a.accounts.size,
    repositories: repositories.length,
    refs,
    projects: projects.length,
    statuses: [...said.values()].reduce((x, y) => x + y, 0),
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
