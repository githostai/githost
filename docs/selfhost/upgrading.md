---
title: Upgrading
description: "Deploying a newer githost over an instance that's running: the backup to take first, and the way back."
order: 4
---

# Upgrading

## Upgrade an instance

Rerunning [`pnpm selfhost`](deploy.md) from a newer checkout deploys it over your instance, and each
store takes its new tables and columns as it's next used. That's how githost.ai itself moves to each
new version, but **no test proves that one release's data works on the next**, and nothing checks
yours first. Read what's changed since your version. Until
githost has releases for the [changelog](../../CHANGELOG.md) to describe, that's the commits between
the two, and above all [the migrations](deploy.md#before-a-deploy). Then take a backup, with an administrator's token:

```sh
GITHOST_URL=https://git.example.com GITHOST_TOKEN=<admin token> pnpm backup backup ./backups
```

If the new version damages what's stored, the way back is a fresh instance at the version the backup records, with the
backup [restored onto it](backup.md#on-a-bad-day), not a restore onto this one.

## When an upgrade needs you

Two things can:

- **Cloudflare refuses an upload.** It means the new version stops using a
  [Durable Object class](../contributing/storage.md#durable-object-classes) that the one you run
  still uses. The deploy stops there, with the Workers before it on the new version and the rest on
  the old. Deploy the releases between them in order.
- **An account's home refused an event** the version before couldn't apply. Nothing is lost: once a
  deploy has fixed what refused it, [apply it again](../api/accounts.md#events-an-accounts-home-refused).

**Next:** [Backups](backup.md): getting data out whole, and putting it back.
