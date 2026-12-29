// The directory D1 in the test pool: its schema, applied once per test file, and rows a test adds.
import type { D1Database } from "@cloudflare/workers-types";
import {
  DIRECTORY_MIGRATIONS,
  FACTS_MIGRATIONS,
} from "@githost/directory/schema";
import factsTables from "../../../packages/directory/migrations/facts/0004-entry.sql";
import wikiPages from "../../../packages/directory/migrations/facts/0008-wiki-pages.sql";
import factsTopics from "../../../packages/directory/migrations/facts/0006-topics.sql";
import factsEpoch from "../../../packages/directory/migrations/facts/0007-epoch.sql";
import directory from "../../../packages/directory/migrations/directory/0020-no-project-folder.sql";
import projectStatus from "../../../packages/directory/migrations/directory/0021-project-status.sql";
import formerIds from "../../../packages/directory/migrations/directory/0022-former-ids.sql";
import projectTeams from "../../../packages/directory/migrations/directory/0023-project-teams.sql";
import orgDeleted from "../../../packages/directory/migrations/directory/0024-org-deleted.sql";
import agentStopped from "../../../packages/directory/migrations/directory/0025-agent-stopped.sql";
import stuckSteps from "../../../packages/directory/migrations/directory/0026-stuck-steps.sql";
import deletedProjects from "../../../packages/directory/migrations/directory/0027-deleted-projects.sql";
import projectMaker from "../../../packages/directory/migrations/directory/0028-project-maker.sql";
import projectReaders from "../../../packages/directory/migrations/directory/0029-project-readers.sql";
import sharedProjects from "../../../packages/directory/migrations/directory/0030-shared-projects.sql";
import blocks from "../../../packages/directory/migrations/directory/0031-blocks.sql";

/** The fact store's schema (schema.ts FACTS_MIGRATIONS). */
const facts = [factsTables, factsTopics, factsEpoch, wikiPages].join("\n");

/** The directory's schema (schema.ts DIRECTORY_MIGRATIONS), so tests see the tables D1 has. */
const schema = [
  directory,
  projectStatus,
  formerIds,
  projectTeams,
  orgDeleted,
  agentStopped,
  stuckSteps,
  deletedProjects,
  projectMaker,
  projectReaders,
  sharedProjects,
  blocks,
].join("\n");

let applied: Promise<void> | undefined;

/**
 * The schema's statements, without comments: D1 batches them as the migration runner does. A
 * trigger's body (BEGIN … END) holds its own semicolons, so it stays one statement.
 */
function statements(sql: string): string[] {
  const parts = sql
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const out: string[] = [];
  let trigger: string[] | null = null;
  for (const part of parts) {
    if (trigger === null && /^CREATE TRIGGER\b/i.test(part)) trigger = [];
    if (trigger === null) {
      out.push(part);
      continue;
    }
    trigger.push(part);
    if (/^END$/i.test(part)) {
      out.push(trigger.join(";\n"));
      trigger = null;
    }
  }
  return out;
}

/** Apply the directory's schema to `db`, once, recording each file in d1_migrations as wrangler does (a write's guard looks for the last). */
function applyDirectory(db: D1Database): Promise<void> {
  applied ??= (async () => {
    await db.batch([
      ...statements(schema).map((s) => db.prepare(s)),
      db.prepare(
        "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
      ),
      ...DIRECTORY_MIGRATIONS.map((name) =>
        db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name),
      ),
    ]);
  })();
  return applied;
}

/**
 * Apply the fact store's schema to `db` unless it's there (FACTS_MIGRATIONS, recorded as wrangler
 * does), so a Tenant's facts/write lands somewhere in every test that ingests a repository.
 */
async function applyFacts(db: D1Database): Promise<void> {
  const there = await db
    .prepare("SELECT name FROM sqlite_master WHERE name = 'repo_facts'")
    .first();
  if (there !== null) return;
  await db.batch([
    ...[facts].flatMap(statements).map((s) => db.prepare(s)),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
    ),
    ...FACTS_MIGRATIONS.map((name) =>
      db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name),
    ),
  ]);
}

/** A person's account, as auth would have written it. */
async function addAccount(
  db: D1Database,
  a: { readonly id: number; readonly login: string },
): Promise<void> {
  await applyDirectory(db);
  await db
    .prepare(
      "INSERT OR IGNORE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, ?, ?, 'User', 1)",
    )
    .bind(a.id, a.login, a.login.toLowerCase())
    .run();
}

/** An account and its ready repository, as auth and repo would have written them. */
async function addRepo(
  db: D1Database,
  r: {
    readonly ownerId: number;
    readonly owner: string;
    readonly repoId: number;
    readonly name: string;
  },
): Promise<void> {
  await applyDirectory(db);
  await db.batch([
    db
      .prepare(
        "INSERT OR IGNORE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, ?, ?, 'User', 1)",
      )
      .bind(r.ownerId, r.owner, r.owner.toLowerCase()),
    db
      .prepare(
        "INSERT INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (?, ?, ?, ?, 1, 'ready', 1)",
      )
      .bind(r.repoId, r.ownerId, r.name, r.name.toLowerCase()),
    db
      .prepare("INSERT OR REPLACE INTO repo_tenants (id, tenant) VALUES (?, ?)")
      .bind(r.repoId, r.ownerId),
  ]);
}

/** Where a repository lives (its repo_tenants row), as a claim would have written it. */
async function placeRepo(
  db: D1Database,
  repoId: number,
  tenant: number,
): Promise<void> {
  await applyDirectory(db);
  await db
    .prepare("INSERT OR REPLACE INTO repo_tenants (id, tenant) VALUES (?, ?)")
    .bind(repoId, tenant)
    .run();
}

export { addAccount, addRepo, applyDirectory, applyFacts, placeRepo };
