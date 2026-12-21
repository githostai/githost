// A backup's statuses (githost/githost#190): what every person and agent said they were on, kept with
// the owner they belong to and not in any repository.
//
// In a backup folder they're `_statuses/`: tables/<owner>.jsonl, one status a line in the order they
// were said, for each owner that has any, and contents.json with each file's rows and sha256, so the
// check that reads a repository's export reads this too (backup.ts verifyExport). No login starts
// with an underscore, so it can't be taken for a repository's folder.
//
// A restore runs after the repositories', since a status names issues of theirs: only those that
// restore put back are named by it, as a Project's are (backup-projects.ts).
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
  tablePages,
  requireGone,
  unlessGone,
  verifyExport,
  type Client,
  type Contents,
} from "./backup.ts";

interface NamedRepo {
  readonly repoId: number;
  readonly name: string | null;
}

/** A status as the instance gives it: what a restore changes of it, and the rest as it came. */
interface SavedStatus {
  readonly id: number;
  readonly by: string | null;
  readonly issue: { readonly repository: NamedRepo } | null;
  readonly copies: readonly NamedRepo[];
}

/** A page put back, as the instance answers it (repo's status-backup.ts Restored). */
interface Restored {
  readonly restored: number;
  readonly unfound: {
    readonly speakers: number;
    readonly repositories: number;
  };
}

/** The most the instance takes back at once (repo's status-backup.ts RESTORE_PAGE). */
const RESTORE_PAGE = 20;

/** Where a backup keeps its statuses. */
export const statusesDir = (dir: string): string => join(dir, "_statuses");

const api = (login: string): string =>
  `/api/admin/accounts/${encodeURIComponent(login)}/statuses`;

/** What a backup saved of the instance's statuses: how many owners have any, and how many there are. */
export interface StatusesBackedUp {
  readonly owners: number;
  readonly statuses: number;
}

/** Back up every owner's statuses into `dir`'s `_statuses`, whole or not at all. */
export async function backupStatuses(
  c: Client,
  dir: string,
): Promise<StatusesBackedUp> {
  const to = statusesDir(dir);
  const tmp = `${to}.partial`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(join(tmp, "tables"), { recursive: true });
  const contents: Contents = { tables: {}, objects: [] };
  const gone: string[] = [];
  let statuses = 0;
  try {
    for await (const accounts of pages<{ name: string; type: string }>(
      c,
      "/api/admin/export/accounts?limit=500",
    ))
      for (const { name, type } of accounts) {
        if (type !== "User" && type !== "Organization") continue;
        const lines = await unlessGone(gone, name, async () => {
          const lines: string[] = [];
          for (let after: number | null = 0; after !== null;) {
            const page: {
              statuses: readonly SavedStatus[];
              next: number | null;
            } = await c.json("GET", `${api(name)}?after=${String(after)}`);
            for (const s of page.statuses) lines.push(JSON.stringify(s));
            after = page.next;
          }
          return lines;
        });
        if (lines === undefined || lines.length === 0) continue;
        const text = lines.join("\n") + "\n";
        writeFileSync(join(tmp, "tables", `${name}.jsonl`), text);
        contents.tables[name] = {
          rows: lines.length,
          sha256: createHash("sha256").update(text).digest("hex"),
        };
        statuses += lines.length;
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
  return { owners: Object.keys(contents.tables).length, statuses };
}

const linesOf = (dir: string, owner: string): string[] =>
  readFileSync(join(statusesDir(dir), "tables", `${owner}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean);

/** The owners whose statuses the backup in `dir` holds. */
export function statusOwners(dir: string): string[] {
  const file = join(statusesDir(dir), "contents.json");
  if (!existsSync(file)) return [];
  return Object.keys(
    (JSON.parse(readFileSync(file, "utf8")) as Contents).tables,
  );
}

/** Who said what `owner`'s file holds, for nameRetired (backup.ts). */
export const speakersOf = (dir: string, owner: string): string[] => [
  ...new Set(
    linesOf(dir, owner).flatMap((l) => {
      const { by } = JSON.parse(l) as SavedStatus;
      return by === null ? [] : [by];
    }),
  ),
];

/**
 * Put `owner`'s statuses back, in the order they were said. `back` is the repositories this restore put
 * back, by full name: a status about any other names no repository here. Sent again, a page changes
 * nothing, so one whose answer was lost is asked again.
 */
export async function restoreStatuses(
  c: Client,
  dir: string,
  owner: string,
  back: ReadonlySet<string>,
): Promise<number> {
  const problems = await verifyExport(statusesDir(dir));
  if (problems.length > 0)
    throw new Error(`the statuses aren't whole:\n  ${problems.join("\n  ")}`);
  const here = (r: NamedRepo): NamedRepo =>
    r.name !== null && back.has(r.name) ? r : { ...r, name: null };
  let restored = 0;
  let speakers = 0;
  let repositories = 0;
  for (const rows of tablePages(
    linesOf(dir, owner),
    undefined,
    RESTORE_PAGE,
  ) as Generator<SavedStatus[]>) {
    const answer = await c.json<Restored>("POST", api(owner), {
      body: {
        statuses: rows.map((s) => ({
          ...s,
          issue:
            s.issue === null
              ? null
              : { ...s.issue, repository: here(s.issue.repository) },
          copies: s.copies.map(here),
        })),
      },
      again: true,
    });
    restored += answer.restored;
    speakers += answer.unfound.speakers;
    repositories += answer.unfound.repositories;
  }
  // What it named that isn't here, though it should be: an account, or a repository this restore put back.
  if (speakers > 0 || repositories > 0)
    log(
      `${owner}'s statuses: ${String(speakers)} by someone not here, so the ghost's, and ${String(repositories)} repositories it put back not found`,
    );
  return restored;
}
