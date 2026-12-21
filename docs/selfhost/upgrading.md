---
title: Upgrading
description: "Deploying a newer githost over an instance that's running: what to check first, and the way back."
order: 4
---

# Upgrading

## Upgrade an instance

Rerunning [`pnpm selfhost`](deploy.md) from a newer checkout deploys it over your instance, and each
store takes its new tables and columns as it's next used. That's how githost.ai itself moves to each
new version. The deploy doesn't check your data against the new version first, so read what's
changed since your version: the [changelog](../../CHANGELOG.md), the commits between the two, and above
all [the migrations](deploy.md#before-a-deploy). Note the time before you start, too.

If the new version damages what's stored, don't go back to the old one. Deploy a version with the fault fixed, then take
each repository, account or database that was damaged [back to the time you noted](data.md#on-a-bad-day). That works for 30 days.

## When an upgrade needs you

Three things can:

- **Cloudflare refuses an upload.** It means the new version stops using a
  [Durable Object class](../contributing/storage.md#durable-object-classes) that the one you run
  still uses. The deploy stops there, with the Workers before it on the new version and the rest on
  the old. Deploy the versions between them in order.
- **An account's home refused an event** the version before couldn't apply. Nothing is lost: once a
  deploy has fixed what refused it, [apply it again](../api/accounts.md#events-an-accounts-home-refused).
- **Search learned something about issues it already holds.** Each repository keeps its own issues, and
  its owner's search holds what the repository last told it. A field an upgrade adds to search is empty for an
  issue until the issue next changes, or until you ask its repository to tell search everything again. An
  upgrade across `apps/repo/migrations/reviews/0016` or `0017` is one: until then, `is:blocked` and
  `is:blocking` leave out issues that were linked before it. This asks every repository, one at a time, with
  an administrator's token:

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

  It's finished when every line of `repos` has a `done:`. Ask again for any that says `not asked:`. Each
  repository does the work from its queue, a page at a time. Nobody is notified and no issue's dates
  change, so asking twice does no harm.

**Next:** [Your data](data.md): what keeps it safe, taking a copy, and what to do on a bad day.
