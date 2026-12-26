---
title: Deploying githost.ai
description: "For contributors: how a commit on main reaches githost.ai: what has to pass first, the commands in order, what to look at afterward, and what to do when a deploy goes wrong."
order: 26
---

# Deploying githost.ai

Read this before you deploy githost.ai, or to see when your change goes up. It covers what's particular to githost.ai. What a deploy does to any instance is in [Deploy githost](../selfhost/deploy.md), so read [Before a deploy](../selfhost/deploy.md#before-a-deploy) there too.

**Nothing goes back by itself.** Objects change their tables as soon as they wake on new code, and older code may not read what they then hold. So a deploy that breaks something is mended by the next one, and the work is in what's checked before the upload. The deploy itself takes about four minutes.

You need write access to the public mirror on GitHub (`gh` signed in), a Cloudflare sign-in that may deploy, and a clone with nothing uncommitted that nobody else is using. None of those is in the repository. Ask whoever deployed last.

## Pick the commit

1. **See what it would bring,** from a checkout of the commit:

   ```sh
   node scripts/selfhost/compare.ts githost.ai
   ```

   Read each migration it lists, whole, those written in code among them. For one that drops or rebuilds a table, [somebody else reads it too](storage.md#try-it-on-data-the-live-version-wrote). For each new route, ask whether something that already works now needs it.

2. **Ask what old and new code say to each other.** For three or four minutes after the upload, objects still on the old code answer beside new ones. A field that new code reads has to be allowed to be missing, and a new kind of message needs its receiver one deploy earlier. The upgrade test looks for this, and only on the data it makes, so ask whoever changed an object's answer as well.

3. **Give it a branch of its own,** `deploy/<number>`, on GitHub, and never move it back. A fix found on the way goes on top of it, and to `main`.

   ```sh
   git push https://github.com/githostai/githost.git HEAD:refs/heads/deploy/59
   ```

   That push starts the check with [the plugin people have installed](agents.md).

## Have it pass

Everything here is about that exact commit. If it moves, even by one line, start again: deploy 44 went up 21 commits past the one tested, and nothing caught it.

- **Every suite and the upgrade test,** each command on a machine of its own. `gate.ts --plan --all` prints the list, and `suites.yml` runs what it's given. The first word of its title doesn't matter; the commit has to be in it, since that's how a run is found:

  ```sh
  C=$(git rev-parse HEAD); LIVE=<the full commit githost.ai runs>
  gh workflow run suites.yml -R githostai/githost -f sha=$C -f title="deploy: $C" \
    -f commands="$(node scripts/gate.ts --plan --all | jq -c ". + [\"node tests/upgrade/run.ts --from $LIVE\"]")"
  ```

- **The images,** when what they're built from changed. Built on GitHub from the deploy's branch, they take about 13 minutes, and one that's in the registry already isn't built again:

  ```sh
  gh workflow run images.yml -R githostai/githost --ref deploy/59
  ```

- **How it stands:**

  ```sh
  node scripts/selfhost/passed.ts --from $LIVE
  ```

  It names what's missing and exits 1 until everything has passed. **A suite that failed and then passed needs its reason found before the upload,** since passing once more doesn't say what went wrong.

## Say so first

A deploy closes open connections and restarts the engine, so a push or a terminal can be cut. At least ten minutes ahead, tell whoever is working on githost.ai when it starts, and tell them again when it's over. Say what will stop working for those minutes, if anything will.

## Upload

```sh
date -u +%Y-%m-%dT%H:%M:%SZ      # note it: the look afterward starts here
pnpm install --frozen-lockfile
pnpm selfhost --host githost.ai --prefix gh --config <githost.ai's settings file> --keep-live \
  --keep-images --new-images <the images whose inputs changed>
```

`--keep-live` leaves each Worker's secrets and settings as they are. `--new-images` takes keys, such as `engine,runner`. Naming one that hasn't changed does no harm. If the deploy stops partway, run the same command again.

When it has ended well, move `live` on GitHub to the commit, since people install the plugin from there:

```sh
git push --force-with-lease https://github.com/githostai/githost.git HEAD:refs/heads/live
```

## Look

- **Right away, half an hour on, and a few hours on:**

  ```sh
  node scripts/selfhost/after.ts --host githost.ai --prefix gh --since <the time you noted>
  ```

  Each Worker should serve this commit. The last answer from an earlier version is usually three or four minutes after the upload. Explain every kind of error that wasn't there before.

- **Use what changed,** as the person it's for would. [Walking a deployed githost](checking-pages.md) says what's not yours to touch.
- **The first deploy with search over agents' earlier jobs** (githost#1127) needs [the accounts' goals told once](../selfhost/data.md#and-agents-earlier-jobs), after every Worker serves it. Until then search can say that nobody was asked when somebody was. It writes to stored data, so have somebody read the count of agents first and look at one agent's jobs after.
- **An empty log isn't proof.** Before you say that something doesn't happen, make the same search find a case you know of.

If something people rely on is broken, the way out is a fix on top of the deployed commit: push it to `deploy/<number>`, have it pass, and deploy it. Say what's broken to the people it affects while you work on it.
