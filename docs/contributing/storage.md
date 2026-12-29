---
title: How storage changes
description: "For contributors: how to change what githost stores: migrations, rebuilding a table, what an export needs to know, what rows cost, and deleting a Durable Object class."
order: 5
---

# How storage changes

Read this before you add a table, change a column, or add a query that runs often.

An instance holds people's repositories, issues and history, and losing or corrupting them is the worst thing githost can do. So every store changes the same way: through a numbered, append-only list of migrations that the store's one writer applies to whatever state it already has.

## The stores

| Store                  | What changes it                                                                                                                                           | Where the version is recorded    |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Durable Object SQLite  | each aspect's migrations, `apps/<worker>/migrations/<aspect>/NNNN-<name>.sql`, applied by the object itself when it wakes (`packages/lib/src/migrate.ts`) | `_migrations` in each object     |
| D1 databases           | numbered `.sql` files per database, applied by `pnpm selfhost` before it deploys (`scripts/d1-migrations.ts`)                                             | `d1_migrations` in each database |
| Durable Object classes | each Worker's declared classes (`config/workers.ts`, its `resources.ts`)                                                                                  | Cloudflare                       |

## Durable Object SQLite

There's no central database to migrate. Each repository, account and inbox is a Durable Object with its own database, and it upgrades itself when something next wakes it. An object nobody visits keeps its old tables for months, then applies every release's migrations at once, in order. So a migration runs on data much older than the last release.

Inside an object, each _aspect_ (`refs`, `issues`, `pulls`) owns its tables and has its own list of migrations, one `.sql` file each, under `apps/<worker>/migrations/<aspect>/`. The Domain joins every aspect's list into one, in the order they apply. Each migration runs in one transaction with its row in `_migrations`, so it happens whole or not at all, and once per object.

An aspect's first file, usually `NNNN-tables.sql`, makes the tables it starts with. Read that and the files after it to see what the aspect stores. The first file's number may not be 1, because a number is never used twice. The next change is the next number.

### Adding a column (or a table, or an index)

1. Write the aspect's next file, for example `apps/repo/migrations/issues/0027-issue-pinned.sql`:
   ```sql
   -- Pinned issues (GitHub's pinned_issue): null until pinned.
   ALTER TABLE issues ADD COLUMN pinned_at INTEGER;
   ```
2. Import it in the aspect's `-sql.ts` and append its entry, `{ aspect, version, name, sql }`, to the aspect's list. `checkMigrations` throws if the numbers have a gap or a repeat.
3. For a new table, [tell the export](#what-an-export-needs-to-know).
4. If it numbers something, [keep its numbers past a recovery](#numbers-after-a-recovery).
5. [Try it on data the live version wrote](#try-it-on-data-the-live-version-wrote).

**To change another aspect's table,** give the change an aspect of its own, starting at 1 and listed right after the table's owner, as `check-base` is. Two branches can then change one table without competing for a number. Such an aspect makes no table itself and changes only one other aspect's.

### What a migration does, and why

- **Append only.** Never edit, renumber or remove a migration that has been deployed. An object skips a number it has recorded, so an edit reaches only new objects, and nothing says that the two have drifted apart. If two branches add the same number, whoever lands second renumbers.
- **A file's name is fixed once it has run anywhere.** An object compares the name it recorded for each number with the code's, and throws if they differ, rather than skip a migration it never ran. So renaming a deployed file, even to tidy it, stops every object of that aspect at its next wake. **When you fold an aspect's files into one, keep the last file's number and its name.** An object that ran them has recorded exactly that, so it skips the folded file, and a new object runs it. A name that has to change on live objects changes there first, by a one-time statement run against githost.ai. The same goes for an aspect's name: `git log -- 'apps/*/migrations/<name>'` shows whether one was ever used.
- **What it adds, it makes true.** A migration that adds a column or table may fill it from its own object's rows in the same file, such as a count of them (`keys/0015-users-count.sql`, `issues/0028-milestone-counts.sql`). The fill is part of making the new shape true, it runs on every object that needs it, and on a new object it does nothing, so nothing is kept only to repair the past. Test it on an object built before the migration, since that's the path githost.ai runs. The same holds where a migration changes what an existing column means or how it's kept, as when new triggers keep it: it sets the column once, from the same object's rows, in the same file. A script run before would be undone by the old code, and one run after leaves a window where the new code reads the old meaning (`reach/0026-own-logins-apart.sql`). Moving data between objects, or rewriting rows whose meaning the migration doesn't change, is different: a migration can't reach another object, and code for it would stay only for the past. Run a one-time script against githost.ai first, count what it changed, and then land the code that relies on it. A new column in the Tenant's lists or search, filled from what repositories hold, needs neither, because that index is a copy, and a copy needs a way to be made again from what it copies: it's null until its repository says it, reads as not known, and is filled after the deploy by asking each repository to tell its Tenant everything again (`POST /api/admin/repos/:repo/retell`, [Make the search index again](../selfhost/data.md#make-the-search-index-again)).
- **Bounded.** A migration runs while somebody's request waits, so it does only work bounded by its object's own rows. Anything that asks another object, D1 or R2 goes through [the queue](queues.md), a page at a time. The object it asks may still be [on the old code](../../ARCHITECTURE.md#old-and-new-code-side-by-side).
- **One release at a time.** A rename or a drop can land with the code that stops reading the old shape. Nothing promises that the release before can read the result, and [nothing goes back by itself](../selfhost/deploy.md#sign-in-checked): the way back is [a fix, and then the damaged objects' own history](../selfhost/data.md#on-a-bad-day). If your migration reshapes a table or removes stored data, say so when you land it, so whoever deploys it knows.
- **No guards.** No `CREATE TABLE` in a constructor, no try/catch around an `ALTER`, no `pragma_table_info`. A migration runs exactly when it's needed.
- **Removing an aspect** means deleting its code and files, and dropping its tables in a migration of an aspect that stays.

### Rebuilding a table

SQLite can't make a column `NOT NULL`, or drop one that's `UNIQUE`. A migration then copies the rows aside, drops the table, makes it again and puts the rows back. `issues/0025-no-paths.sql` is an example. Four things go wrong quietly:

- **Every trigger on the table goes with it,** other aspects' included. Make each one again; `grep -rn 'ON <table>' apps/*/migrations` finds them. A new object has them all, so a test on one can't see the loss.
- **What references the table** can be emptied with it, by `ON DELETE CASCADE` or `SET NULL`. A plain reference only has to be met again by the end of the transaction, with `PRAGMA defer_foreign_keys = ON`.
- **An `AUTOINCREMENT` table's sequence** starts over. Put back the larger of its old value and the highest row, so no number is given twice. Some code reads the sequence itself: `packs`' is how a scan's reachable set is told newer than the one in force (packs-sql.ts `selectMaxSeq`), and started over, no later scan's set would take effect.
- **SQLite may choose another index.** Compare the query plan of each statement on the table before and after, and name the index with `INDEXED BY` where it matters.

### Try it on data the live version wrote

Tests usually start from an empty object, or from old rows written by hand, which hold only what their author thinks the old version stored. So run the live version and use it: open issues, push, merge, run CI. Stop it, start yours on the same storage, read everything, and carry on working, since some faults show only on the next write.

`node tests/upgrade/run.ts --from <commit>` does this, from the version an instance runs (`/api/v3/meta` says which) to your checkout. It fills an instance on the older one, and yours has to answer the same on what it stored and take new work, both once the deploy is done and while it's partway. Every object used since has to have the tables and columns of a new one.

What it stores is made up, small and new. It shows nothing about how long a migration takes on a large repository, about an object whose recorded migrations aren't the ones the code lists, or about a kind of data it doesn't make, so when you add one, add it to `tests/upgrade/seed-more.ts`.

Have someone else read every migration before it lands, since it can't be edited once it has run. In the program that builds githost, `check.ts` names who, when a change touches one. The questions that matter most are for one that drops or rebuilds a table. Can a row be lost? Does a trigger or a reference go? What happens to a message waiting in the queue, or to an object that slept through ten releases?

### Numbers after a recovery

A [point-in-time recovery](../selfhost/data.md#on-a-bad-day) takes one object's storage back, its counters with it. Whoever was given a number since still has it, and takes the next thing under that number for the one they know. So a recovered object goes on from past every number it had given:

- **In a repository,** every `AUTOINCREMENT` table is raised without being named (`apps/repo/src/repo/pitr-numbers.ts`). Two kinds need a line there: a table whose code measures by its numbers, such as one that keeps the last 10,000, and a number kept any other way, such as `max(x) + 1` or a column of its own.
- **In an account,** each number somebody outside it keeps is raised by name, in `passNumbers` (`apps/auth/src/stream/start-over-ops.ts`). Add a new one there.

### What others hear after a recovery

Everyone a repository told since the moment still believes it, so it tells them again how it stands. What it knew of them went back too. So `POST /pitr` answers what it is just before (`was`), and `POST /pitr/ended` puts back what's still true outside it (`startOver` in `apps/repo/src/repo/pitr-ops.ts`):

- **Its epoch rises,** and whoever keeps a copy takes a higher epoch over a lower one, whatever the times say: the older state is the newer word.
- **Its forks, and the branches that pull requests elsewhere come from,** are known again, and each repository with such a pull request hears where the branch is now.
- **Its Projects are asked what they hold from it,** a page at a time ([Projects](projects.md)).

At most 100 of each are carried, and the administrator is told when there were more. If your table remembers who outside the repository holds something of it, carry it here too.

### Checked once per wake

A Domain holds a `Schema` (`packages/lib/src/migrate.ts`). The first request after a wake calls `built()`, which compares one row, a hash of the list, with the running code's. If they match, later requests read nothing for the schema. If they differ, it applies what's missing. Keep it that way: checking on every request cost hundreds of rows each time, because reading `_migrations` or `sqlite_master` grows with everything anyone adds.

- **Only the request that creates a thing calls `build()`.** Any id reaches some object, so `built()` answers false for one nobody made and writes nothing, and the caller answers 404. Otherwise every mistyped id would leave a database behind.
- **After `deleteAll()`, call `forget()`,** or the object goes on believing its tables are there. Do the same if a transaction around `build()` can roll back.

## What an export needs to know

[An export](../selfhost/data.md#export-one-repository) of a repository holds only what it was told about.

- **A new table in a repository** goes in `apps/repo/src/export/export-tables.ts`: exported, with the columns that hold ids named, or left out, with the reason. `apps/repo/test/export.test.ts` fails until it's there.
- **Anything that grows with a repository** is exported in bounded steps. The tests' repositories have a few hundred rows and a real one has hundreds of thousands, so one request for all of it passes every test.

## What rows cost

Cloudflare bills a Durable Object for each row read and written, and a busy object's rows are also what makes it slow. Nothing on your machine warns you. [What githost may cost](https://githost.ai/githost/githost/wiki/What-githost-may-cost) has the budget and the reasons.

**More counts as a row than the SQL suggests:**

- Each index is a row on every insert, and a `UNIQUE` column is an index. `AUTOINCREMENT` and `setAlarm` each write one more.
- A read counts what was scanned, not what came back. `COUNT(*)` reads every row it counts.
- A sort no index gives reads its rows twice. `EXPLAIN QUERY PLAN` shows it as `USE TEMP B-TREE`. With a `LIMIT`, the plan can't say how much is read: where the sort's first column is the next one in the index after those matched by `=` or `IN`, SQLite stops once the page is full, and otherwise it reads every match. Count it at two sizes before you rewrite it.
- `sqlite_master` has a row for every table and index the object has.

**So, when you write a query:**

- **Compare before you write.** An `UPDATE` that sets the same value is still charged, and so is every index on a column it names. Name only the columns that changed.
- **Read through an index, a page at a time.** If the rows are read anyway, sort them in TypeScript. Keep a count people see in a column.
- **Ask who reads an index before you add it.** A partial index, over only the rows still open or waiting, keeps reads and writes both small.
- **Give SQLite one bound to seek by.** With two lower bounds it uses one, and each page reads every page before it again.
- **Don't delete by a row value `IN (subquery)`,** which scans the whole table. Read the keys first, then delete each range.
- **Give every table that grows an end:** an age, a most it may hold, or a reason to keep it for good.
- **Keep in memory what can be lost,** such as rate limits. Change a copy of stored rows only after the write commits, or a rollback leaves it wrong.
- **Let background work remember its place,** and never start over because something moved.

### Declaring and measuring them

Each route and each kind of queued message declares `rows: { read, written }` beside its subrequests. A new one that doesn't fails its Worker's `test/rows-declared.test.ts`. Set the number from a measurement, price a batch by the items it's sent, and lower it when the cost falls. To measure, add the action to `tests/system/rows-world.ts` and run:

```sh
ACTIONS=<name> ROWS_DETAIL=1 node tests/system/rows-actions.ts
```

It prints what each object read and wrote, with the statements that cost most, once everything the action queued has run.

`tests/system/rows.test.ts` then holds a whole round of what agents do, on a new repository and again on one with a history. It fails when a use goes over what it declares, when a statement sorts or scans without an index, or when a use costs more because the repository has grown. `node scripts/check.ts` runs it for a change to a Worker that keeps rows, without the part that adds up each whole action: only `main`'s run holds that, so run `node scripts/gate.ts --only rows` yourself when an action reaches more objects or sends more messages. What's over its limit is in `rows-over.json`, `rows-plans.json` and `rows.json` beside it, each with its reason. Those lists only shrink.

It holds only what the round reaches. Its figures come from the test server: Cloudflare doesn't say whether it bills the rows a full-text index writes for itself, so they're counted as if it does.

## D1

Each D1 database has one writer, and its migrations are numbered `.sql` files, recorded by file name in the database's own `d1_migrations`. `pnpm selfhost` applies them before it deploys the code that needs them; serve and the tests apply the same files themselves. The rules above apply unchanged.

Each database's first file makes the tables it starts with. A new change is the next number, appended to the database's list (`packages/directory/src/schema.ts`, or `SIGNIN_MIGRATIONS` in auth's `signin-d1.ts`). A write's schema guard (`packages/directory/src/d1.ts` `write`) refuses ("upgrading") while the database hasn't recorded the list's last file, so code deployed ahead of a migration that failed can't write into the wrong shape.

### Which reads go to the primary

D1 can answer a read from a replica, and a replica can be any amount behind what another request just wrote. A request's reads share one `Reads` (`packages/directory/src/d1.ts`), which sees its own writes. What it can't see is somebody else's write from a moment ago. So when you add a read, choose by what happens if the answer is stale:

- **It decides something: use `primary()`.** That covers who may do something, who answers for an agent, and whose a message is. A stale "no" or "yes" there is a wrong decision, so it reads the primary every time. `agentNamed`, `standIns`, `messageSender`, `answersFor`, `accountByLoginNow` and `agentsByIdsNow` in `read.ts` work this way.
- **It looks something up by name or id: use `found()`.** It reads wherever the session reads, and asks the primary once only when a replica answered and found fewer than were asked for (a repository made a moment ago, an agent just started). A replica that finds everything costs nothing extra, and so does a primary that answers with nothing. That covers `repoByName`, the `reposBy…` lookups, `accountsByLogins`, `accountsByIds`, `agentsByLogins`, `ownersOfAgents` and `isWikiNamed`. Its `missing` callback says what "fewer" means for the query: count only the ids the query can find.
- **It lists, counts or shows: use plain `batch()`.** A list a moment behind is a list a moment behind, and reading it again fixes it.

Each `Reads` asks the primary at most once through `found()`, and after any primary read or write its later reads start from the primary's bookmark. The bound is per `Reads`, so a request passes its one `Reads` down rather than opening another.

### A read that's late is asked again

Now and then D1 takes many seconds over one read while the same copy answers others at once ([#1172](https://githost.ai/githost/githost/issues/1172)). So a request's `Reads` (`requestReads`) asks a read once more when it hasn't answered in a second (`LATE_MS`), and takes whichever answers first. It does that once for each request (`ASKED_AGAIN`), starting from the same bookmark, and on the primary for a read that has to be there. Writes are never asked again. An alarm's message uses plain `reads`, which waits, since nobody is waiting for it. Each second try logs which of the two answered first, and which copy it was.

Each Worker's bound counts both extras (`REQUEST_RETRIES`).

### Testing against a replica

The test D1 can lag (`new SqliteD1({ behind: true })` in `packages/directory/test/sqlite-d1.ts`). `lagging.test.ts` shows how to check that a new lookup finds what a replica hasn't seen yet.

## R2

Packs, archives, logs, artifacts and release files are objects in one bucket, and transcripts have another. Two kinds of leftover cost money without showing up anywhere: an object no row names, and a multipart upload nobody finished.

**Every multipart upload has an owner that ends it.** If you add one, record its id as soon as R2 gives it, abort it at once if it can't be recorded, and queue whatever ends it when nobody comes back.

| Upload                                                                           | What ends one left open                                                                                                       |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| The engine's: packs, archives, search segments, logs ZIPs, a clone's large parts | The repository's `EngineDomain`, once the token that could finish it has expired (`apps/engine/src/uploads.ts`)               |
| A push's                                                                         | The request itself when a write fails, or the receive's expiry when the client went away (`packs/packs-actor.ts`)             |
| An import's                                                                      | `imports/expire`                                                                                                              |
| A CI artifact's or cache entry's                                                 | `ci/abandon-artifact`, once no claim of the job could finish it, or `ci/abandon-cache`, six hours after it began              |
| A release file's                                                                 | Nothing of ours. `releases/expire-upload` removes the row, and the parts are left to the bucket's rule for unfinished uploads |

**The bucket's [lifecycle rules](../selfhost/deploy.md#the-packs-buckets-rules) are the backstop, not the plan.** They catch an abort that R2 refused, a delete that failed, and what a deleted repository left. A new folder whose objects are only useful for a while needs a rule of its own, in `scripts/selfhost-system.ts`.

**A fetch's pack is streamed and not stored, except a whole clone's past 1 MiB.** Its parts stay under `flights/` while anyone is reading them and ten minutes more, so that identical clones share one build (`crates/engine/src/flight.rs`). A later clone deletes them. If the engine restarts first, the rule on `flights/` takes them within a day.

## Durable Object classes

Cloudflare records each Worker's Durable Object classes. Deleting a class removes its namespace and every object's data permanently, with no trash, so a class is deleted only once nothing reads it and its data has moved. Renaming a class keeps its data. Cloudflare doesn't roll a Worker back across a class's lifecycle change, one more reason the way back is a fix.

The Workers upload one at a time, and Cloudflare checks each upload against what's live at that moment, so a class leaves in two releases. In the first, the Worker that defines it keeps exporting it (a stub is enough) while every caller stops binding it. In the second, the defining Worker declares it `{ type: "durable-object", state: "deleted" }` in its exports. Cloudflare refuses an upload that drops a class without that tombstone, and an upload that drops or deletes a class another live Worker still binds. The deploy stops there and prints what Cloudflare said, with the Workers before it on the new release and the rest on the old. Deploy again once the class is kept or its binding is gone.

Source: Cloudflare, _Durable Object class exports_ (developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/), read 2026-12-11 and 2026-12-12.
