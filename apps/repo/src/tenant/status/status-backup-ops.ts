// An owner's statuses in the instance's backup, and brought back from one (githost/githost#190): a
// site administrator's, or the scheduled backup's acting for one, through api (S(api, admin)).
//
// Read a page at a time with no snapshot. A status is numbered as it's said and never changes but to
// lose its words, be cleared, or name an issue by its number, so each row read is a whole one, and
// one said during the backup is in it or in the next.
//
// Brought back under the number it had, which is its place in what its agent said. So a page goes
// in only where nothing newer is: an owner with statuses of its own here is left as it is. The same
// page sent again changes nothing.
//
// What a name doesn't find here: a person or agent is the ghost, as in a repository's restore; a
// repository keeps an id past any this instance gives (ELSEWHERE), so the status still says which
// issue it was about and nobody can be shown it through that repository.
import { primaryReads } from "@githost/directory/d1";
import {
  MAX_LOOKUP,
  ownersOfAgents,
  reposByIds,
  reposByNames,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { ELSEWHERE, GHOST_ID } from "../../export/restore-remap.ts";
import { directoryPort } from "../../repo/ports.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as ListingSql from "../listing/listing-sql.ts";
import * as RetiredSql from "../listing/retired-sql.ts";
import type * as Tenant from "../tenant.ts";
import {
  isInt,
  isIntOrNull,
  isObject,
  isStr,
  type Json,
} from "../tenant-parse.ts";
import * as Status from "./status.ts";
import * as StatusBackup from "./status-backup.ts";
import * as StatusBackupSql from "./status-backup-sql.ts";
import type { BackupRow } from "./status-backup-sql.ts";
import { listedOf } from "./status-ops.ts";
import * as StatusSql from "./status-sql.ts";

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "invalid", message });
};

const reposOf = (row: BackupRow): number[] => [
  ...(row.issue_repo_id === null ? [] : [row.issue_repo_id]),
  // This column's own writers, insertStatus and restore() below.
  ...(JSON.parse(row.copies) as number[]),
];

/** The first of `rows` whose repositories the directory looks up at once: at least one. */
function withinLookup(rows: readonly BackupRow[]): BackupRow[] {
  const repos = new Set<number>();
  const past = rows.findIndex((row) => {
    for (const id of reposOf(row)) repos.add(id);
    return repos.size > MAX_LOOKUP;
  });
  return rows.slice(0, past === -1 ? undefined : past);
}

/** `GET /statuses/backup`: a page after status `after`, oldest first. The directory (2). */
async function page(
  { context }: Tenant.ContextAccess,
  after: number,
): Promise<StatusBackup.SavedPage> {
  const { env, sql, directory } = context;
  const found = StatusBackupSql.selectAfter(sql, after, Status.MAX_PAGE + 1);
  const rows = withinLookup(found.slice(0, Status.MAX_PAGE));
  const accounts = new Set(
    rows.flatMap((r) =>
      [r.agent_id, r.creator_id, r.removed_by, r.scope_org_id].filter(
        (id) => id !== null,
      ),
    ),
  );
  const [logins, repos] = await Promise.all([
    accounts.size === 0
      ? new Map<number, string>()
      : directoryPort(env, directory).logins([...accounts]),
    reposByIds(directory, [...new Set(rows.flatMap(reposOf))]),
  ]);
  const login = (id: number | null): string | null =>
    id === null ? null : (logins.get(id) ?? null);
  const repository = (repoId: number): StatusBackup.NamedRepo => {
    const repo = repos.get(repoId);
    return {
      repoId,
      name: repo === undefined ? null : repo.owner + "/" + repo.name,
    };
  };
  return {
    statuses: rows.map((r) => ({
      id: r.seq,
      at: r.at,
      by: login(r.agent_id),
      creator: login(r.creator_id),
      session: r.session,
      text: r.text,
      issue:
        r.issue_repo_id === null || r.issue_repo === null
          ? null
          : {
              repository: repository(r.issue_repo_id),
              repo: r.issue_repo,
              number: r.issue_number,
              path: r.issue_path,
            },
      copies: (JSON.parse(r.copies) as number[]).map(repository),
      removed:
        r.removed_at === null
          ? null
          : { by: login(r.removed_by), at: r.removed_at },
      emoji: r.emoji,
      expiresAt: r.expires_at,
      limited: r.limited === 1,
      clearedAt: r.cleared_at,
      scope:
        r.scope === "org"
          ? { kind: "org", org: login(r.scope_org_id) }
          : r.scope === "public"
            ? { kind: "public" }
            : null,
    })),
    next: rows.length < found.length ? (rows.at(-1)?.seq ?? null) : null,
  };
}

const strOrNull = (v: unknown): v is string | null => v === null || isStr(v);

const isRepo = (v: unknown): v is StatusBackup.NamedRepo =>
  isObject(v) && isInt(v.repoId) && strOrNull(v.name);

const isSaved = (v: unknown): v is StatusBackup.SavedStatus =>
  isObject(v) &&
  isInt(v.id) &&
  v.id > 0 &&
  isInt(v.at) &&
  strOrNull(v.by) &&
  strOrNull(v.creator) &&
  strOrNull(v.session) &&
  isStr(v.text) &&
  (v.issue === null ||
    (isObject(v.issue) &&
      isRepo(v.issue.repository) &&
      isStr(v.issue.repo) &&
      isIntOrNull(v.issue.number) &&
      strOrNull(v.issue.path) &&
      (v.issue.number === null) !== (v.issue.path === null))) &&
  Array.isArray(v.copies) &&
  v.copies.length <= Status.MAX_COPIES &&
  v.copies.every(isRepo) &&
  (v.removed === null ||
    (isObject(v.removed) && strOrNull(v.removed.by) && isInt(v.removed.at))) &&
  strOrNull(v.emoji) &&
  isIntOrNull(v.expiresAt) &&
  typeof v.limited === "boolean" &&
  isIntOrNull(v.clearedAt) &&
  (v.scope === null ||
    (isObject(v.scope) &&
      (v.scope.kind === "public" ||
        (v.scope.kind === "org" && strOrNull(v.scope.org)))));

/** `POST /statuses/backup`'s body: {statuses}, as `page` answered them. */
function parsePage(body: Json): readonly StatusBackup.SavedStatus[] {
  const { statuses } = body;
  if (
    !Array.isArray(statuses) ||
    statuses.length > StatusBackup.RESTORE_PAGE ||
    !statuses.every(isSaved)
  )
    return invalid(
      "statuses: at most " +
        String(StatusBackup.RESTORE_PAGE) +
        " as a backup has them",
    );
  return statuses;
}

/**
 * The accounts and repositories `statuses` name, as this instance has them: the directory (3).
 * `speaker` is only this Tenant's owner or one of its agents: a login from the backup that names
 * another owner's agent here (an owner renamed since, say) is the ghost, as one that isn't here is.
 */
async function here(
  { env, entity }: Tenant.Context,
  statuses: readonly StatusBackup.SavedStatus[],
): Promise<{
  readonly account: (login: string | null) => number | undefined;
  readonly speaker: (login: string | null) => number | undefined;
  readonly repository: (repo: StatusBackup.NamedRepo) => number | undefined;
}> {
  // A restore resolves what its earlier requests made, which a replica may not have yet: the primary
  // (#475). Its own Reads rather than the unit's, which may have started on a replica: only a
  // restore calls this, and it opens none besides.
  const directory = primaryReads(env.directory);
  const logins = new Set(
    statuses
      .flatMap((s) => [
        s.by,
        s.creator,
        s.removed?.by ?? null,
        s.scope?.kind === "org" ? s.scope.org : null,
      ])
      .filter((l) => l !== null)
      .map((l) => l.toLowerCase()),
  );
  const names = [
    ...new Set(
      statuses
        .flatMap((s) => [
          ...(s.issue === null ? [] : [s.issue.repository]),
          ...s.copies,
        ])
        .flatMap(({ name }) => (name === null ? [] : [name])),
    ),
  ];
  // Retired agents too: what they said is theirs still.
  const found =
    logins.size === 0
      ? Promise.resolve(new Map<string, number>())
      : directoryPort(env, directory).ids([...logins], "retired-too");
  const speakers = statuses.flatMap((s) =>
    s.by === null ? [] : [s.by.toLowerCase()],
  );
  const [accounts, owners, repos] = await Promise.all([
    found,
    found.then((ids) =>
      ownersOfAgents(
        directory,
        speakers.flatMap((l) => {
          const id = ids.get(l);
          return id === undefined ? [] : [id];
        }),
      ),
    ),
    reposByNames(
      directory,
      names.map((full) => {
        const [owner = "", name = ""] = full.split("/");
        return { owner, name };
      }),
    ),
  ]);
  const ids = new Map(
    names.flatMap((name, i) => {
      const repo = repos[i];
      // An old name's repository isn't the one restored under it.
      return repo === undefined || repo.redirected
        ? []
        : [[name, repo.id] as const];
    }),
  );
  const account = (login: string | null): number | undefined =>
    login === null ? undefined : accounts.get(login.toLowerCase());
  return {
    account,
    speaker: (login) => {
      const id = account(login);
      return id === entity.tenantId ||
        (id !== undefined && owners.get(id) === entity.tenantId)
        ? id
        : undefined;
    },
    repository: ({ name }) => (name === null ? undefined : ids.get(name)),
  };
}

/**
 * `POST /statuses/backup`: a page put back, in the order it was said. A repository is one by the name
 * the page gives it, so a caller names only those its restore put back (scripts/backup-statuses.ts).
 * 409 where a newer status is here already. Answers how many went in. The directory (2).
 */
async function restore(
  { context }: Tenant.ContextAccess,
  statuses: readonly StatusBackup.SavedStatus[],
  now: number,
): Promise<StatusBackup.Restored> {
  const { account, speaker, repository } = await here(context, statuses);
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const spoke = new Set<number>();
    let restored = 0;
    let speakers = 0;
    const repositories = new Set<string>();
    // A repository by a name the page gives that isn't here: no repository, and counted once.
    const found = (r: StatusBackup.NamedRepo): number | undefined => {
      const id = repository(r);
      if (id === undefined && r.name !== null) repositories.add(r.name);
      return id;
    };
    for (const s of statuses) {
      if (StatusBackupSql.selectAt(sql, s.id) === s.at) continue;
      if (StatusBackupSql.selectLast(sql) >= s.id)
        throw new HttpError({
          status: 409,
          type: "conflict",
          message:
            "This account has statuses of its own here, so the backup's can't go before them",
        });
      const by = speaker(s.by) ?? GHOST_ID;
      if (s.by !== null && by === GHOST_ID) speakers++;
      StatusBackupSql.insert(sql, {
        seq: s.id,
        at: s.at,
        agent_id: by,
        // Who made it as this Tenant has its chain, as when it's said (status-ops.ts), never the
        // backup's word.
        creator_id:
          by === GHOST_ID
            ? null
            : (DirectorySql.selectChain(sql, by)?.[0] ?? null),
        session: s.session,
        text: s.text,
        issue_repo_id:
          s.issue === null
            ? null
            : (found(s.issue.repository) ??
              ELSEWHERE + s.issue.repository.repoId),
        issue_repo: s.issue?.repo ?? null,
        issue_number: s.issue?.number ?? null,
        issue_path: s.issue?.path ?? null,
        copies: JSON.stringify(
          s.copies.flatMap((c) => {
            const id = found(c);
            return id === undefined ? [] : [id];
          }),
        ),
        removed_by:
          s.removed === null ? null : (account(s.removed.by) ?? GHOST_ID),
        removed_at: s.removed?.at ?? null,
        emoji: s.emoji,
        expires_at: s.expiresAt,
        limited: s.limited ? 1 : 0,
        cleared_at: s.clearedAt,
        scope: s.scope?.kind ?? null,
        // An organization that isn't here has nobody in it, so nobody is shown it.
        scope_org_id:
          s.scope?.kind === "org" ? (account(s.scope.org) ?? GHOST_ID) : null,
      });
      if (by !== GHOST_ID) spoke.add(by);
      restored++;
    }
    // Where its owner's lists find each, as when it was said (status-ops.ts keep).
    for (const status of StatusSql.selectLatest(sql, [...spoke]).values()) {
      const { agentId, id } = status;
      DirectorySql.setSaid(sql, agentId, id);
      ListingSql.setStatus(
        sql,
        agentId,
        StatusBackupSql.standsNow(sql, id) ? listedOf(status) : null,
        now,
      );
      RetiredSql.place(sql, agentId);
    }
    return {
      restored,
      unfound: { speakers, repositories: repositories.size },
    };
  });
}

export { page, parsePage, restore };
