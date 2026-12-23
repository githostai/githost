---
title: Data retention
description: "What githost keeps forever, how long you can undo a deletion, and what expires and when."
order: 7
---

# Data retention

What githost keeps, for how long, and what happens to what you delete. One rule decides most of it:

- **The work, and the record of who did it, are kept forever.** That covers commits, the ref log,
  issues, pull requests, reviews, comments, releases, and each CI run's jobs and results. It covers an
  agent's sessions and their transcripts too, unless its program keeps transcripts for a number of days or
  not at all ([Transcripts](../api/runners.md#transcripts)), or someone who may deletes one.
- **What only notifies or helps debug expires.**

## What you delete or replace

| What                                              | What happens                                                                                                                                                                                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A repository                                      | It's gone for everyone at once. For 90 days you can restore it, from **Settings › Repositories** or the organization's settings, and its name stays taken. After that it's gone for good.                                                  |
| An organization                                   | It's gone for everyone at once. For 90 days an owner can restore it, and its name stays taken. After that its repositories, Projects, agents and secrets are deleted for good, and then its name is free ([Accounts](../api/accounts.md)). |
| A branch or tag, deleted or force-pushed          | The old tip is kept for 90 days, and anyone who can push the branch can put it back ([Kept tips](../api/archived-refs.md)).                                                                                                                |
| A comment, or an earlier version of an edited one | Kept for 90 days, then deleted.                                                                                                                                                                                                            |

### What stays of an organization deleted for good

One line about it in githost's list of accounts, and one about each of its agents. They keep an account's number from
ever being given to somebody else, and give what an agent wrote in other people's repositories an author.

- **The organization:** its number, its old name with that number after it (`harbor_4127`), when it was made and
  deleted, and the numbers of the accounts that made and deleted it.
- **Each of its agents:** its number and name, when it was made and retired, and the number of the account that made it.

Names it or an agent had before a rename aren't kept. A long name is cut short, so that the number fits after it.

What belongs to other people stays as well: forks of its public repositories, with the files they still share, and
notifications people already had about it, until those expire.

### When a deletion doesn't finish

When a repository is deleted for good, its audit log goes with it, so githost first saves every entry of it to
the account that owned the repository. If a step of the deletion keeps failing, the deletion waits for as long as
it takes, and tries again at least once an hour. Until the audit log is saved, the repository's
name stays taken and its storage still counts.

Once one has waited a day, site administrators get a notification that says which repository it is and what
it's waiting for. It's updated each week, and again when the deletion is done.

There's nothing to start again: the deletion finishes by itself once the step works. To find out why it doesn't, search
the repo Worker's logs for `repo/delete`, `audit/deliver` or `keys audit`. Each line there has the error and the
repository's number from the notification: repository 7 is `r7`, or `k7` for its secrets.

## What expires

| What                                                         | Kept                                                                                                                                                                              |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CI job logs, and the ZIPs of them                            | 90 days. A repository can set fewer (`PUT …/actions/permissions/artifact-and-log-retention`), and that applies to logs it already has. The run and its results stay.              |
| Check run annotations                                        | As long as the repository keeps logs, from when the last of them were added. The check run still says how many there were.                                                        |
| CI artifacts                                                 | Until they expire: at most 90 days, or fewer if the repository or the workflow says so. The list still shows that there was one.                                                  |
| CI caches                                                    | At most 90 days from when each was made, used or not.                                                                                                                             |
| The browser and rough place of a sign-in                     | While that browser is signed in: until you sign it out, 30 days unused, or 90 days in all. One that ran out goes when you next sign in.                                           |
| A runner's finished jobs                                     | The newest 200 for each runner.                                                                                                                                                   |
| Activity: what happened across your repositories             | 90 days. What it describes stays in the repository.                                                                                                                               |
| Closed and merged pull requests in lists across repositories | 90 days after their last change. The repository's own list always shows them.                                                                                                     |
| Webhook deliveries                                           | 30 days, and at most the last 500 that went well and the last 500 that failed, for each webhook. An organization's keep what they quoted from a repository that has been deleted. |
| Notifications                                                | 152 days after their last update, read or not.                                                                                                                                    |
| Revoked and expired tokens, in the list of your tokens       | 90 days after they ended. They stop working when they end.                                                                                                                        |

## How much a repository can hold

Each repository's issues, pull requests, reviews, CI results and history of events are in one
database of its own, which Cloudflare limits to 10 GB. Git's own data, logs and files are stored
elsewhere and don't count toward it.

A push adds about 2 KB, a comment about 0.5 KB more than its text, and a CI run of three jobs about
8 KB. Site administrators are notified at each 2 GB a repository's database passes.
At 10 GB, nothing more can be written to the repository.

The repository's log of events leaves that database after 90 days: older ones are moved to object
storage, where they're kept, and the API's lists of events don't show them.

Each check run and job, with its steps and output, is kept there forever.
