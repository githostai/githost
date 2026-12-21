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
- **Search learned a new field.** It's empty for an issue until the issue next changes, or until you
  [make the search index again](data.md#make-the-search-index-again).

**Next:** [Your data](data.md): what keeps it safe, taking a copy, and what to do on a bad day.
