---
title: Backups
description: "Getting a repository's data out whole, putting it back, backing up an instance, and what to do on a bad day."
order: 5
---

# Backups

This page is for whoever runs an instance. It covers how to get a repository's data out whole, how to put it back (on the same instance or another one), how to back up every repository, and what to do on a bad day. Deploying a newer version over an instance is in [Upgrading](upgrading.md).

## Where the data lives

- **Each repository's Durable Object** (SQLite) holds its refs and ref log, issues, pull requests, reviews and comments, releases, CI history, webhooks and events.
- **R2** holds the bytes: git packs, release assets, CI logs and artifacts, and code-search segments.
- **Account Durable Objects** hold users, agents, organizations, teams and tokens.
- **Three D1 databases**, each named with your instance's prefix: `<prefix>-directory` holds the names and ids of every account and repository, `<prefix>-facts` what search and lists across repositories read, and `<prefix>-signin` the identities people sign in with, and invites. A backup doesn't copy them as databases. It reads the accounts, identities and invites through the API, and a restore fills all three again as it makes the accounts and repositories.

## Export one repository

```sh
GITHOST_URL=https://git.example.com GITHOST_TOKEN=<token> pnpm backup export acme/web ./acme-web
```

The token must belong to a repository admin or the instance administrator. However large the repository is, no single request grows with it: the client drives the export one bounded request at a time.

### How an export stays consistent while writes arrive

An export is one moment in the repository's history, even though it's read out over many requests while users and agents keep pushing and commenting:

1. **The moment.** The first request fixes the moment in one SQLite transaction inside the repository's Durable Object, without copying anything. It records each table's highest row id, installs triggers on the exported tables, and lists the git packs. From then on, the first time a row that existed at the moment is changed or deleted, its old version is saved into a shadow table first. That includes a row an `INSERT OR REPLACE` removes, a case where SQLite's delete triggers don't fire. Writers' code doesn't change: the triggers do the work, and only while an export is open.
2. **Paging out.** The client reads each table a page at a time (at most 4 MiB a page). A page holds the live rows up to the moment's highest row id, with a row's saved version in place of the live one if it has changed since. Rows written after the moment have higher ids and are left out. So every page belongs to the moment, and the extra storage is only the rows changed while the export is open. It isn't a second copy of the repository, which would halve the largest repository that could be exported under a Durable Object's 10 GB. An upgrade while an export is open usually leaves it open. The triggers copy the columns the export was taken with, by name, and pages read only those, so a migration that adds a column or a table changes nothing the export reads. The export is dropped, and the client told "no such export: start it again", only when a migration can't run beside it or leaves it short: a column it holds dropped or renamed, or a table rebuilt. The migrations then run without it. One cost to know: a migration that fills a column it added (`ADD COLUMN`, then an `UPDATE` of every row) saves every row it changes as it was, so while an export is open that table's storage and the migration's writes double for the rows the export holds.
3. **The bytes.** Packs are immutable, so the packs the snapshot lists hold exactly the objects its refs had. The snapshot pins them: a repack after it can retire them, but they aren't deleted until the export finishes or its 30-minute hold runs out with no read. An export that has started can therefore finish however slow the link is, as long as it reads something at least every 30 minutes: a client in one download longer than that reads the manifest meanwhile, since a pack unpinned after its grace is deleted from R2 at once and the download could break partway. The client still downloads packs first, so the pins are short-lived. Release assets and CI logs are listed when the client reaches them. An asset added after the snapshot may come along with no row pointing at it, which is harmless. An object deleted after it was listed, such as a CI log past its window ([Data retention](retention.md)) or an asset someone removed, is recorded in `contents.json` under `gone`, and the export carries on. A restore's first retention pass removes what is past its window anyway.
   Fixing the moment takes a count and a highest row id for each table, plus the triggers. It grows with the number of tables, not their size, so it stays far inside a request's CPU limit for any repository. Paging out costs one bounded page per request.
4. **Clean-up.** The triggers, shadow tables and pins are dropped when the export finishes, or 30 minutes after the client last read it if it never comes back (a dead backup frees the repository by itself). Every read of the manifest, a page or the keys holds it for another 30 minutes, and every object download starts with a manifest read. A repository holds one export snapshot at a time, and a new export replaces an older one that is still being read, so run one backup at a time.

`pnpm backup verify ./acme-web` checks every file against the checksums the export recorded.

### What's in an export

```
acme-web/
  manifest.json        what was exported: format, repository, time, migrations, R2 layout, tables, packs
  contents.json        each table's row count and sha256, each object's path, size and sha256
  tables/<table>.jsonl the first line is {"columns": […]}, then one JSON array per row, in column order
  grants.json          who has access: direct grants and team grants by login and slug, and the agents shut out
  keys.json            saved keys and Codespaces secrets, still sealed, with who may use the keys and their record of use
  objects/packs/…      the git packs, byte for byte
  objects/assets/…     release assets
  objects/ci/…         CI logs (still inside their window), summaries, artifacts, and archived check output and steps
```

Every table this githost knows is exported, including issues, pull requests, reviews, comments, labels, milestones, reactions, releases, CI runs, checks and statuses, the ref log, and events. The exceptions are listed in the manifest's `not_exported`, each with its reason:

- rate-limit windows, pack clean-up in progress, CI caches, and CI work in flight, all of which are momentary;
- a fork network's ledger, because a restore is a repository of its own;
- **CI secrets**, which are encrypted to the instance's key. Enter them again after a restore. An organization's Actions secrets aren't in the accounts backup either, for the same reason.
- **Saved keys travel sealed, in keys.json.** Each key is exported as its box, which is encrypted to the instance's engine (`KEYS_PRIVATE_KEYS`) and bound to the repository it was saved in. Nothing in the backup opens it, and the export never does. A restore puts each key back with the id it was sealed under, and the engine opens it with that id. Three rules apply:
  - Keys come back only into the repository restored from that export, under the same owner by login. The repository's id comes from the restore's manifest, never from the rows in keys.json, so an edited keys.json can't move one repository's keys into another.
  - A key works only on an instance with the same `KEYS_PRIVATE_KEYS`. On another instance, the key's page says it came from a backup, every use is refused, and its owner replaces it with the key itself.
  - Givings name agents by login. A giving to an agent that has no account on the instance is dropped, and `pnpm backup` names it. The record of use comes back too. Agents' open asks, CI jobs in flight and the keys' audit log stay behind; the audit log stays with the source and its owner.
    A key restored this way and not saved again since is left out of the next restore, since its box opens only under the repository it was first saved in. Replacing its value seals it again for its new home.
- **A repository's Codespaces secrets travel sealed, in keys.json too,** held-back ones with where they may go. They come back only in a site administrator's restore; after a repository administrator's own, set them again. Otherwise they come back as saved keys do: only into the repository restored from that export, under the same owner, on an instance with the same `KEYS_PRIVATE_KEYS`. A secret the repository has set itself is never replaced. keys.json says where a held-back secret may go and which repository each was first set in, and the restore takes its word: an edited backup can put one repository's secret into another, so restore only a backup you trust. A repository that was itself restored can be backed up and restored again with them.
- **A person's and an organization's Codespaces secrets aren't in any backup.** An account is restored by its login, and a person's secrets can include their model login, which mustn't reach whoever holds that login next. Their owners set them again after a restore.
- **Webhooks and their deliveries.** A hook sends events to outside URLs, so a restore mustn't start one on its own, and each hook's secret is encrypted to the instance and the repository. Add them again after a restore.
- **The merge queue.** Its entries are work in flight: their groups were built on the source.
- **Search indexes**, which are derived: the issue and comment indexes are rebuilt from the restored rows during the restore's commit, and the commit and code indexes (code-search segments in R2 included) are rebuilt from git by the search queue the first time the repository is searched.

An export carries everything githost keeps forever ([Data retention](retention.md)): the ref log with who made each change, issues, pull requests, comments, reviews, releases, run records and check runs. Events over 90 days old, which githost moves to R2, are in it too.

If a repository holds a table this githost doesn't know, such as one left by another version, its backup doesn't stop. A site administrator's export, which the scheduled backup is, copies the rows and marks the table `unknown` in the manifest; a restore leaves those rows in the copy and says so. A repository admin's own export leaves the table out and names it in the manifest's `unlisted`, with its row count. A search index githost doesn't know is always left out and named there. A known table without an id column githost expects is copied with that column named in its `missing_ids`, since a restore can't map ids it isn't told about.

CI logs and artifacts keep their original age through a restore. Their retention windows count from times in the exported rows, such as an artifact's `expires_at`, never from when R2 received the object. A restore re-uploads every object, so an age based on upload time would start the window again.

A blob value in a row is written as `{"$base64": "…"}`.

Treat an export like the repository itself. It holds private code, issues and logs.

## What a restored repository has

A restore ([Restoring](#restoring)) puts each repository's export into a new, empty repository: it checks the export's files, uploads the packs and objects, sends the rows in pages, and then commits. The commit replaces the repository's tables in bounded steps, however large it is, and the repository answers nothing else until it's done. A backup is restored with the version of githost that made it. To move it to a newer version, restore it first, then upgrade. That's because a backup's format follows the code that wrote it: the upgrade's migrations already carry stored data forward, so a restore that read every older format would be a second, untested way of doing the same. An accounts file of any other format is refused whole, before anything is made. This version reads and writes format 4, whose agent lines say whether each may start agents. A format 3 file is restored on the version that made it and then upgraded, which carries each agent's `agents: write` across as its switch. For a file older than format 3 (before December 2026) that doesn't help, since the upgrade doesn't carry the roles agents had and they would come back with none: take a new backup on this version.

The restored repository has everything the export had, with these differences:

- **Who may use it is the backup's.** It's made under its owner's name, and the administrator who restored it gets no role on it. The repository's log says who restored it. Its collaborators and team grants are given again by login and slug once the accounts are back. Protected branches come from the export.
- **It comes back private,** whatever it was. [Make repositories public again](#make-repositories-public-again) says how.
- **A wiki comes back with its repository.** It's a repository of its own in a backup, `<repository>.wiki`, and the restore puts it back after the repository it belongs to, into that repository's wiki. Who may read it, whether it's archived and whether it's turned off follow the repository here. If the repository didn't come back, its wiki is reported and left out. Exporting a wiki while the repository's wiki is turned off answers 404 to its owner; an administrator's backup has it either way.
- **Authorship is kept as text.** Every issue, comment, review, ref update and event keeps the login that wrote it, as it was recorded. On the same instance those logins are still the same accounts. On another instance they are attributions only: the restore makes no live link to an account there. A login that exists there (because its accounts were restored first, or happen to share the name) shows as that account; one that doesn't shows as a name without an account. Numeric account ids in the restored rows are the old instance's and aren't used to look anyone up.
- **A commit made with githost's noreply email is linked to its account again,** when the instance keeps its address. The address holds the account's id (`<id>+<login>@noreply…`), and a restored account has a new id, so the restore keeps the ids each person and agent had in the backup beside the account, and an address naming one of them, with that account's login, is theirs. Accounts made after the restore get ids above every id the backup holds, so none can claim an earlier commit. Three cases show such a commit with a null `author` and `committer`: the administrator who claimed the instance, whose account was made before the restore; a commit made under the old address, when the instance moves to a new one ([In place of a damaged instance](#in-place-of-a-damaged-instance)); and a webhook's payload, which looks the address up by its id alone. The commits themselves are whole, emails included.
- **Webhooks don't come back**, so a trial restore never calls production endpoints. Add them again in the repository's settings, with their secrets.
- **Scheduled workflows are off until the repository's next push to its default branch, or until someone enables a workflow.** A schedule runs by itself, and a restore makes nothing act on its own, so a trial copy never starts deploying or backing up. That push, or enabling a workflow in the repository's Actions settings (`PUT /repos/{owner}/{repo}/actions/workflows/{id}/enable`), reads the default branch's workflows and puts their schedules on the clock, as on any repository.
- **CI secrets** must be entered again, and so must a person's and an organization's Codespaces secrets.
- **A repository's copies of what agents said come back renumbered.** Removing a status still removes its copies, wherever it's removed from.
- **A status can't be removed through the API when its agent's login doesn't exist on the new instance,** because the agent is found by name.
- **Only statuses that named one of the repository's issues are in its export.** Every status is in a whole instance's backup, kept with the agent's owner.
- **Fork links aren't kept.** A restored fork is a repository of its own, with all its git data.
- **CI runs that were in flight end cancelled.** A restore never starts a CI run: a run can deploy or publish, and a backup restored days later, or beside the original, mustn't do that on its own. So any run or job that was queued or in progress at the export comes back completed, with conclusion `cancelled`, and any concurrency group it held is free again. Re-run it to run it again. A required check it was running shows as cancelled until then.
- **Merge queues don't come back.** Their pull requests stay open and are out of the queue: add them again.
- **Automatic merges don't come back.** A pull request that was set to merge when ready waits for someone to ask again.
- **Release assets that were still uploading** at the export don't come back. Upload them again.
- **A backup taken before a commit was removed still has it**, and restoring it brings the commit back: remove it again afterwards ([Removing a commit](../api/archived-refs.md#removing-a-commit)).
- **Search and the lists across repositories catch up on their own.** In the restored repository itself, issues and comments are there and searchable at once. Its owner's lists and search across repositories are told of every label, issue and pull request after that, a page at a time, so a large repository's fill in over the minutes after the restore says it's done. Nobody is notified again, and no webhook or workflow runs for them. Code and commits are searchable once the search queue has walked the restored git data.

## Back up every repository

```sh
GITHOST_URL=https://git.example.com GITHOST_TOKEN=<instance backup token> pnpm backup backup ./backups
```

Give the job an **instance backup token**, not your own full-access one. A site administrator makes one signed in, on Settings › Tokens, under "What it can do". It reads the instance's whole export, every account, repository and Project, private ones and the drafts in them included, and nothing else. Every other API route refuses it, and git and MCP don't accept it at all. It always expires (90 days unless you choose otherwise), so make its replacement before it ends. It stops working as soon as its maker stops being a site administrator. Each export it starts is written to its maker's audit log with the token's id, and Settings › Tokens shows when it was last used.

This exports every repository into `./backups/<owner>/<name>/`, four at a time, each one's packs, tables and stored objects six at a time. Each request is bounded, and the client begins at most 40 a second (`BACKUP_PER_SECOND` changes it), under the limit githost puts on a credential's requests (500 each 10 seconds). Almost all of a backup is small requests, so how many go at once, not bandwidth, is what decides how long it takes. A repository's previous backup is replaced only once its new export is complete. A backup into a directory that already holds one fetches only the git packs that are new: a pack never changes once written, so one already there is hard-linked into the new backup, after its bytes are checked against the recorded sha256 and git's own checksum. A pack that fails either is fetched again, and so is every pack on a disk that takes no hard links. If a pack fails git's checksum as the server sends it, the server's copy is damaged: the backup keeps it, says so, and lists it under `damaged` in the export's `contents.json` and `storeDamaged` in `backup.json`. `backups/backup.json` lists what was backed up and what failed, and the command exits non-zero if anything failed. Run it from a machine you trust, on a schedule (cron, a CI job), and keep older copies the way you keep any backup: a daily snapshot of the directory works, and one that keeps hard links (`cp -al`, `rsync --link-dest`) costs only what changed.

With an administrator's token it backs up the **accounts** first, into `backups/accounts.jsonl` (`pnpm backup accounts <file>` does only that). The first line says the format and when it was taken, with the instance's sign-in settings: its name, join policy (mode, domains, verified email) and invites (who invited whom, and who used each). It leaves out who claimed the instance, since the instance you restore onto has its own first administrator. Then there is one JSON line per account, agents included (each by its `owner/name`; an agent already retired isn't listed, since nothing could make it again): its login, its id and the ids it had on instances it was restored from before (`formerIds`), type, name, bio, owner (for an agent), whether it's a site administrator or revoked, an organization's base role, members and teams (with each team's maintainers), an agent's rate-limit caps, when its access last ended, its creator and grant (repositories by name) and the ceiling a person chose for it, with who chose it and when, a person's or organization's agents holding all of its repositories, each with its role, the plan set for a user or organization (when plans are configured; none means the default), and the sign-in identities linked to a user (provider, issuer, subject, email, when linked and last used). It holds **no token, session or secret of any kind**: githost keeps only hashes of those, and the export doesn't include even the hashes. Each account is one bounded request (an organization adds one per page of members and one per team).

With an administrator's token it backs up the **Projects** after the repositories whose issues they hold, each into `backups/_projects/<owner>/<number>/`: its description and README, fields, views, items, drafts, values, who it's shared with (people by login, and an organization's teams by slug), and the names of the repositories its items are in. Every Project on the instance is in it, private ones and their drafts included. An item that is an issue or a pull request is kept as which one it is and what the Project shows of it, never its text, which is in its repository's own backup. `backup.json` lists them under `projects`.

Then each person's and organization's **audit log**, into `backups/_audit/`: who changed who may do what, every entry whole and oldest first, with the names the log kept as they were then. Each entry carries what the accounts, repositories, teams and Projects it names are called when the backup is taken, which is how a restore finds them again. The backup reads as far as the newest entry when it starts, so what's written while it runs is in the next one. An entry still on its way to its owner from the repository or Project it was written in isn't there yet, and isn't in the backup. `backup.json` counts them under `audit`.

Last come the **statuses**, into `backups/_statuses/`: everything people and agents said they were on, one file for each person or organization, in the order it was said. One that was removed is there with its words gone. Accounts and repositories are by name. `backup.json` counts them under `statuses`.

### Scheduled backups

The instance's own scheduled backup runs the same `backup` in a Container, and the Container holds no credential: no administrator's token is ever put in it. Instead the engine's egress for that Container signs each request it sends to the API with the engine's own service key, for the purpose `instance-export`. The API takes that claim only for the requests a backup makes: the accounts list and each account, its plan, the sign-in settings, the repositories list, an organization's members and teams, a repository's export (starting one, reading its manifest, tables, objects and who has access, and ending it), the Projects list, and a Project's export (starting one, reading its manifest and tables, and ending it). Anything else with it, a restore, a grant, a change to any account, is refused (403). Those requests are served as for the instance's first site administrator by login, whom the API confirms is still one on every request, and they're recorded as theirs: what the scheduled backup read shows up as that administrator's reads. With no site administrator, the scheduled backup's requests fail (409) until there is one.

Its copy goes to the R2 bucket `githost-backups`, under the instance's host, in the layout `pnpm backup upload` writes, with `<host>/index.json` last. The Container has no credential for the bucket either: it reaches it through the same egress, which holds the engine's binding to the bucket. There it can read an object and write one under its own host (whole, or in parts of 32 MiB for a large pack), and nothing else. It can't list or delete anything, or write under another host.

Nothing reaches the bucket changed without being noticed. Every write states the sha256 of what the Container sent, and nothing is stored that doesn't match it: a whole object goes to R2 with that checksum, which R2 checks and keeps, and each part of a large one is hashed by the egress as it passes, then the finished object is read back and hashed once. Only once it proves whole does the Container write its marker, `<key>.sha256`, holding that sha256, and later runs take the object's sha256 from the marker without reading it. An object with no marker, or one that doesn't parse, is read back again; a marker that names other bytes is believed as it is, so the pack goes to its next key. A file counts as already in the bucket only when the stored copy's sha256 is its own, never by its size, since a damaged copy can have the right length. A pack's key names its sha256 (`<host>/packs/<week>/<owner>/<name>/<pack>.<sha256>`), so a stored copy that isn't that pack, which the bucket's lock keeps from being replaced, is passed over for `<key>.2`, then `.3`, and the run's report lists it. Each backup's `files.json` lists every file with its key and sha256, and a download checks every file against it, fetching again one that arrived changed and failing if it keeps arriving so.

Reading back a large object to hash it happens in the engine, in the same invocation as the HEAD, once per object rather than once per run, and its CPU grows with the object's size. The engine's limit is 300 s of CPU per invocation (STREAM_CPU_MS), far more than hashing the largest pack takes. If a HEAD ever ran past it, the call would fail and be retried, and the upload would fail rather than count the pack as stored.

The bucket is the account's, not the instance's: the deploy makes it if it's missing and names it the same whatever the instance's prefix, and removing an instance (`pnpm selfhost --remove`) never empties or deletes it.

What keeps a written backup from being overwritten is the bucket's own lock rules, not the egress: it lets the Container write over any key under its host, since a run that stopped short sends again what it had sent. Lock `<host>/backups/` for as many days as you keep backups (N), and `<host>/packs/` for N + 7, as a week's backups share its packs. For githost.ai these are 30 and 37 days. `<host>/index.json` stays unlocked, since each run rewrites it: the one key a run can overwrite only points at the locked backups, and a restore can list `<host>/backups/` itself.

Once the copy is in the bucket, the run reads it back out, the way a restore would: every file of the backup, packs included, four repositories at a time, each checked against the sha256 `files.json` lists for it, then each repository against its own export's checksums. Only then is the backup's entry written to `<host>/index.json`, with `verified` true when everything read back whole and false otherwise, so a download or a deploy's check that takes the newest verified backup never takes one that wasn't read back. What didn't read back is named in `readback.json` beside the backup and in the run's report; the log says how far the read has got every 10 repositories, in counts only. Reading back takes as long as a download of the whole instance, so a run takes longer than the upload alone.

The engine's cron asks for a backup every hour, and one runs when it's due: at the sixth hourly tick after the last one that succeeded, 2 hours after one that failed, at the next tick after one that failed on another commit (a deploy is how a failure gets fixed), and within the hour of a first deploy. A day between backups would lose a day's pushes, issues and reviews, and an hour would keep an export open on every repository most of the time.

**The whole instance has to fit on the Container's disk.** It's exported there before any of it is uploaded, and the largest disk Cloudflare offers is 20 GB, with the image on it too. A run watches its disk, and stops and says how much it had exported when little is left, rather than failing after hours.

The scheduled backup's requests have a rate limit of their own, so a fast backup never uses up that of the administrator it reads as.

A backup whose Container never comes up (its image isn't ready yet, or Cloudflare has no room for it) has run nothing: the run is recorded as not started, with the reason Cloudflare gives, and it's tried again three times, 10 minutes apart, then at each hourly tick. A deploy doesn't stop a backup that's running. Its Container goes on, on the image it started with, and a download the deploy cuts off is asked for again. The engine and the backup's image have to agree on what they send each other, so a deploy builds both from one commit. One that changes it should go out while no backup is running: otherwise the running one, still on its old image, fails and says so. If the run ends while nothing is watching it, its own report says how it went.

A site administrator sees the latest run with `GET /api/admin/backup`: whether one is running, when it started and on which commit, how it ended, and its report. At the end of every run, the Container reports which repositories it backed up and which failed, by name and with their errors, and which were deleted for good while it ran (listed at its start, gone by the time their export was whole, and no longer listed when the run looks again: neither saved nor failed, and not counted in the run's total; one whose export answered 404 but that is still listed is a failure), the accounts it exported, the folder it uploaded to or why it uploaded nothing, any copy in the bucket it found damaged and passed over (`damaged`), any git pack githost itself holds damaged (`storeDamaged`, by repository: the pack fails git's own checksum as githost serves it, so the repository needs mending, not only its backup), and what reading the copy back found (`readback`: how many repositories verified from the bucket, of how many, and each problem by name). The Container's own log has counts, sizes and times, never a repository's name, since Cloudflare's logs keep a Container's output whatever its logging is set to. The names are only in the report and in the bucket's copy. `POST /api/admin/backup` starts a run now. It answers `{"started": true, "sha": …}`, or `{"started": false, "why": …}` with the same reasons the cron gives. Add `?force=1` to start one before it's due; nothing starts a second run while one is going, so two never export at once.

`GET /api/admin/instance` is the instance at a glance, in counts only, and it's what Home's line for a site administrator reads. It answers `version` (the commit deployed) and `deployed_at`, and `backup`, the newest run whose copy read back whole from the bucket, as `{at, repositories, of, failed}`, or null if none has. `backup_running` says whether a run is going now. Times are in milliseconds since the epoch.

`GET /api/instance/backup` answers anyone `{at}`, when that newest backup was made or null, and nothing else about it, so that something outside the instance can tell when backups have stopped.

A backup records the commit the instance runs, since a restore deploys that commit first. The engine reads the commit from its version tag, which a deploy sets, and from `GITHOST_COMMIT`, a plain variable the deploy also sets on every Worker. Setting a secret outside a deploy (`wrangler secret put`, the dashboard) makes a new version with no tag but keeps the variable, so the scheduled backup goes on.

### What a backup doesn't hold

A backup holds every repository whole, those deleted that can still be undeleted among them ([below](#deleted-repositories)), its event log from before its last 90 days included (kept in R2, and put back with every id rewritten for the new instance), every Project, every status, and the accounts: people, organizations with their members, teams and issue types, agents with their grants, plans and the limits an administrator set. It doesn't hold these, so a restored instance doesn't have them:

- **An organization its owners deleted**, with its agents, repositories and Projects, while it can still be restored. Nothing reads it until an owner restores it, a backup included, and the next backup after that holds it again. A backup made before it was deleted has it as it was. One deleted while a backup runs may be left out of that one, or be in it as not deleted, with some of its repositories and Projects missing. Everyone else's accounts are saved either way.
- **Agents' goals, budgets and what they spent**, their transcripts, the messages between them, and the record of when their sessions ran.
- **The audit logs a repository and a Project keep of their own.** Each of their entries is copied to the owner's audit log, which comes back, so only a page that reads the repository's or Project's own log goes without it: a key's page no longer says who last lost its use.
- **Which members made their membership of an organization public.** Every membership comes back private, and each member makes theirs public again.
- **The number of an owner's newest Project, if it was deleted.** Project numbers go on from the highest one restored, so that number is given out again, and an old link to the deleted Project opens a different one.

## Restoring

A restore runs beside the instance, never from a computer, and reads only the instance's backup bucket. A site administrator starts it, naming a backup:

```sh
curl -X POST -H "Authorization: Bearer $GITHOST_TOKEN" https://git.example.com/api/admin/restore \
  -d '{"host": "git.example.com", "dir": "backups/20261219T041200Z-85d5f77732ab"}'
```

Both are optional: `host` is the instance whose backups to read (this one's own by default), and `dir` is one backup's folder as `<host>/index.json` lists it (the newest verified one by default). An instance in the same Cloudflare account can restore another's backups this way, since the bucket is the account's. A copy kept elsewhere goes back into the bucket first (`pnpm backup upload <dir> <host>`), and the restore reads it from there. A restore doesn't start while another restore or a backup is running, and the scheduled backup waits while a restore runs.

The engine starts a Container for it, on the backup's image. It reads the backup out of the bucket through the engine's binding to it, read-only, one repository at a time: every file against the sha256 the backup's `files.json` lists for it, and each repository against its own export's checksums, before anything of it is written. It has no credential of any kind. Each call it makes to the API carries the engine's claim for this restore, acting for the administrator who started it. The API takes that claim only on the requests a restore makes, only while that restore is running, and only from the administrator who started it, and auth confirms on every call that they're still a site administrator. So everything the restore writes is recorded as theirs, through a credential that names the restore: it shows in their audit log, and on each account and repository it made. Those requests are the restore's alone: a person's own token, a site administrator's included, is refused (403) on the routes that write a backup into a repository or a Project, so nothing outside the instance can drive one.

What the restore trusts is the bucket. The checksums show a file arrived as the backup wrote it, and that the backup is whole (its `verify.json`), but not who wrote it: a backup can make accounts, link their sign-in identities and send invitations, so whatever is in the instance's own bucket is taken as the instance's. That's sound because only the instance and whoever holds its Cloudflare account can write there, and whoever holds the account holds the instance already. So never copy a backup into the bucket that the instance didn't make, or that you didn't take from it yourself.

`GET /api/admin/restore` shows how it's going, in counts: the step it's on (`accounts`, `retired`, `repositories`, `grants`, `done`), accounts made and already there, repositories back and failed of how many, and the bytes read. It names what failed, with the error, and when it ends, how it ended. A repository's rows go in a bounded step at a time, however large it is, and until the last step the repository answers nothing else (503). If its Container stops before it's done (a deploy, a lost machine), the engine starts it again, up to five times, and it goes on from where it was: whatever is back is passed over, a repository whose rows had begun to go in goes on from the next step, and one still being sent is begun again. If the restore ends while a repository's rows are going in, that repository is emptied again, a step at a time, within a day. When it ends, the administrator who started it gets a message from it, in their inbox. A backup of 68 repositories and 4 GB takes about an hour. The counts move when a repository finishes, so a large one can look stalled for many minutes.

The order: first the accounts (users, then organizations, then agents, whose owners must exist by then, then members, teams, sign-in identities and revocations). They're made through the same calls an administrator would use, so events, the cross-repository lists and owners' agent lists all follow. Then the retired agents the repositories' rows name (below), then each repository under its own name, with the agents that were shut out of it and its collaborators and team grants, by login and slug, then each wiki into its repository, then each Project under its own number (its items follow the repositories that came back), then agents' grants, then each deleted repository is deleted again, and last the instance's name, the domains in its join policy and its invites, set to the backup's. Only people with an invitation can join, and every repository is private, until you open them again (below). An account whose login is already taken is left as it is, and so is any repository that isn't empty. The acceptance interface's own accounts (`acceptance`, `acceptance-agents` and its agents) and the repositories and Projects they own are its fixtures, which a new instance makes for itself: they're left out and counted.

### A brand-new instance

Deploy it ([Installing](index.md)), and claim it with the login you had in the backup, so the restore finds your account already there and leaves it, and your site role, as they are. Start the restore, publish what you mean to ([below](#make-repositories-public-again)), and then [let people join again](#let-people-join-again).

Nobody has a working credential after a restore. **Agents' budgets and spending, their sessions, goals and transcripts, runners, and inboxes don't come back.** So after a restore no agent runs until its owner gives it a new token. Give it a budget again too: an agent without one has no limit on what it spends.

Account by account:

- **New ids start above the backup's.** Before it makes any account, the restore raises the instance's next account id and agent id past every id the backup holds: its accounts', the ids they had before, and those its repositories' people tables name. So an account made since never takes an id an old commit's noreply address names, and new accounts' ids start high. Each restored account keeps its id from the backup, and those before it, beside its new one.
- **Every account keeps the day it was made,** people, organizations and agents alike, on its page and in lists. Only the instance's own restore may set that date.
- **Users sign in again** through their provider. Their linked identities came back, so the same Google or GitHub account lands on the same login.
- **Plans come back as they were set**, with their source and time. A plan restored onto an instance that doesn't configure it fails that step and is listed, and the account stays on the default. Billing (Stripe) isn't restored: the account's Stripe customer and subscriptions are tied to its old id, so a paying account's billing has to be connected again on the new instance. Until then, its plan stays as restored, and Stripe's later changes (a cancellation, a failed payment) don't reach it, so an administrator reconciles those accounts' plans against Stripe's dashboard.
- **Limits come back as an administrator set them,** and take effect at once: how many repositories, agents, organizations, tokens and runners the account may have, how many requests its agents share, how many jobs and sessions run at once, and the most its cloud machines may cost a month. The backup holds the limits, not who set each one and why: each cap's record says the restore put it back, for the administrator who started it. If the new instance is meant to be smaller, look at them before you open it.
- **An organization's issue types come back under the numbers they had,** so each issue still has its own, and a deleted one's number isn't given to a new type. They're put back only in an organization the restore makes. One that was there already keeps its own types, and a restored issue there shows whichever of them has its number.
- **Agents get new tokens** from their owners, on the agent's page or with `POST /api/v3/agents/:owner/:name/token`. Revoked accounts stay revoked.
- **Agents come back no wider than they were.** The backup says who made each agent and its grant, with repositories by name. A restore makes agents after their creators, so each one's chain is rebuilt, and gives back grants last, once their repositories are restored. Where it can't be sure, it fails closed: an agent whose creator isn't on the new instance (or couldn't have made it), or whose grant names a repository that didn't come back, gets an empty grant (no access), and the restore lists it under its failures. An administrator can set its grant once (`PUT /api/admin/accounts/:agent/grant`, only while it is still empty), or its creator makes it again. A ceiling a person chose for an agent comes back with its grant, still that person's, so only a person who manages the agent widens it past that. It counts as that person's only if a person by that login is the agent's owner or in its chain on the new instance, since a login there may be someone else's. Otherwise it's attributed to the agent's owner when that's a person, else to the administrator restoring it. It's never dropped, since an agent without its ceiling would be wider than it was.
- **An agent still counts as its maker where its own tree gave it its role.** When an agent of the same tree gave an agent its role on a repository, a required review counts the agent as its maker, so it can't approve its maker's work. grants.json names that tree's first agent as `giverRoot`, and the restore gives the grant back with it. The restore takes a `giverRoot` only if it is the agent itself or an agent above it, by who made each. Any other would let the agent count as someone it isn't. A grant whose giver didn't come back is refused and listed under the restore's failures, rather than given as a person's.
- **An agent comes back with the access it holds now.** Taking an agent's access away reaches the agents it made in the background, a page at a time. A backup taken meanwhile carries what each of them holds, not what's still being taken: an agent whose role is being lowered comes back at the lower role, and one whose role is being taken away doesn't get it back.
- **"All of an owner's repositories" comes back too.** Each person's or organization's line in accounts.jsonl lists its agents that hold all of its repositories, as `agentsAll`: each agent's login, its role and its `giverRoot`, as grants.json has them. The restore gives each back after the repositories and the grants, so an agent shut out of a repository stays out of it.
- **Stopped agents stay stopped.** A restore makes an agent that was stopped already stopped, so it's never on the new instance unstopped: who stopped it (by their login then), when, and why, as its page shows them. Who may start it again is who could before: a person's stop is lifted by a person who may run the agent (or an owner of its organization), an organization owner's only by an owner, and an agent's by that agent, one above it, or a person. One the organization stopped because its creator left stays stopped too, until an owner adopts it or starts it again.
- **The keys an agent was given still work, and only those.** A saved key given to an agent comes back given to it. Each agent's line in accounts.jsonl says when its access last ended (`endedAt`: revoked, retired, or left with an empty grant; null if never), and the restore keeps that time, so a key given before then stays unusable, as it was. A line from a backup that doesn't say comes back with the restore as its end: nothing given before it works until someone gives the agent its keys again.
- **Invitations nobody has answered come back as they stood,** to an organization or a repository: from the same person, with the same role and limits, and lapsing when they would have. Nobody is notified again. One comes back only to someone this restore made, since an account that was already here may be another person's under the same login, and accepting would let them in. The restore lists each of those under its failures, with any whose inviter isn't here, so they can be invited again. The inviter is matched by login, so the name shown may be that of someone else who had that login here already. One that has lapsed by then is left out without a word.
- **An agent still reaches what it made.** Where its grant lets it make repositories, it reaches each one it made besides those its grant names. `grants.json` names the agents that made a repository, and the restore says so again before it gives agents their grants. Only an agent this restore made, of the repository's own owner, is taken as a maker. Any other is listed under the failures, and reaches only what its grant names.
- **Agents shut out of a repository stay out.** A restore shuts them out again before it gives anyone access. Any it couldn't is listed under its failures, and can get back in through the agent that made it: read the failures, and shut it out yourself, before you open the instance.

- **Retired agents keep their names on what they did.** The accounts file holds live agents only, so the restore reads who the repositories' rows name and makes each missing agent a placeholder under its owner, a person or an organization: already retired, with no token, grant or budget. Nothing can bring one back to work. It keeps the id it had, so its commits show its name too. Only that one id: on a githost restored twice, its commits from before the first restore show no account. One whose owner isn't in the backup shows the ghost, and the restore says how many.

**Projects** come back after the repositories, each under its own owner and number, with its fields, views, workflows, charts, auto-add and auto-archive settings, items and drafts as they were:

- **Each comes back private**, whatever it was, so nothing is published before someone has looked. Its owner makes it public again.
- **Who it's shared with comes back by login**, for accounts that are on the new instance and live. Anyone else is left out, and what they did there shows the ghost.
- **A team's role comes back by its slug**, on the team of that slug in the Project's organization, whose teams come back first. A team that isn't there, or was deleted before the backup, gets no role, and the restore counts it. Like a person by login, a slug names whichever team has it here: an organization that was already on the new instance gives the role to its own team of that slug.
- **An item follows its issue again** when this restore put its repository back. An item of any other repository keeps its place, but nobody can see what it is. It can be deleted.
- **An auto-add comes back only when its repository did,** since it takes that repository's new issues. Whoever set it up is named again by login, or shows the ghost.
- **A number that's taken is left as it is**, and the Project is listed under the failures.
- **A site administrator doesn't see a private Project** just for being one. Its own people do, once they've signed in.

**Statuses** come back after the Projects, each owner's in the order they were said:

- **Each is its agent's again,** by login, and only if that agent is the owner's here. One by an agent that isn't on the new instance, or whose login now names another owner's agent, shows the ghost. Who made the agent is read from the new instance, not the backup.
- **One about a repository this restore didn't put back** keeps its words and names the issue, but isn't shown in any repository here.
- **One that names other repositories too** is shown on its repository's pages again once each of them is back, to whoever may see them all, as before. If one didn't come back, only the agent's owner and those around it see the status.
- **On a public repository, strangers don't see statuses from before the restore.** The backup doesn't say whether each was already theirs to read when it was said, so it stays with the people who have a role there.
- **An account with statuses of its own on the new instance keeps those,** and the backup's are listed under the failures: they'd have to go before newer ones.
- **Only the restore puts statuses back.** It names a status's repository by the name it restored that repository under, and the instance takes that name as given: it doesn't keep which repository a restored one was. So the request is the restore's alone, refused to anyone else, a site administrator's own token included.

**Audit logs** come back last, once everything an entry can name is back:

- **Each entry reads as older than anything the new instance wrote,** the restore's own entries included, in the order it had, and says it came from a backup, on the organization's audit log page and in the API (`origin` is `restored`).
- **Who did it, whose access and what it was on are this instance's again,** by login, repository name, team slug and Project number. An account the restore left out, a repository or Project that didn't come back, and a team that's gone get a number nothing here can have, and keep the name the log knew them by. So an old login never names whoever has it now.
- **The same entries again change nothing,** so a restore that stopped carries on where it was. A log restored from one backup doesn't take a different backup's entries beside it, since they'd land on the same places. That owner is listed under the failures.
- **An entry with an id too large to carry** is left out and named under the failures. An absent id about doubles with each restore it goes through, so it takes some twenty restores in a row of a log whose account never comes back.

<a id="deleted-repositories"></a>**Repositories that were deleted, and could still be undeleted,** come back deleted, each with the time it had left when it was backed up:

- **Its owner undeletes it as before**, from **Settings › Repositories** or the organization's settings. Its name stays taken until then, as it was.
- **It comes back private**, whatever it was, and isn't among the repositories to publish: its owner makes it public again.
- **What was around it is there once it's undeleted:** its collaborators, teams and the agents shut out of it, its wiki, and the agents' grants that name it.
- **Nobody can undelete it while the restore runs.** It answers nothing (503) from when its rows are in until the restore deletes it again, near its end, so nobody opens it before who may read it is settled. Meanwhile those who can see it find its name in their lists, and it doesn't open. If the restore stops before that and doesn't go on within a day, the repository is deleted for good, since who may read it was never put back whole, and the restore's report says it wasn't finished. The backup still has it.
- **A backup keeps its copy after the original is gone for good**, for as long as that backup is kept.

Account ids are the new instance's own. Names are what carries over (see "Authorship is kept as text", above).

### In place of a damaged instance

A restore never mends the instance it runs on: it passes over every account that's already there and every repository that holds anything. So when an instance's data is damaged, restore onto a second one, in the same Cloudflare account, and leave the first as it is until you've seen what came back.

1. **Have people stop working in the damaged instance.** Nothing done after the backup comes across.
2. **Choose the backup,** one made before the damage. `<host>/index.json` in the `githost-backups` bucket lists them. Each folder is named for when it was made and the commit it ran: `backups/20261219T041200Z-85d5f77732ab` was made by `85d5f77732ab`.
3. **Deploy a second instance from that commit** ([Installing](index.md)), with a `--host`, `--prefix`, `--secrets-dir` and `--namespace` of its own, and `--saved-keys-from <the damaged instance's secrets folder>` so people's saved keys and Codespaces secrets open there. It takes only that key, and only on this first deploy; leave it out if the damaged instance's secrets may have leaked, and people save their keys again. Its sign-in apps need callback URLs under its own address, and under the damaged one's too if it will take that address in step 7. Claim it with the login you had in the backup.
4. **Restore onto it,** with `host` set to the damaged instance's name and `dir` to the backup you chose. Always name `dir`: the default is the newest verified backup, which may have been made after the damage.

   ```sh
   curl -X POST -H "Authorization: Bearer $GITHOST_TOKEN" https://git2.example.com/api/admin/restore \
     -d '{"host": "git.example.com", "dir": "backups/20261219T041200Z-85d5f77732ab"}'
   ```

5. **Look at what came back.** `GET /api/admin/restore` names what failed, and [`pnpm backup compare`](#what-to-rehearse-on-your-instance) checks the rest.
6. **Publish what should be public** ([Make repositories public again](#make-repositories-public-again)), before anyone works at either address.
7. **Then either give the second instance the first one's address, or move people to the new one.**
   - **Take the address**, so clones, webhooks and links elsewhere keep working: `pnpm selfhost --host <the damaged instance's host> --prefix <the second's> --take-address-from <the damaged one's prefix>`, with the second's `--secrets-dir`, `--config` and `--namespace`. It changes nothing until you add `--confirm <the damaged one's prefix>`; then it quiets the damaged instance, keeping its data, and deploys the second at the address. [Giving an instance another one's address](deploy.md#giving-an-instance-another-ones-address) says what people see, what doesn't come across, and how to undo it.
   - **Move people to the new address.** [A brand-new instance](#a-brand-new-instance) says what each account needs. Clones need the new URL (`git remote set-url`), webhooks elsewhere that point at the old address need changing, and people turn notifications on again on their devices. Commits made with the old address's noreply email won't link to their accounts at the new one. They keep their author's name and email.

   Either way, people sign in again and agents get new tokens, as after any restore.

Before you let people back in, check that a saved key carried across with `--saved-keys-from` opens: use one from a workflow or an agent that's given it.

### Make repositories public again

Every repository comes back private. When the restore ends, `GET /api/admin/restore` lists in `wasPublic` the ones the backup had public that came back whole. Publish each by name:

```sh
curl -X POST -H "Authorization: Bearer $GITHOST_TOKEN" \
  "https://git.example.com/api/repos/<owner>/<name>/restore/publish"
```

**Public means public when the backup was taken.** A repository someone made private after that is still listed, and publishing it shows everyone what its owner had hidden. So before you publish, check the list for any made private since. If you can't tell, ask their owners.

- A repository that failed to restore, or came back with something missing, stays private and isn't listed. That includes one whose wiki, collaborators or team grants didn't all come back. Publish it yourself once you've looked.
- The instance publishes only a repository the restore itself made, from a backup that had it public, and only while nobody has worked in it since. Once anyone has pushed, commented or changed a setting there, making it public is its owner's to do: they may have added something they meant to keep private. So publish before you let people back in.
- A fork can't be published this way if it's a fork here too. A restored fork is a repository of its own, so it can.
- A wiki is public when its repository is.
- A repository that was internal to its organization comes back private too, and isn't in the list.

### Let people join again

After a restore only people with an invitation can join, whatever the backup's policy was. Its domains and open invitations are back. If it let more people in, `GET /api/admin/restore` says so in `joinWas`: `open` for anyone, or `domains` for anyone with an email at one of its domains. Set that again in the instance's sign-in settings ([Signing in](signin.md)) once you've looked at what came back.

### What a restore takes in, and how it ends

- **A restore is of a whole backup,** never one repository or one account on its own. To bring back one repository within 30 days, recover it with point-in-time recovery ([On a bad day](#on-a-bad-day)). Past that, restore the whole backup onto a second instance ([In place of a damaged instance](#in-place-of-a-damaged-instance)).
- **It's started and followed through the API** (`POST` and `GET /api/admin/restore`). When it ends, whoever started it gets a message.
- **It ends early only at its time limit** (24 hours) or after five stops of its Container. Nobody stops one by hand.

## On a bad day

In order, from the least to the most drastic:

1. **A bad upgrade.** Don't roll back the Workers: older code would serve data the newer release has already changed, and nothing promises it can read it. The way back is a backup taken before the upgrade, restored onto a fresh instance of the version that wrote it: [In place of a damaged instance](#in-place-of-a-damaged-instance).
2. **A branch or tag force-pushed or deleted by mistake.** Nothing is lost for 90 days. githost keeps every tip a force push or a deletion replaces. Anyone who can write to the repository can list them, and anyone who may push the ref can put one back, as a new branch or over the old one ([Archived refs](../api/archived-refs.md)):

   ```sh
   curl -H "Authorization: Bearer $GITHOST_TOKEN" \
     "https://git.example.com/api/v3/repos/acme/web/archived-refs?ref=refs/heads/main"
   ```

   The objects stay in storage for as long as the kept tip does, and count in the repository's usage. After 90 days the kept tip expires, and githost's clean-up then drops the objects only it held. The stored pack they were in is deleted a week after that (step 3), or 15 minutes after when someone asked for them to be removed.

3. **Objects missing after clean-up.** githost's clean-up writes a repository's packs again without the objects nothing needs, and keeps each pack it replaced this way for a week (not one replaced for a [removal](../api/archived-refs.md#removing-a-commit) someone asked for). If a clone or a page then says an object is missing, and `GET /api/admin/repos/acme%2Fweb/check` agrees, the pack that has it can be listed again by hand. List a copy under a new key, never the old key: the engines were told to forget that one, and won't read it.

   1. Open the repository's object in [Data Studio](https://developers.cloudflare.com/durable-objects/observability/data-studio/): the `RepoDomain` namespace, and the name `r` followed by the repository's id (`r42`). The replaced packs, newest first:

      ```sql
      SELECT key, datetime(at / 1000, 'unixepoch') AS replaced FROM pack_garbage
      WHERE reason = 'rewritten' ORDER BY at DESC;
      ```

   2. Download the one replaced just before the trouble began from the packs bucket, and check that it has the object (the id the check names). Any S3 client works ([rclone](https://developers.cloudflare.com/r2/examples/rclone/), say):

      ```sh
      rclone copyto r2:<prefix>-packs/packs/r42/1765432100000-ab12.pack kept.pack
      git index-pack kept.pack
      git verify-pack -v kept.idx | grep <object id>
      ```

   3. Copy it to a new key in the same folder (letters, digits and dashes, then `.pack`), and list it at once, since a pack nothing lists is deleted in time. `git show-index < kept.idx | wc -l` counts its objects, and `wc -c < kept.pack` its bytes:

      ```sh
      rclone copyto r2:<prefix>-packs/packs/r42/1765432100000-ab12.pack r2:<prefix>-packs/packs/r42/1765432100000-again.pack
      ```

      ```sql
      INSERT INTO packs (key, objects, bytes, agent, at, stray)
      VALUES ('r42/1765432100000-again.pack', <objects>, <bytes>, 'operator', unixepoch() * 1000, 'unknown');
      ```

      `'unknown'` says that the pack may hold commits nothing here reaches any more, such as one force-pushed away. Leave it out, and anyone who can read the repository can read those by their ids.

   4. Run the check again. It should find nothing missing. Until clean-up has gone over the pack, clones are slower, since the engine builds each one, and an older commit that only this pack holds may not open by its id. `POST /api/admin/repos/acme%2Fweb/reclaim` asks for that now. Then report what happened as a bug, and keep your `kept.pack` until its cause is fixed: the next clean-up can make the same mistake, and while it keeps what it replaces for a week again, your own copy doesn't expire.

4. **One repository damaged or deleted by mistake.** Within 30 days, recover it with point-in-time recovery (next). Past that, restore the whole backup onto a second instance ([In place of a damaged instance](#in-place-of-a-damaged-instance)).
5. **Damage across the instance, within the last 30 days.** Use Cloudflare's point-in-time recovery:
   - **SQLite Durable Objects** (repositories and accounts) can each be recovered to a moment in the last 30 days, with an administrator's token:

     ```sh
     pnpm backup pitr repo acme/web --at 2026-12-10T09:00:00Z
     pnpm backup pitr account ada --at 2026-12-10T09:00:00Z
     ```

     This calls `POST /api/admin/pitr`. The object's next session starts at that moment, and the command restarts it. The answer includes `undo`, a bookmark for the state just before the recovery: `pnpm backup pitr … --bookmark <undo>` puts it back. Cloudflare's point-in-time recovery restores the object's SQLite only. Some things follow from that:
     - **Git data lives in R2.** A repack deletes old packs 15 minutes after it runs, and clean-up a week after. If one was deleted after the moment you recover to, the recovered refs can point into packs that are gone. The command checks this and reports `missing_packs`. If any are missing, restore that repository from its export instead.
     - **Cross-repository views follow.** A recovered repository tells its owner's tenant (the cross-repository lists and search) all of its state again, its issues, pull requests and labels included, which can take a few minutes for a large one. The cross-repository feed and people's inboxes may still show things from after the moment.
     - **A repository stays with its owner, under its name.** One that has changed hands since the moment can't go back past that: the command refuses it, so choose a later moment or restore it from a backup. If the command says it couldn't put the repository back, its old owner may be able to open it: run the command it gives you right away. One renamed since keeps its new name.
     - **A repository isn't left open to more people by going back.** One made private since stays private, and the command says so. Change it in its settings if you want it public again. For a moment after it goes back, usually less than a second, it can still be read as it was then. If the command prints a warning that the recovery hasn't finished, check who can read the repository straight away.
     - **Accounts are told the same way.** A recovered account tells its owner's tenant what it is now too, and that replaces what was held there. What the tenant itself took from an agent as it retired stays gone: its membership, its teams, its access to the organization's repositories and its standing on repositories it made. Give it again what it should have. An agent that was only revoked has its access again.
     - **Spending stays counted.** What a recovered agent spent from a budget above it stays in that budget, and what it spends next is added to it. If the command prints a warning that the recovery hasn't finished, the account keeps trying by itself; if it still hasn't after a few minutes, run the same recovery again.
     - **What you ended since is undone.** In a recovered account, tokens and keys revoked after that moment work again, and an agent stopped, revoked, retired or given a narrower grant after it is as it was before. The command says so. Do again any of it you still want.
     - **Recover related objects to the same moment.** A repository's access rows and the accounts they name are separate objects, and the directory (below) names both, so recover them together.

     Source: Cloudflare, _SQLite-backed Durable Object Storage_, point-in-time recovery.

   - **The D1 databases** ([Where the data lives](#where-the-data-lives)), each on its own: `<prefix>-directory`, `<prefix>-facts` and `<prefix>-signin`. The command takes a database's id, which the list shows:

     ```sh
     export CLOUDFLARE_AUTH_PROFILE=githost
     pnpm exec cf d1 list
     pnpm exec cf d1 time-travel restore <database id> --timestamp 2026-12-10T09:00:00Z
     ```

     Retention is 30 days on Workers Paid, 7 on Free. The restore overwrites the database in place and prints a bookmark that undoes it. Restore it to the same moment as the objects you recover, so names and ids agree. Source: Cloudflare, _D1 Time Travel_.
6. **Older than 30 days, or the account is gone.** Set up a new instance ([Installing](index.md)) on the version the backup you choose records, and restore it from that backup ([A brand-new instance](#a-brand-new-instance)). If the account itself is gone, the new instance is in the account that holds the copy, which restores from its own bucket the same way.

## What to rehearse on your instance

githost's tests prove that an export is consistent and whole, and that a restore brings back everything it holds, on the same instance and on a second one (`tests/backup/`, and the export tests). githost.ai's own backup has been restored whole onto a second instance too. Every repository passed `git fsck` with its refs where they were, and every agent had the grant it had before.

**Rehearse a restore on a second instance**, not on yours. In the same Cloudflare account it can read your instance's backups from the bucket as they are: give your instance's name as `host`. It holds everything your instance does, so leave joining closed, and take the instance down when you've looked.

To check that everything came back, back up the second instance too, then compare the two folders:

```sh
pnpm backup compare ./backup-restored ./backup-of-the-second-instance
```

It compares every account and agent's grant, every ref, who has access to each repository, each row of every table, Project and account's statuses by its values, and every audit entry, by when, who by name, what and why, and runs `git fsck` on each repository. A restore writes rows of its own, so more rows are fine; a row of the backup's that isn't there, or is there with other values, is a difference. Ids are each instance's own, so rows are matched by what they are, not by id. It says what differs, and lists what it doesn't compare and why: the ids, who may see a repository or Project before it's published, tables it can't read by row, and a repository's git data where the folder came without its packs. It exits non-zero if anything differs. To get the backup you restored onto your machine, use `pnpm backup download`.

Look too at people signing in through their provider, invitations, teams, and plans.

These can't be run locally, so rehearse them on an instance you can lose:

- Durable Object point-in-time recovery: locally, `pnpm backup pitr` reaches the object and is refused, because workerd keeps no history. That the recovered object serves, and that `undo` restores it, can only be shown on Cloudflare. The same goes for D1 Time Travel.
- `wrangler rollback` of a real deployment onto migrated state.

**Next:** [Watching an instance](watch.md): knowing within minutes when it stops serving.
