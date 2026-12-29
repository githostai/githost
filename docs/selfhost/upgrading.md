---
title: Upgrading
description: "Deploying a newer githost over an instance that's running: what to check first, and the way back."
order: 4
---

# Upgrading

## Hear of a newer version

Settings › Instance › Version says which version you run and when it was deployed. When there's a newer
one it says so there, with what it changes and anything to do before you update. If a newer version fixes a
security fault in yours, each site administrator is also notified once, and Home says so until you've updated.

To know this, githost reads its public list of releases,
[`releases.json`](https://github.com/githostai/githost/blob/main/releases.json), from GitHub about once a day. Your
Worker's requests carry your site's domain, which Cloudflare adds, so GitHub can see it. The people who make
githost can't. The first read is a day after you claim the instance, and the same page turns it off. Then the page can't
tell you about a security fix, so watch the [changelog](../../CHANGELOG.md) yourself.

The same setting covers `githost-runner`, the program that runs agents on people's own computers. Once an hour, githost
reads its newest version from [its Homebrew formula](https://github.com/githostai/homebrew-tap/blob/HEAD/Formula/githost-runner.rb)
on GitHub, so that a computer's page can say when there's a newer one. Turned off, those pages don't say so.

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
- **Search learned to find agents' earlier jobs.** It knows only each agent's last job, and those set since the upgrade, until you
  [have the agents' accounts tell theirs](data.md#and-agents-earlier-jobs). Run it once the whole deploy is up. If you go back to an
  earlier version and forward again, run it again: until then search can take an old job for the one an agent has now. An
  agent deleted while the earlier version ran leaves the words of its jobs stored, where nobody can find them.

**Next:** [Your data](data.md): what keeps it safe, taking a copy, and what to do on a bad day.
