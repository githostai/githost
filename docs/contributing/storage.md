---
title: How storage changes
description: "For contributors: how to change what githost stores: each store's migrations, the rules they keep to and why, and deleting a Durable Object class."
order: 5
---

# How storage changes

This page is for whoever changes githost's tables, databases or Durable Object classes.

An instance holds people's repositories, issues and history. An upgrade that loses or corrupts them is the worst thing githost can do, so every store changes the same way: through a versioned, append-only list of schema migrations that the store's one writer applies to whatever state it already has.

## The stores

| Store                  | What changes it                                                                                                                                      | Where the version is recorded    |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Durable Object SQLite  | each aspect's migrations, `apps/<worker>/migrations/<aspect>/NNNN-<name>.sql`, applied by the object itself on start (`packages/lib/src/migrate.ts`) | `_migrations` in each object     |
| D1 databases           | numbered `.sql` files per database, applied by `pnpm selfhost` before it deploys (`scripts/d1-migrations.ts`)                                        | `d1_migrations` in each database |
| Durable Object classes | each Worker's declared classes (`config/workers.ts`, its `resources.ts`)                                                                             | Cloudflare                       |

## Durable Object SQLite

Each Domain keeps its tables by _aspect_: a repository's Domain holds `refs`, `packs`, `issues`, `pulls`, `ci` and the rest, each aspect owning its tables. Every aspect has its own numbered, append-only list of migrations, one `.sql` file per entry under `apps/<worker>/migrations/<aspect>/`, imported as text and listed in the aspect's `<aspect>-sql.ts` as `{ aspect, version, name, sql }`. The Domain's list is every aspect's entries, in the order they apply.

On every start, the object calls `applyAspectMigrations(ctx.storage, LIST)`. It reads `_migrations` (one SELECT), runs each entry it hasn't recorded, in order, and records it. Each entry runs in its own transaction together with its record, so it happens whole or not at all, and once per object. An object that sits idle through three releases applies all three releases' entries, in order, the next time it wakes.

### Adding a column (or a table, or an index)

1. Write the aspect's next file, for example `apps/repo/migrations/issues/0004-issue-pinned.sql`:
   ```sql
   -- Pinned issues (GitHub's pinned_issue): null until pinned.
   ALTER TABLE issues ADD COLUMN pinned_at INTEGER;
   ```
2. Import it in the aspect's `-sql.ts` and append its entry to the aspect's list.
3. That's all. `applyAspectMigrations` checks that each aspect's versions climb by one from its first file's, with no gaps or repeats.

### The rules, and why

- **Append only.** Never edit, renumber or remove an entry that has landed on main. Objects that applied it won't run it again, so an edit reaches only new objects, and the two drift apart without anyone noticing. A fix is a new entry. An aspect whose code is deleted leaves the list, and a new entry drops its tables. A backup names the entries its objects had applied, and a restore refuses one that names an entry the list no longer has. v0.11.0 is the one exception to this rule. It replaced every entry before it with one for each aspect that has tables, which makes them as they stood then. So an object can't be [recovered to a moment before it](../selfhost/backup.md#on-a-bad-day).
- **A rebuilt table gets its triggers back.** SQLite can't change some things about a table, such as making a column `NOT NULL`, so an entry makes a new table, copies the rows, drops the old one and renames. Dropping it drops every trigger on it, and some belong to another aspect, whose own files already ran. So the entry makes each of them again. Find them with `grep -rn 'ON <table>' apps/*/migrations`. Nothing fails if one is missed, and a new object has them all: only the objects that already exist lose them, and the counts they kept go wrong.
- **Schema, not data.** An entry changes tables: it adds, alters or drops them, and a column it adds has a default. githost runs no data migration over what an older release wrote. A change that would need one (a value computed from other rows, data moved between objects) is designed so it doesn't, or waits until it can.
- **One release at a time.** A release reads what its own entries made; nothing promises that the release before it can read the result. So a rename or a drop can land in the same release as the code that stops reading the old shape, and the way back is a backup, not a rollback.
- **Bounded.** An entry runs inside one object's start, so it may only do work bounded by that object's own rows: an ALTER, an index. Anything that reaches other objects, D1 or R2 runs in the object's alarm or through a queue, in pages, like any other growing work.
- **No guarded ALTERs in constructors.** No try/catch ALTERs or `pragma_table_info` checks: an entry runs exactly when it's needed, so it doesn't guard itself. No inline `CREATE TABLE` either: a table is made by its aspect's migration.
- **Exports follow the schema.** An export ([Backups](../selfhost/backup.md)) records every migration its objects had applied. A repository's restore builds its tables with those, puts the rows in, and then applies what the running version has beyond them, as any object does when it next starts. So an entry has to work on tables that already hold rows. A new table that holds momentary or instance-bound state belongs in the export's not-exported list, with the reason. Retention follows the rows: a window on an exported object (a CI log, an artifact) counts from a time in a row, never from the R2 object's upload time or an R2 lifecycle rule. Restore re-uploads objects, which would restart such a window.

## D1

Each D1 database has one writer, and its migrations are numbered `.sql` files, recorded by file name in the database's own `d1_migrations`. `pnpm selfhost` applies them before it deploys the code that needs them; serve and the tests apply the same files themselves. The rules above apply unchanged.

Each database's first file makes its tables as they stood at v0.11.x, in one step, and keeps the name of the last file it replaced, so a database that had run those files runs nothing. A new change is the next number, appended to the database's list (`packages/directory/src/schema.ts`, or `SIGNIN_MIGRATIONS` in auth's `signin-d1.ts`). A write's schema guard (`packages/directory/src/d1.ts` `write`) refuses ("upgrading") while the database hasn't recorded the list's last file, so code deployed ahead of a migration that failed can't write into the wrong shape.

## Durable Object classes

Cloudflare records each Worker's Durable Object classes. Deleting a class removes its namespace and every object's data permanently, with no trash, so a class is deleted only once nothing reads it and its data has moved or a backup holds it. Renaming a class keeps its data. Cloudflare doesn't roll a Worker back across a class's lifecycle change, one more reason the way back is a backup.

The Workers upload one at a time, and Cloudflare checks each upload against what's live at that moment, so a class leaves in two releases. In the first, the Worker that defines it keeps exporting it (a stub is enough) while every caller stops binding it. In the second, the defining Worker declares it `{ type: "durable-object", state: "deleted" }` in its exports. Cloudflare refuses an upload that drops a class without that tombstone, and an upload that drops or deletes a class another live Worker still binds. The deploy stops there and prints what Cloudflare said, with the Workers before it on the new release and the rest on the old. Deploy again once the class is kept or its binding is gone.

Source: Cloudflare, _Durable Object class exports_ (developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/), read 2026-12-11 and 2026-12-12.

## How it's proven

Not across releases: githost keeps no compatibility with state an older release wrote. The gate proves that one release's data comes out whole and goes back whole. The `backup` suite (`tests/backup/run.ts`) serves the system, seeds it through its own API and git (users, agents, tokens, an org and team, repositories with branches and tags, issues, pull requests with reviews, branch protection, releases, statuses, check runs, a workflow run and a webhook), exports a repository and the whole instance with `scripts/backup.ts`, restores them on the same instance and onto a second, empty one, and compares everything it reads back.
