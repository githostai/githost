---
title: Your data
description: "What keeps an instance's data safe, exporting a repository to keep a copy elsewhere, and how to recover on a bad day. githost makes no backup of its own."
order: 5
---

# Your data

This page is for whoever runs an instance: where its data is, what keeps it safe, how to take a copy of a repository, and what to do on a bad day.

**Cloudflare keeps your data, and githost makes no backup of its own.** If the whole Cloudflare account is lost, everything on the instance goes with it. So keep a clone or an [export](#export-one-repository), somewhere outside the account, of anything you couldn't do without.

## Where the data lives

- **Each repository's Durable Object** (SQLite) holds its refs and ref log, issues, pull requests, reviews and comments, releases, CI history, webhooks and events.
- **R2** holds the bytes: git packs, release assets, CI logs and artifacts, agents' transcripts and code-search segments.
- **Account Durable Objects** hold users, agents, organizations, teams and tokens.
- **Three D1 databases**, each named with your instance's prefix: `<prefix>-directory` holds the names and ids of every account and repository, `<prefix>-facts` what search and lists across repositories read, and `<prefix>-signin` the identities people sign in with, and invites.

What Cloudflare does for each:

| Where           | Kept safe from a failed disk or data center                                                                                                         | How far back it can go                                                     |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Durable Objects | By Cloudflare                                                                                                                                       | Any moment in the last 30 days, one object at a time                       |
| D1              | By Cloudflare                                                                                                                                       | Any minute in the last 30 days, one database at a time (7 on Workers Free) |
| R2              | [Several copies across data centers](https://developers.cloudflare.com/r2/reference/durability/), designed to lose one object in 100 billion a year | Not at all: what's deleted from R2 is gone                                 |

That last row is why githost waits before it deletes anything git needs: it keeps what a push replaced for 90 days, and a pack its clean-up replaced for a week ([Data retention](retention.md)).

## Export one repository

```sh
GITHOST_URL=https://git.example.com GITHOST_TOKEN=<token> pnpm data export acme/web ./acme-web
```

The token must belong to a repository admin or the instance administrator. However large the repository is, no single request grows with it: the client drives the export one bounded request at a time. A repository's wiki is a repository of its own, `acme/web.wiki`, with an export of its own.

An export is a copy to keep and read: the git packs are git's own, and everything else is JSON. githost has no command that puts one back into a repository. To bring the code back, push it from a clone.

`pnpm data verify ./acme-web` checks every file against the checksums the export recorded.

### What's in an export

```
acme-web/
  manifest.json        what was exported: format, repository, time, migrations, R2 layout, tables, packs
  contents.json        each table's row count and sha256, each object's path, size and sha256
  tables/<table>.jsonl the first line is {"columns": […]}, then one JSON array per row, in column order
  grants.json          who has access: direct grants and team grants by login and slug, and the agents shut out
  objects/packs/…      the git packs, byte for byte
  objects/assets/…     release assets
  objects/lfs/…        files kept in Git LFS; the table lfs_objects says which SHA-256 each is
  objects/ci/…         CI logs (still inside their window), summaries, artifacts, and archived check output and steps
```

It has everything githost keeps forever ([Data retention](retention.md)): the ref log with who made each change, issues, pull requests, comments, reviews, releases, run records and check runs. Events over 90 days old, which githost moves to R2, are in it too. It leaves these out, and the manifest's `not_exported` names each of the repository's own tables that isn't there, with its reason:

- **CI secrets, and webhooks with their secrets.** They're encrypted to the instance.
- **Saved keys and Codespaces secrets.** They're encrypted to the instance too, so nobody could open a copy. Save them again wherever the code goes.
- **What only lasts a moment:** rate-limit windows, pack clean-up in progress, CI caches, CI work in flight and the merge queue's entries.
- **A fork network's ledger,** which belongs to the network and not to one repository.
- **Search indexes,** which are made from the rest.
- **Files in Git LFS that a fork shares** with the repository it was forked from. They're in that repository's export.

If a repository holds a table this githost doesn't know, such as one left by another version, a repository admin's export leaves it out and names it in the manifest's `unlisted`, with its row count. A site administrator's copies the rows and marks the table `unknown`.

A blob value in a row is written as `{"$base64": "…"}`.

Treat an export like the repository itself. It holds private code, issues and logs.

### How an export stays consistent while writes arrive

An export is one moment in the repository's history, even though it's read out over many requests while users and agents keep pushing and commenting:

1. **The moment.** The first request fixes the moment in one SQLite transaction inside the repository's Durable Object. It records each table's highest row id, installs triggers on the exported tables, and lists the git packs, which it doesn't copy. From then on, the first time a row that existed at the moment is changed or deleted, its old version is saved into a shadow table first. That includes a row an `INSERT OR REPLACE` removes, a case where SQLite's delete triggers don't fire. Tables without row ids, mostly links such as an issue's labels, have no highest row id to mark the moment by, so their shadow tables are keyed by the table's primary key, and a second one logs each key that arrives after the moment. Writers' code doesn't change: the triggers do the work, and only while an export is open. The start reads no table's rows, so it costs the same however large the repository is. How many rows each table held at the moment, and which accounts they name, are counted afterwards, a step at a time, over the same rows the pages will serve. A small repository is counted within the start, which answers with the manifest (`201`). A larger one answers `202` with `{"id", "preparing": true}`, and its manifest reads `202` the same way until the counts are done. Its pages and objects answer `409` until then, so a client reads the manifest every few seconds until it's there, as `pnpm data export` does.
2. **Paging out.** The client reads each table a page at a time (at most 4 MiB a page). A page holds the live rows up to the moment's highest row id, with a row's saved version in place of the live one if it has changed since. Rows written after the moment have higher ids and are left out. A table without row ids is paged by its key: its live rows whose key wasn't saved or logged, and its saved rows. A page's `next` is the `after` of the next page, a row number or a key written as JSON, and is passed back as it came. So every page belongs to the moment, and the extra storage is only a list of the accounts the rows name, the keys that arrived since, and the rows changed while the export is open. It isn't a second copy of the repository, which would halve the largest repository that could be exported under a Durable Object's 10 GB. An upgrade while an export is open usually leaves it open. The triggers copy the columns the export was taken with, by name, and pages read only those, so a migration that adds a column or a table changes nothing the export reads. The export is dropped, and the client told "no such export: start it again", only when a migration can't run beside it or leaves it short: a column it holds dropped or renamed, or a table rebuilt. The migrations then run without it. What an open export costs: each first change to a row that existed at the moment writes one more row, its saved version, and each new key in a table without row ids writes one more, its key in the log, with a few index lookups for every write to an exported table, for as long as the export is held. Ending it reads the schema once for each trigger and shadow table it drops, some hundreds of thousands of rows whatever the repository holds. Another cost to know: a migration that fills a column it added (`ADD COLUMN`, then an `UPDATE` of every row) saves every row it changes as it was, so while an export is open that table's storage and the migration's writes double for the rows the export holds.
3. **The bytes.** Packs are immutable, so the packs the snapshot lists hold exactly the objects its refs had. The snapshot pins them: a repack after it can retire them, but they aren't deleted until the export finishes or its 30-minute hold runs out with no read. An export that has started can therefore finish however slow the link is, as long as it reads something at least every 30 minutes: a client in one download longer than that reads the manifest meanwhile, since a pack unpinned after its grace is deleted from R2 at once and the download could break partway. The client still downloads packs first, so the pins are short-lived. Release assets and CI logs are listed when the client reaches them. An asset added after the snapshot may come along with no row pointing at it, which is harmless. An object deleted after it was listed, such as a CI log past its window ([Data retention](retention.md)) or an asset someone removed, is recorded in `contents.json` under `gone`, and the export carries on.
   Fixing the moment counts each table's rows, reads them for the accounts they name, and copies the tables without row ids. So it grows with how many rows a repository has, all in one request, though not with the size of its packs. Paging out costs one bounded page per request.
4. **Clean-up.** The triggers, shadow tables and pins are dropped when the export finishes, or 30 minutes after the client last read it if it never comes back (a client that died frees the repository by itself). Every read of the manifest or a page holds it for another 30 minutes, and every object download starts with a manifest read. A repository holds one export snapshot at a time, and a new export replaces an older one that is still being read, so run one export of a repository at a time.

## Make the search index again

Each repository keeps its own issues, pull requests, labels and milestones. Its owner's lists and search read a copy, made from what the repository tells them. Make the copy again when it's missing something or has it wrong: search doesn't find an issue the repository's own list shows, a list of repositories says one has issues on when they're off, or an upgrade taught search a new field, which is empty until then. It adds what's missing and corrects what's there, and removes nothing.

This asks every repository to tell its owner's search everything again, one at a time, with an administrator's token:

```sh
auth="Authorization: Bearer $GITHOST_TOKEN"
next="/api/admin/repos?limit=100"
: > repos
while [ -n "$next" ]; do
  curl -fsS -D headers -H "$auth" "$GITHOST_URL$next" -o page || { echo "the list stopped at $next"; break; }
  jq -r '.[] | select(.deletedAt == null) | .full_name | @uri' page >> repos
  next=$(tr -d '\r' < headers | sed -n 's/^[Ll]ink: <\([^>]*\)>; rel="next".*/\1/p')
done
while read -r repo; do
  curl -fsS -X POST -H "$auth" "$GITHOST_URL/api/admin/repos/$repo/retell" > /dev/null \
    || { echo "not asked: $repo"; continue; }
  until curl -fsS -H "$auth" "$GITHOST_URL/api/admin/repos/$repo/retell" | grep -q '"telling":false'; do sleep 2; done
  echo "done: $repo"
done < repos
```

It's finished when every line of `repos` has a `done:`. Ask again for any that says `not asked:`. For one repository, make the two calls in the second loop with its name, such as `acme%2Fweb`. Each repository does the work from its queue, a page at a time. Nobody is notified and no issue's dates change, so asking twice does no harm.

### And agents' earlier jobs

Search also finds [what agents were asked before](../using/agents.md#find-an-agent-by-what-you-asked-for), from a copy of what each agent's own account keeps. After the upgrade that brought this, the copy has each agent's last job and those set since. Fill in the rest once, after the whole deploy is up:

```sh
auth="Authorization: Bearer $GITHOST_TOKEN"
next="/api/admin/agents?limit=500"
: > agents
while [ -n "$next" ]; do
  curl -fsS -D headers -H "$auth" "$GITHOST_URL$next" -o page || { echo "the list stopped at $next"; break; }
  jq -r '.[].id' page >> agents
  next=$(tr -d '\r' < headers | sed -n 's/^[Ll]ink: <\([^>]*\)>; rel="next".*/\1/p')
done
while read -r agent; do
  curl -fsS -X POST -H "$auth" "$GITHOST_URL/api/admin/accounts/$agent/retell" > /dev/null \
    || { echo "not asked: $agent"; continue; }
  left=30
  until curl -fsS -H "$auth" "$GITHOST_URL/api/admin/accounts/$agent/retell" | grep -q '"telling":false'; do
    left=$((left - 1)); [ "$left" -gt 0 ] || break; sleep 2
  done
  [ "$left" -gt 0 ] && echo "done: $agent" || echo "still telling: $agent"
done < agents
```

Each agent goes by its id, since the list has retired ones too, whose names may have been taken again. Theirs are often the jobs people look for. As above, nobody is notified, and asking twice does no harm. An agent that's `still telling` after a minute goes on trying by itself: ask how it stands later, and read its account's log if it never ends. Until all of it is done, search finds only the jobs set or changed since the upgrade and each agent's last one, and can say that nobody was asked when somebody was.

## Make the lists of Projects again

A Project tells githost's directory what its lists show, and who a list may show it to, as those change. An upgrade can add something no Project has told yet. A member is then missing Projects in lists, though each still opens at its address, until the Project next changes or is asked to tell again. After such an upgrade, with the ids of the Projects that haven't told yet, one to a line in `projects` (`SELECT id FROM projects WHERE members_read IS NULL` on the directory's database):

```sh
while read -r id; do
  curl -fsS -X POST -H "$auth" "$GITHOST_URL/api/admin/projects/$id/retell" > /dev/null || echo "not asked: $id"
  sleep 1
done < projects
```

It's finished when that query finds none. If you went back to an older release and forward again, run `UPDATE projects SET members_read = NULL` and `DELETE FROM project_people` there before the newer one goes up, and then ask them all: the older release didn't tell of what changed meanwhile, and a list shows too little until each has told, never too much.

## On a bad day

In order, from the least to the most drastic:

1. **A bad upgrade.** Don't roll back the Workers: older code would serve data the newer release has already changed, and nothing promises it can read it. Deploy a version with the fault fixed. If stored data was damaged, take what was damaged back to just before the upgrade (step 5), and only after the fixed version is up: a repository or account that goes back is upgraded again the next time it's used, by whichever version is running.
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

      `'unknown'` says that the pack may hold commits nothing here reaches anymore, such as one force-pushed away. Leave it out, and anyone who can read the repository can read those by their ids.

   4. Run the check again. It should find nothing missing. Until clean-up has gone over the pack, clones are slower, since the engine builds each one, and an older commit that only this pack holds may not open by its id. `POST /api/admin/repos/acme%2Fweb/reclaim` asks for that now. Then report what happened as a bug, and keep your `kept.pack` until its cause is fixed: the next clean-up can make the same mistake, and while it keeps what it replaces for a week again, your own copy doesn't expire.

4. **One repository deleted or damaged by mistake.** A deleted one can be restored for 90 days, from **Settings › Repositories** or the organization's settings, by its owner. A damaged one can go back to how it was at a moment in the last 30 days (next).
5. **Stored data damaged, within the last 30 days.** Cloudflare's point-in-time recovery takes it back, one repository, account or database at a time. Everything done there since that moment goes too:
   - **SQLite Durable Objects** (repositories and accounts) can each be recovered to a moment in the last 30 days, with an administrator's token:

     ```sh
     pnpm data back repo acme/web --at 2026-12-10T09:00:00Z
     pnpm data back account ada --at 2026-12-10T09:00:00Z
     ```

     This calls `POST /api/admin/pitr`. The object's next session starts at that moment, and the command restarts it. The Worker's logs show that restart as an exception whose reason begins `expected: point-in-time recovery restarts the object`. That one is the recovery working, not a fault. The answer includes `undo`, a bookmark for the state just before the recovery: `pnpm data back … --bookmark <undo>` puts it back. Cloudflare's point-in-time recovery restores the object's SQLite only. Some things follow from that:
     - **The moment is approximate.** Cloudflare lands near the moment you give, not on it: on a trial instance, one taken back to 09:00:33 had lost an issue made at 09:00:05. Pick a moment comfortably before the damage and comfortably after anything you mean to keep, and if it lands too early, undo it and choose a later one. An undo is a recovery too: it puts the object back as it was just before the recovery, and drops whatever was written to it while it was taken back.
     - **Git data lives in R2.** A repack deletes old packs 15 minutes after it runs, and clean-up a week after. If one was deleted after the moment you recover to, the recovered refs can point into packs that are gone. The command checks this and reports `missing_packs`. If any are missing, put the repository back with `undo`. A branch can still go back to a tip it had in the last 90 days (step 2), and anyone whose clone has the commits can push them again.
     - **Cross-repository views follow.** A recovered repository tells its owner's tenant (the cross-repository lists and search) all of its state again, its issues, pull requests and labels included, which can take a few minutes for a large one. The cross-repository feed and people's inboxes may still show things from after the moment.
     - **Projects, forks and pull requests elsewhere follow too.** A Project shows its issues as they were at that moment, and an issue opened since leaves it. If you undo the recovery, the issue is back in its place. A pull request from one of its branches to another repository goes back to where the branch is now. The command says so when there were too many to tell them all.
     - **A repository stays with its owner, under its name.** One that has changed hands since the moment can't go back past that: the command refuses it, so choose a later moment. If the command says it couldn't put the repository back, its old owner may be able to open it: run the command it gives you right away. One renamed since keeps its new name.
     - **A repository isn't left open to more people by going back.** One made private since stays private, and the command says so. Change it in its settings if you want it public again. For a moment after it goes back, usually less than a second, it can still be read as it was then. If the command prints a warning that the recovery hasn't finished, check who can read the repository straight away.
     - **Issue numbers skip ahead a little.** A new issue or pull request doesn't take the number of one opened after the moment you went back to, so the numbers leave a small gap. If the command says it couldn't tell how far they had got, a number may be used again.
     - **Accounts are told the same way.** A recovered account tells its owner's tenant what it is now too, and that replaces what was held there. What the tenant itself took from an agent as it retired stays gone: its membership, its teams, its access to the organization's repositories and its standing on repositories it made. Give it again what it should have. An agent that was only revoked has its access again.
     - **Spending stays counted.** What a recovered agent spent from a budget above it stays in that budget, and what it spends next is added to it. If the command prints a warning that the recovery hasn't finished, the account keeps trying by itself; if it still hasn't after a few minutes, run the same recovery again.
     - **What you ended since is undone.** In a recovered account, tokens and keys revoked after that moment work again, and an agent stopped, revoked, retired or given a lower role after it is as it was before. The command says so. Do again any of it you still want. An agent you end again takes effect as it would have otherwise, even before the recovery has finished.
     - **The owner is told first.** Before anything goes back, the owner's audit log says who asked, for what moment and why, and they hear it in their Inbox: the person, or every owner of the organization. Say why with `--reason "…"`. If that can't be written, nothing goes back to a time. Undoing a recovery with `--bookmark` goes ahead anyway, and the command warns you if the owner still couldn't be told, so you can tell them yourself.
     - **The owner's audit log keeps everything.** It holds a copy of what was changed since that moment, which going back doesn't touch. If something was changed in the last few seconds, the command asks you to try again once the copy has arrived.
     - **Recover related objects to the same moment.** A repository's access rows and the accounts they name are separate objects, and the directory (below) names both, so recover them together.

     Source: Cloudflare, _SQLite-backed Durable Object Storage_, point-in-time recovery.

   - **The D1 databases** ([Where the data lives](#where-the-data-lives)), each on its own: `<prefix>-directory`, `<prefix>-facts` and `<prefix>-signin`. The command takes a database's id, which the list shows:

     ```sh
     export CLOUDFLARE_AUTH_PROFILE=githost
     pnpm exec cf d1 list
     pnpm exec cf d1 time-travel restore <database id> --timestamp 2026-12-10T09:00:00Z
     ```

     Retention is 30 days on Workers Paid, 7 on Free. The restore overwrites the database in place and prints a bookmark that undoes it. Restore it to the same moment as the objects you recover, so names and ids agree. If that moment is before an upgrade, [deploy](deploy.md) the version you run again afterward: a deploy is what brings a database's tables up to date, and until then githost refuses to write to it. Source: Cloudflare, _D1 Time Travel_.
6. **Older than 30 days, or the Cloudflare account is gone.** githost has no copy to go back to. What's left is what people kept elsewhere: a clone has a repository's git history, and an export has its issues, pull requests and the rest too. Set up a new instance ([Installing](index.md)) and push the repositories to it.

**Try it before you need it.** Point-in-time recovery works only on Cloudflare. On your own machine `pnpm data back` reaches the object and is refused, because the local runtime keeps no history. So try it, and its `undo`, on [a trial instance](deploy.md#a-trial-instance).

**Next:** [Watching an instance](watch.md): knowing within minutes when it stops serving.
