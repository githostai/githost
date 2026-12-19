---
title: Upgrading
description: "Deploying a newer githost over an instance that's running: the backup to take first, and the way back."
order: 3
---

# Upgrading

## Upgrade an instance

Rerunning [`pnpm selfhost`](deploy.md) from a newer checkout deploys it over your instance, and each
store takes its new tables and columns as it's next used. That's how githost.ai itself moves to each
new version, but **no test proves that one release's data works on the next**, and nothing checks
yours first. So take a backup, with an administrator's token, and name it to the deploy:

```sh
GITHOST_URL=https://git.example.com GITHOST_TOKEN=<admin token> pnpm backup backup ./backups
pnpm selfhost --host git.example.com … --backup ./backups
```

If the new version turns out wrong, deploy the version the backup records, and
[restore the backup onto it](backup.md#restore-a-whole-instance).
[Before a deploy](deploy.md#before-a-deploy-a-recent-backup) says what the deploy makes of the backup
you name, and of none.

## When an upgrade needs you

Two things can:

- **Cloudflare would refuse an upload.** The plan and the deploy check every Worker's upload against
  what's live, and stop before anything is uploaded if one would be refused. It means the new version
  stops using a [Durable Object class](../contributing/storage.md#durable-object-classes) that the
  one you run still uses. Deploy the releases between them in order.
- **An account's home refused an event** the version before couldn't apply. Nothing is lost: once a
  deploy has fixed what refused it, [apply it again](../api/accounts.md#events-an-accounts-home-refused).

**Next:** [Backups](backup.md): getting data out whole, and putting it back.
