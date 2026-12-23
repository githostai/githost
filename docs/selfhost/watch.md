---
title: Watching an instance
description: "Knowing within minutes when your instance stops serving, from outside it: the watch on GitHub, what it checks, whom it tells, and how to turn it off."
order: 6
---

# Watching an instance

An instance can't report its own outage. When it refuses every request, its notifications, comments and
statuses are down too. So the watch runs somewhere that shares nothing with your Cloudflare account,
including its plan, its billing and its account-wide limits: GitHub Actions, in a GitHub repository of yours.
A Worker's cron would go down with the instance, and a timer on a computer stops when the computer does.

## Set it up

1. **Put it in a GitHub repository.** Mirror your instance's repository to GitHub, or copy `.github/workflows/watch.yml` and
   `scripts/watch` into any GitHub repository. The workflow runs only on GitHub, never on githost. There are no secrets
   to set: it files issues and starts its next run with the run's own `GITHUB_TOKEN`.
2. **Set the repository's variables:**

   | Variable     | What                                                                               |
   | ------------ | ---------------------------------------------------------------------------------- |
   | `WATCH_HOST` | your instance's address, such as `https://git.example.com`                         |
   | `WATCH_REPO` | a public repository on it, as `owner/name`, which the `repo` and `git` checks read |

   `WATCH_HOST` and `WATCH_REPO` have no default. The watch stays off until `WATCH_HOST` is set, and a run you start
   without both fails and says which is missing.

3. **Start it:**

   ```sh
   gh workflow run watch -R <owner>/<repo>
   ```

4. **Decide who acts on an outage.** The issue tells only the repository's watchers on GitHub, as each has chosen to be
   notified. Have whoever acts look for the label in a way that doesn't need the instance.
5. **Run [the drill](#the-drill),** and see that they hear.

## What it checks

Every five minutes, four requests, all of which need to succeed:

| Check  | Request                                                     | What it proves                                             |
| ------ | ----------------------------------------------------------- | ---------------------------------------------------------- |
| `web`  | `GET /`                                                     | the pages are served                                       |
| `meta` | `GET /api/v3/meta`                                          | the API answers, with `githost_version`                    |
| `repo` | `GET /api/v3/repos/<owner>/<repo>`                          | a repository can be read, so Durable Objects and D1 answer |
| `git`  | `GET /<owner>/<repo>.git/info/refs?service=git-upload-pack` | a clone can begin                                          |

A check that fails is tried twice more, 45 seconds apart, before it counts. A check fails on any status
other than 200, on a 200 that isn't the expected answer (such as an error page or a parked domain), or
on no answer within 20 seconds.

**What it doesn't see:** anything that breaks only for someone signed in, since none of the four signs in. Checking that would
mean keeping an account's credential on GitHub, and would still speak for only that one account. After a deploy, look at
the Workers' logs for errors as well ([After a deploy](deploy.md#after-a-deploy)).

## What it does

- **When the instance stops serving,** the watch opens one issue labeled `outage` in the GitHub
  repository it runs in, listing each check's result.
- **While the instance is down,** the issue stays open. In a public repository anyone can see it without signing in:
  githost.ai's are at
  [github.com/githostai/githost](https://github.com/githostai/githost/issues?q=label%3Aoutage+is%3Aopen). One whose title
  starts with `[drill]` is practice.
- **When the instance is serving again,** the watch comments with the window (from when it first saw the
  outage to when it saw recovery) and closes the issue.
- **The run itself passes either way.** The issue is the signal.

## How soon

An outage gets its issue within about 8 minutes: up to five until the next check, then the two retries.

One run stays up and does the checking. After four hours it starts the next one, and goes on checking until
that one has been up seven minutes, so there's no gap while the next waits for a machine, and a run whose
new code fails at once doesn't take the watch's place. GitHub's schedule can't keep the time by
itself: it made 3 runs of a five-minute schedule in the 20 hours it was tried. It's there for when the watch
has stopped altogether, such as when no next run was up by the time the last one ended (5 hours 40 minutes
after it started), and that can take hours. Nothing is watched until then, and nothing tells you so. The
workflow's page shows whether a run is up, and its log has a line for each check. Starting it again is step 3 above.

The watch holds one of the machines GitHub lets your account use at once, all the time, and a second for a few
minutes at each handover. GitHub doesn't charge for them in a public repository. In a private one it counts
the minutes, about 43,000 a month.

GitHub also turns off a public repository's schedules after 60 days with no activity in the repository. If
yours goes quiet, the workflow's page says so, and enabling it again restarts the schedule.

## Turning it off

```sh
gh workflow disable watch -R <owner>/<repo>
```

The run that's up sees it within about five minutes and stops. To turn the watch back on, enable the workflow
and start a run:

```sh
gh workflow enable watch -R <owner>/<repo>
gh workflow run watch -R <owner>/<repo>
```

To remove it for good, disable it first, then delete `.github/workflows/watch.yml` from `main`.

## The drill

```sh
gh workflow run watch -R <owner>/<repo> -f drill=true
```

The drill checks a URL that fails, `<WATCH_HOST>/watch-drill` by default, or `-f base=<url>`. So the run
does what it does in an outage: it opens an issue labeled `outage`, and `drill` as well, titled
`[drill] <your instance> isn't serving`. It leaves the issue open. The run that's watching checks the real
instance, sees it serving, and closes the issue with the window once it has been open ten minutes, long
enough for whoever looks every five. An ordinary run has to be up for that.

If the instance really goes down while a drill's issue is open, the watch closes the drill's issue and
opens a real one.

## When part of githost is stuck

An instance can serve every page while one piece of its work keeps failing, such as ending a leaked token's
access or stopping an agent. githost keeps work like that and tries it again until it's done. When a step of it has
failed for half an hour, your instance tells its site administrators:

- **Home** has a line that says what it may mean, such as "An agent that was stopped may still be running".
- **Notifications** say the same once, and again only if something worse is stuck.
- **What's stuck**, in an administrator's settings under **Instance** (`/settings/instance/stuck`), lists each step,
  where it's stuck and since when.

Steps that only keep a list or a count up to date are on that page alone. All of it clears by itself once the
steps succeed. One that's still there after a day has probably met a fault in githost: [a newer
version](upgrading.md) may have fixed it, and if not, [report it](https://githost.ai/githost/githost/issues) with
the step's name.

**Next:** [Data retention](retention.md): what an instance keeps forever, and what expires.
