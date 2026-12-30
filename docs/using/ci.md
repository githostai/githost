---
title: Actions
description: Run GitHub Actions workflows on githost's own runner, read the results, require checks, and report your own.
order: 50
---

# Actions

githost runs the workflows in `.github/workflows/`, written in GitHub Actions syntax, on its own
runner, on pushes, pull requests, the merge queue and on request. Every job is a check run, so a
pull request shows what passed, and a branch can require it. githost keeps apart the checks it ran
itself from the ones someone reported.

## Add a workflow

Commit a file such as `.github/workflows/ci.yml`:

```yaml
name: ci
on:
  push:
    branches: [main]
  pull_request:
  merge_group:            # if main uses the merge queue
  workflow_dispatch:
jobs:
  test:
    runs-on: ubuntu-latest   # githost's runner is x86 Linux; self-hosted is a computer of yours
    steps:
      - uses: actions/checkout@v4
      - run: ./scripts/test.sh
```

A workflow you have on GitHub usually runs here as it is: `run` steps, matrices, `needs`, `if`,
concurrency, artifacts, caches, secrets and variables, and published actions such as
`actions/setup-node`, `sudo`, and Docker (`container:`, `services:` and actions that are images).
A job can call a [reusable workflow](#reusable-workflows). A file that doesn't parse
still makes a run: one failed job whose log lists every error with its line.
[The workflow reference](#workflow-files-the-supported-subset) says exactly what's supported.

Two differences matter most. A pull request's run tests **its head commit as pushed**, not a merge
with the base, so rebase onto the base and push if the base has moved. And a workflow whose checks
are required on a branch with a merge queue needs `merge_group` in its `on:`, or the queue waits for
checks that never come.

## Read the results

The repository's **Actions** tab lists runs. A run's page shows its jobs and the artifacts
they uploaded, each a ZIP to download. A job's page shows its steps and log, live while it runs, and
the summary it wrote to `$GITHUB_STEP_SUMMARY`. **Re-run failed jobs** keeps the passing jobs'
results.

![A failed run](../shots/run-failed.webp)

A pull request shows its checks in the merge panel, and a failed run notifies whoever started it,
or whoever re-ran it.

From the API, GitHub's paths work under `/api/v3/repos/<owner>/<repo>/`, as do `gh run` and
Octokit:

```sh
A="$GITHOST/api/v3/repos/acme/notes"; H="Authorization: Bearer $TOKEN"
curl -sH "$H" -X POST "$A/actions/workflows/ci.yml/dispatches" -d '{"ref": "main"}'     # run it
curl -sH "$H" "$A/commits/main/check-runs" | jq '.check_runs[] | {name, status, conclusion}'
curl -sH "$H" "$A/actions/jobs/<job>/logs"                     # a finished job's whole log
curl -sH "$H" "$A/actions/jobs/<job>/logs/live?after=0" | jq -r .text   # while it runs; then after=.next
curl -sH "$H" -X POST "$A/actions/runs/<run>/rerun-failed-jobs"
```

Read only the failed job's log, not the whole run's.

## Run it by hand

A workflow with `workflow_dispatch` under `on:` has a **Run workflow** button: choose it on the
**Actions** tab. The button asks for the branch or tag to run on, and for the workflow's `inputs`,
as the workflow's file on the default branch lists them. It takes write access. From a script, use
`gh workflow run` or the dispatch call above.

## Require a check

On the branch's rule under **Settings › Branches**, add a required check by its name. A workflow
job's name, offered as you type even if it hasn't run yet, starts as **githost runs it**: only githost's own run of that job counts, and a check run
or status anyone posts with the same name doesn't. That's what lets a person trust a green check
without asking who said so. Any other name is a **reported** check: shown with who reported it,
and satisfied by whoever posts it.

A required check holds a direct push as it holds a merge: a commit pushed to the branch that hasn't
passed it is refused. So is a file saved on the website or through the API, whose commit is new: it goes in by a
pull request. Someone the rule lets past goes through, and the push tells them what they
skipped, as GitHub's does; Activity shows the push as bypassing the branch's rule.

A new rule also asks for a pull request with one approval, and nobody can approve their own. If you
work alone, set **A change lands by** to _A pull request, no approval needed_, or nothing will merge.

## Report your own check

An agent can post its own verdict, as a check run (`POST …/check-runs` with `name` and `head_sha`,
then `PATCH` with a `conclusion` and an `output` summary) or as a commit status
(`POST …/statuses/<sha>` with `state` and `context`). It shows on the pull request as reported by
that agent. Branch protection can require it by name, unless the name is one githost runs itself.

## Report a deployment

A repository's [Deployments page](repositories.md#deployments) shows what's running where. A job that deploys
says so with `environment`:

```yaml
jobs:
  release:
    runs-on: ubuntu-latest
    environment:
      name: production
      url: ${{ steps.deploy.outputs.url }}
    steps:
      - uses: actions/checkout@v4
      - id: deploy
        run: ./deploy.sh # writes url=https://… to $GITHUB_OUTPUT
```

- **The deployment follows the job:** queued, in progress, then success or failure, with the job's page as its
  log. A job that's cancelled or runs out of time leaves it as an error, since it may have stopped halfway.
- **`environment: production` is enough** when there's no address to show. The environment is made the first
  time a job names it. The name may use `github`, `inputs`, `vars`, `needs`, `matrix` and `strategy`,
  and one that comes out empty means no environment.
- **`url` is worked out when the job's steps are done,** so it can read their outputs. One that isn't an http or
  https address, or that holds a secret, is left out, and the job's log says so.
- **A success replaces the one before it** in the same environment, which then shows as inactive and no
  longer links to the site.
- **A merged pull request says how its own went,** when the job ran on the commit the merge made: going out, live
  with a link, or failed. It goes on saying that it's live while what's there now has the change in it.
- **`deployment: false`** names the environment and records nothing.
- **A run that gets no secrets records nothing,** such as a pull request's from a fork. Otherwise anyone could
  put their own work down as what's running in production.

Something that deploys outside a job's `environment`, or to several places from one job, can use the
[Deployments API](../api/deployments.md) with `permissions: { deployments: write }`. Send `required_contexts[]`
empty there: without it, a workflow would be waiting for its own checks, and githost would refuse the deployment.

### Put each pull request online

[Put your site online](put-a-site-online.md) has this set up for Cloudflare, Netlify and Vercel, beside the workflow that
puts the site itself online after a merge. This is how it works.

A site that has to be built can't be opened from its files. When a workflow puts each pull request online, its page leads
to the site with the changes, so somebody can look before they merge. Have the job deploy to an address of the pull
request's own, and name an `environment` of its own too:

```yaml
on: pull_request
permissions:
  contents: read
concurrency:
  group: preview-${{ github.event.number }}
jobs:
  preview:
    runs-on: ubuntu-latest
    environment:
      name: preview-${{ github.event.number }}
      url: ${{ steps.deploy.outputs.url }}
    steps:
      - uses: actions/checkout@v4
      - run: npm ci && npm run build
      - id: deploy
        env:
          HOST_TOKEN: ${{ secrets.HOST_TOKEN }} # for this step alone, not the whole job
        run: ./preview.sh "${{ github.event.number }}" # puts the built site online, and writes url=https://… to $GITHUB_OUTPUT
```

- **Write `preview.sh` for where the site is hosted.** Most hosts have a command that puts a folder at an address of its
  own and prints that address. On Cloudflare Workers it's
  `npx wrangler preview --worker-name my-site-previews --name pr-7`. Without `--worker-name`, it goes to the live site's
  Worker.
- **Its key is a secret of the repository,** given to this one step. The job runs whatever the pull request holds, so use
  a key that can do as little as your host allows, and find out what else it reaches. On Cloudflare, a key that can deploy
  a Worker [can also connect it to what the account stores](https://developers.cloudflare.com/workers/authorization/#bindings),
  so keep previews out of an account that holds anything private, such as a shop's orders.
- **Anybody with the address may be able to open it,** even when the repository is private. Before you put a private site
  online, see [who can open a preview at your host](put-a-site-online.md#each-host). On Cloudflare it's anybody, until you
  set up [Access](https://developers.cloudflare.com/workers/previews/custom-domains/#protect-preview-content).
- **It stays online after the merge** until something takes it down. A second workflow can, on `pull_request` with
  `types: [closed]`: on Cloudflare, `npx wrangler preview delete --worker-name my-site-previews --name pr-7`.
- **One environment for each pull request.** With one called `preview` for all of them, each success replaces the
  one before it, and the other pull requests lose their link.
- **Use `pull_request`,** not `pull_request_target`, which runs at the branch it merges into and never builds the change.
- **The page goes by the newest commit.** After a push the link is gone until that commit is online too.
- **A pull request from a fork gets no preview this way,** since its runs get no secrets and record no deployment.

Something other than a workflow can report the address too, through the [Deployments API](../api/deployments.md), for
the pull request's newest commit.

## Approve what's deployed

An environment can ask for something before a job deploys there. The repository's administrators choose what, in its
**Settings** under **Environments**:

- **Who approves.** Up to six people, agents or teams, each with a role here. The job waits until one of them
  approves it, and needs no machine meanwhile. Nobody else can let it go, an administrator included.
- **Whoever starts a run can't approve it.** Off to begin with. On, neither can their agents, nor, for a run an agent
  started, its person and their other agents.
- **Which branches and tags.** Any, those a branch rule protects, or those you name. A job of a run for anything else
  fails, saying so.
- **Wait.** Up to 30 days from when the job was ready.
- **Secrets.** Only a job that deploys there gets them, once the rest lets it go. One with the same name as the
  repository's takes its place.
- **Variables.** Settings that aren't secret, such as the address to deploy to. They go to the same jobs, and win
  over the repository's in the same way ([Variables](#variables)).

**Once an environment has rules, only an administrator changes its secrets and variables.** Rules are who approves, a
wait, or which branches and tags. Without any, whoever can write in the repository changes them. What's in an environment
stays when you give it rules, so look through it then: its pages say who saved each secret and variable last.

Whoever can approve it is told: a notification, and a line under **Waiting for you** on Home, that goes once somebody
answers. The run's page shows what waits, and what would go out: the commits that aren't there yet, since what's
there now. A reviewer approves or rejects it there, with a note. A rejected job fails with the note as its reason.
Whoever started the run, a person or an agent, hears it, and can put it right and run it again. A job nobody approves
in 30 days fails.

- **An approval is for one job, once,** at the run's commit. Re-run it, and it asks again. Changing the environment's
  rules asks again too, until the job has started: one that's approved and queued behind another goes back to wait.
- **An agent approves only as itself,** when it's named. Naming its person, or a team that person is on, doesn't
  name it, and it never approves a run that it or an agent above or below it started.
- **Keep everything the deployment depends on in the environment,** its address as much as its key. A variable or
  secret that the environment doesn't have comes from the repository, where whoever can write changes it and every
  job gets it. Someone who changes a workflow can take `environment:` out of it, but then the job gets nothing from
  the environment.
- **A pull request's run is for neither a branch nor a tag,** so an environment kept to some takes none.

GitHub's API sets the same rules, reads what waits and approves it: [Environments](../api/deployments.md#environments).

## Secrets and forks

Set a repository's secrets under **Settings › Secrets and variables › Actions**, with `gh secret set`, or
with `PUT …/actions/secrets/<NAME>` `{"encrypted_value", "key_id"}`, sealed to the repository's public key as
GitHub's API has it. Nobody can read a value back, and logs mask it. Settings that aren't secret are variables,
under **Settings › Actions**.

**A job that reads a secret nobody set gets an empty value,** as on GitHub. Its log names each one, and if the job fails, so
does its page.

An organization's owners set secrets for several repositories at once, in the organization's settings or with
`gh secret set --org`: for all of them, its private ones, or the ones they select. Where a repository has a
secret of the same name, its own is used. The repository's page lists the organization's that come to it, by name,
and says where one isn't used.

**Deleting a secret doesn't take it from what's already running.** A job keeps it until it ends, and an agent or a
codespace until it stops. The page leads to where you can stop them. [Renewing an agent](keys.md#if-a-key-or-a-secret-leaks)
lets it go on with its work without the secret.

For a Codespaces secret of an organization or its repositories, the question before you delete it, and the page after,
name the organization's agents on githost's own machines that may still have it. An agent stays named until its machine is off,
even once you've renewed it, since a program it left running may still have the secret. If the agent saved the secret in a file, the
file comes back each time the agent starts: [have it deleted](keys.md#if-a-key-or-a-secret-leaks). The
organization's owners find those names on the secrets page for a day at most. Once an agent's machine is off, the page lists it
among those to ask about files instead. Three kinds of agent may have it and aren't named: one working in somebody's codespace,
somebody else's agent that can write in the repository, and one that has just been retired. No agents are named for Claude's own credentials.

**If the secret's value leaked, end it at its service too.** That stops every copy.

A pull request from a fork runs code its author controls, so its runs get no secrets and a
read-only token, and when its author can't write to the repository, the runs wait until someone
who can chooses **Approve and run**.

Any other run gets the secrets when its workflow file is the same as the default branch's, or when
whoever pushed the commit could have changed the file, with the credential they pushed it with. So a
token without `workflows: write`, or a writer limited to some folders, can push any branch, and a
workflow file that differs there runs without the secrets and with a read-only token. So does a
proposal (a push to `refs/for/`) that changes files outside the folders its author may write. Nothing
is refused and nothing waits. The run's page says why.

`pull_request_target` is the exception, as on GitHub: it runs the **default branch's** workflow at
its last commit for anyone's pull request, as the repository's own run, with its secrets and no
approval. So a public repository holds it until an admin allows it under **Settings › Actions**,
where the workflow files that ask for it are listed, and each run it would have started fails,
saying how. A private repository runs it, since only people who can read the repository can fork
it. Whatever is allowed:

- its token is **read-only** unless the workflow's `permissions:` asks for more. Its secrets, and
  the keys given to **Workflows in this repository**, reach it as they reach a push's run;
- githost lends its jobs none of a fork's commits, so the pull's head can't be checked out from this
  repository. A workflow that fetches the fork
  itself, with `actions/checkout`'s `repository:` or a plain `git fetch`, runs a stranger's code
  with your secrets;
- the pull's title, body and branch name (`github.event.pull_request.title`, `.body`, `.head.ref`,
  `github.head_ref`) are the opener's words. Inside `${{ }}` in a `run:` they're shell commands
  with your secrets: pass them through `env:` instead;
- it reads its own cache scope, `refs/pull/<n>/target`, then its base branch's and the default
  branch's, and writes only its own.

## Related

- [Pull requests](pull-requests.md): required checks and the merge queue.
- [Actions, checks and statuses in the API](../api/ci.md)

## The reference

The rest of this page says exactly which part of GitHub Actions githost supports, what it does
differently, and what it refuses.

githost's planner (`crates/workflow`) reads a commit's workflow files and works out their jobs. The
repository keeps the runs and starts each job when its turn comes, and each job is run by a runner
(`crates/runner`) in a container of its own. Both are Rust. [Runs, checks, logs and the API](#runs-checks-logs-and-the-api)
says what the repository does.

## Workflow files: the supported subset

**A key githost doesn't know inside a job costs that job, and not the file.** The job fails without starting, its page
names the key and its line, and the file's other jobs run. The key is never passed over in silence: it may be there to
hold something back.

A file that doesn't parse, or has a key githost doesn't know outside its jobs, still produces a run: one job
named **Not started**, failed. The top of its page, and its check's summary, say **Invalid workflow file** and list every
error as `<path>:<line>: <message>`. It has no log, and nothing else in that file runs.

### Top level

| Key            | Supported                        | Notes                                                                                                                            |
| -------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `name`         | yes                              | Defaults to the file's path.                                                                                                     |
| `on`           | GitHub's events that githost has | See [Triggers](#triggers) for which, and their filters.                                                                          |
| `env`          | yes                              | Strings, numbers and booleans (become strings). May use `${{ }}`.                                                                |
| `defaults.run` | `shell`, `working-directory`     |                                                                                                                                  |
| `jobs`         | yes                              |                                                                                                                                  |
| `concurrency`  | yes                              | See [Concurrency](#concurrency). `group` may use `github`, `inputs`.                                                             |
| `permissions`  | yes                              | The jobs' `GITHUB_TOKEN`; see [GITHUB_TOKEN](#github_token).                                                                     |
| `run-name`     | yes                              | The run's title, from `github`, `inputs` and `vars`. Empty or failing, the run keeps its usual title, the head commit's subject. |
| anything else  | error                            |                                                                                                                                  |

### Triggers

`on:` takes an event name, a list of names, or a mapping. A bare `on` key is read as `on`
even by YAML 1.1 tools that make it `true`.

- **push**: `branches`, `branches-ignore`, `tags`, `tags-ignore`, `paths`, `paths-ignore`.
  - Only `branches` filters given: tag pushes don't run it; only `tags` filters: branch pushes
    don't. Neither: both do.
  - `paths` filters compare the pushed commit with `before`. A new branch (no `before`) is
    compared with the commit's first parent; a root commit counts every file as changed.
    Path filters aren't evaluated for tag pushes (as on GitHub).
  - Branch deletions don't run workflows.
- **pull_request**: `types` (default `opened`, `synchronize`, `reopened`; any of GitHub's, such as
  `labeled`, `closed` or `ready_for_review`), `branches`, `branches-ignore` (matched against the
  **base** branch), `paths`, `paths-ignore`. `github.event` is the body GitHub's webhook has, so
  `github.event.pull_request.merged` and `github.event.label.name` read as they do there. The run is
  at the pull's head, whatever the type.
- **pull_request_target**: `pull_request`'s `types` and filters, with branches matched against the
  pull's base. The run is the default branch's workflow at its last commit: `GITHUB_REF` is the
  default branch, `GITHUB_SHA` its tip, and `github.event` the pull's webhook body (its head under
  `pull_request.head`). `paths` filters read what the pull changes. See
  [Secrets and forks](#secrets-and-forks) for what it may do.
- **merge_group**: `types` (only `checks_requested`, the default), `branches`,
  `branches-ignore` (matched against the branch the group merges into). No `paths` filters, as
  on GitHub.
- **workflow_dispatch**: `inputs` with `description`, `required`, `default`, and `type`
  `string`, `boolean`, `number`, `choice` (with `options`) or `environment`. Missing required
  inputs, values outside a choice's options, and unknown inputs fail the run with a message.
- **schedule**: a list of `cron` lines, each with an optional `timezone` (`Europe/Berlin`; UTC
  without one). Runs can be at most every five minutes, and GitHub's syntax is the one read: no
  `@daily`. `github.event.schedule` is the line that fired. See
  [Schedules and issues](#schedules-and-issues).
- **issues** and **issue_comment**: `types` (every one by default). `issue_comment` covers pull
  requests' conversations too, as on GitHub. `github.event` is the body GitHub's webhook has.
  **To run only for people you trust, check the sender's permission, not `author_association`:** that
  says how the author stood when they wrote the words, and the sender may be someone else.
  `GET /repos/{owner}/{repo}/collaborators/{login}/permission` answers for `github.event.sender.login`
  as of now.
- **release**: `types` (every one by default): `created`, `published`, `released`,
  `prereleased`, `edited`, `unpublished`, `deleted`. The run is at the commit the release's tag
  names, with the workflow files of that commit, as on GitHub: `GITHUB_REF` is `refs/tags/<tag>`.
  Publishing is `published` and then `released`, or `prereleased` for a prerelease, so a workflow
  with no `types` runs once for each; name the one you want. A draft's `created`, `edited` and
  `deleted` start nothing, and a release whose tag doesn't exist yet starts nothing.
  `github.event` is the body GitHub's webhook has, assets included.
- **workflow_run**: another workflow's run moves. `workflows` (required) names the workflows it waits for, by their
  `name:` or a pattern. `types`: `requested`, `in_progress`, `completed` (every one by default). `branches` and
  `branches-ignore` are matched against the branch of the run it waits for. The run is the default branch's workflow at its last
  commit. See [After another workflow](#after-another-workflow).
- **workflow_call** starts nothing by itself: another workflow's job calls the file, and it runs inside that
  one's run.
- **Other GitHub events** (`check_run`, `deployment_status`, ...)
  are accepted so existing files parse, and start nothing. The workflow's page under **Actions** names the ones its file asks
  for. When they're all it asks for, nothing starts it, and the list of every run says so too. An unknown event name is
  an error.

#### Schedules and issues

These run the **default branch's** workflow files at its last commit, so a workflow starts
listening once it's on the default branch.

- **Who a scheduled run is for:** whoever pushed the last change to that `cron` line, or whoever made
  its branch the default.
- **When an agent retires,** its schedules go on: they're the repository's now, and run with the same
  token and secrets as before. A run that fails tells whoever stands in for the agent: the nearest
  active agent above it, or its person. While an agent is suspended, or once it's revoked, the jobs
  of its schedules are cancelled before they start.
- **When that account loses access,** its schedules go on too. Change the `cron` line to take one over,
  or turn the workflow off. If the account no longer exists, each run fails and says so.
- **A `cron` line pushed by a job never runs,** and shows as a failed run that says why. Otherwise a
  job could start runs in someone else's name.
- **A late run** happens once and is never made up for twice: after an outage, the next one is on
  time.
- **A schedule that can't be read** shows as a failed run that says why.
- **What a job's own token does starts nothing,** so a workflow that comments on an issue doesn't
  set itself off.
- **In a public repository nobody has touched for 60 days,** scheduled workflows are turned off.
  Changing the `cron`, or turning the workflow on, starts them again. CI's own runs don't count as
  activity. A new fork's scheduled workflows start turned off too.

#### After another workflow

A workflow can wait for another one, to deploy once the tests pass or to report on what they made:

```yaml
name: Deploy
on:
  workflow_run:
    workflows: [CI]
    types: [completed]
    branches: [main]
permissions:
  actions: read
jobs:
  deploy:
    if: github.event.workflow_run.conclusion == 'success'
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: actions/download-artifact@v4
        with:
          name: site
          run-id: ${{ github.event.workflow_run.id }}
          github-token: ${{ github.token }}
      - run: ./deploy.sh
        env:
          TOKEN: ${{ secrets.DEPLOY_TOKEN }}
```

- **It runs the default branch's file at its last commit,** whatever branch the first run was on, so it starts
  listening once it's on the default branch. `github.sha` is that commit, and `github.event.workflow_run.head_sha`
  the one the first run was for.
- **`completed` is any end,** failed and canceled too, so check the `conclusion` as above.
- **An environment that takes only `main` looks at both runs.** This one is always on the default branch, so the branch of the
  run that started it has to be one the environment takes as well. Otherwise the job fails, and says which branch and
  where to change the rule. On GitHub such a job would deploy.
- **Say `branches:` when it deploys,** so that it doesn't start for the others at all. A pull request's run counts as on the branch it comes from, so one from
  a branch or a fork named `main` passes `branches: [main]` too. Check `github.event.workflow_run.event == 'push'` as well
  if only pushes should deploy.
- **It has no secrets where the run that started it had none.** After a fork's pull request it has no secrets and a
  read-only token, and so does any other run it starts in turn. GitHub gives such a run the repository's secrets. So a
  workflow that comments on a fork's pull request this way can't do that here. The run's page says why, and which run started it.
- **A run that waits for approval starts nothing** until somebody approves it. What it starts after that needs no approval of its own.
  A run that never began, such as one whose file couldn't be read, starts nothing at all.
- **Three in a row at most,** as on GitHub: a run may start another, which starts another, which starts a last one.
- **Running the first one again** starts it again when that finishes. `requested` is only for the first time.

Filter patterns follow GitHub's: `*` matches anything but `/`, `**` anything, `?` makes the
preceding character optional, `+` repeats it, `[a-z]` is a class, `\` escapes, and a leading
`!` excludes. Patterns apply in order and the last match decides. A filter and its `-ignore`
twin can't both be given.

### Turn a workflow off

**Turn off**, on the workflow's page under **Actions**, stops it on every branch: no push, schedule, person or agent starts it, and its
runs can't be re-run, until somebody chooses **Turn on**. It takes write access. The page says who turned it off and when,
and so does the audit log. From the API it's `PUT …/actions/workflows/<file>/disable` and `/enable`.

- **A run that had already started carries on.** Cancel it on its own page.
- **A workflow that calls it still runs it,** as part of its own run. Turn that one off too.
- **It's the file that's off, by its path.** The same workflow pushed under another name is a new one, and on. If somebody
  you don't trust added it, [take away their access](access.md#if-an-agents-token-leaks) as well.

### Jobs

| Key                                            | Supported      | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                                         | yes            | May use `matrix`, `github`, `inputs`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `runs-on`                                      | x86 Linux only | Required (as on GitHub). `ubuntu-latest`, Ubuntu in any other version or size, and `githost` all mean githost's one runner, and the log's `Machine:` line says which system and how many CPUs the job got. A job runs in a Container of its own, 1 vCPU and 6 GiB unless it names a size beside its runner: `runs-on: [githost, standard-4]` for 4 vCPU and 12 GiB; `standard-1` (½ vCPU, 4 GiB), `standard-2` (the default) and `standard-3` (2 vCPU, 8 GiB) are the others. A size githost doesn't have, or two sizes, fail the job rather than give it another. `self-hosted`, with `Linux` or `macOS` and `X64` or `ARM64` if it cares which, runs on a computer offered to the repository (see [On your own computer](#on-your-own-computer)). A job that asks for anything else (macOS, Windows or ARM without `self-hosted`, a runner group, a label githost doesn't know) fails before its first step and says why. |
| `needs`                                        | yes            | A string or list. Unknown jobs and cycles are errors.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `if`                                           | yes            | Implicitly `success() && (...)` unless it calls a status function.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `strategy.matrix`                              | yes            | Lists, `include`, `exclude`, or one `${{ }}` (e.g. `fromJSON(inputs.m)`). At most 256 combinations.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `strategy.fail-fast`                           | yes            | Default true: a failed combination cancels its siblings, unless it has `continue-on-error`. One refused for its `runs-on` cancels them only if the workflow writes `fail-fast: true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `strategy.max-parallel`                        | yes            |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `timeout-minutes`                              | yes            | Default 360. Fractions work. Exceeding it ends the job with conclusion `timed_out`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `continue-on-error`                            | yes            | The job still concludes `failure`, but jobs that need it see `success`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `outputs`                                      | yes            | Values that contain a secret are dropped with a warning, as on GitHub.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `env`, `defaults.run`                          | yes            |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `steps`                                        | yes            |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `concurrency`                                  | yes            | See [Concurrency](#concurrency). `group` may use `github`, `inputs`, `needs`, `matrix`, `strategy`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `permissions`                                  | yes            | Replaces the workflow's for this job. See [GITHUB_TOKEN](#github_token).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `environment`                                  | yes            | A name, or `{name, url, deployment}`. Records a deployment: see [Report a deployment](#report-a-deployment). The job meets its rules first: see [Approve what's deployed](#approve-whats-deployed).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `container`, `services`                        | yes            | From any registry. A [saved key](keys.md#if-a-program-doesnt-trust-the-connection) works in the job's own container, and not in a service.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `uses`, `with`, `secrets` (reusable workflows) | yes            | See [Reusable workflows](#reusable-workflows).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Job ids start with a letter or `_` and hold letters, digits, `-` and `_`.

**Matrix jobs** are named and keyed as on GitHub: `test (ubuntu, 18)` from the matrix values
in order; a job with a fixed `name:` gets the values appended; a `name:` with `${{ }}` is used
as evaluated. `include` and `exclude` follow GitHub's documented rules (an include extends
every combination it doesn't contradict, else adds one).

### Reusable workflows

A job can run another workflow file in place of steps: one of the same commit, one in another of the
owner's repositories here, or one published on github.com:

```yaml
jobs:
  test:
    uses: ./.github/workflows/test.yml
    with:
      node: "24"
    secrets: inherit
  publish:
    needs: test
    uses: octo-org/shared/.github/workflows/publish.yml@v2
    secrets:
      token: ${{ secrets.NPM_TOKEN }}
```

The called file says `on: workflow_call`, with the `inputs` and `secrets` it takes and the `outputs` it
gives back. Its jobs appear in the caller's run as `test / unit`, and a job that needs `test` waits for all
of them and reads the call's outputs as `needs.test.outputs`. The calling job may have `name`, `needs`,
`if`, `strategy`, `permissions`, `with` and `secrets`, and nothing else.

- **Secrets reach a called workflow only when they're passed:** all of them by `secrets: inherit`, or each
  by name (`secrets: { token: ${{ secrets.NPM_TOKEN }} }`). A value is one secret's reference, not text
  built around one. `secrets: inherit` works only for a workflow of the same owner's.
- **Its `GITHUB_TOKEN` can do no more than the calling job's.** `permissions` in the called file can only
  take away.
- **The caller's `env` doesn't reach it,** as on GitHub. Pass what it needs as inputs, up to 16 KiB in all.
- **`<owner>/<repository>/.github/workflows/<file>@<ref>` with this repository's own owner is read here,**
  from that repository, or from this one at another ref. A repository that isn't public has to allow it: its
  administrators do, in **Settings › Actions** or by REST (`PUT …/actions/permissions/access`). Even
  then, a repository that more people can read can't call it, since its logs would show them the file's work.
  That's asked at every run and every re-run, so taking it back stops the next one, and moving the
  repository to another owner turns it off. Making a calling repository public later shows the logs it
  already has, with what the called file printed in them.
- **A branch or tag here is only as trusted as whoever moved it last.** When they may not change workflows
  there (an agent without `workflows`, say), the call fails unless the file is the same as the
  default branch's, because it would get the secrets you pass. A full commit id always names what you read.
- **With any other owner it's read from github.com,** from a public
  repository, even when an account here has the same name. The ref is a tag, a branch or a full commit id,
  and a commit id is the one that can't change under you. Copy it from the repository's own page:
  github.com also answers for commits that exist only in somebody's fork. The run says which commit each file came from.
  Re-running failed jobs, or one job, uses that commit again; re-running everything reads the ref again.
- **A name that belongs here is never read there:** the repository's own owner, an owner it was moved from,
  or an owner of the repository it's a fork of. On github.com that name may be somebody else's, so the
  calling job fails and says what to write.
- **At most 20 workflows in other repositories** are called by all that one event starts, from at most four of
  the owner's others here, each at no more than four commits.
- **Not supported yet,** and the calling job fails saying which: a called workflow that calls another, and
  `concurrency` on the calling job or at the top of the called file (its jobs may have their own).

### Concurrency

`concurrency:` at the top level holds the whole run in a group; in a job, just that job. It is a
group name or `{group, cancel-in-progress, queue}`, and each may use `${{ }}`:

```yaml
concurrency:
  group: deploy-${{ github.ref }}
  cancel-in-progress: true
```

GitHub's rules, so agents that push fast don't pile up superseded runs:

- A group is held by at most **one running and one pending** run or job. Groups are per
  repository and case-insensitive; runs and jobs share them.
- A newcomer to a held group waits (the run shows `queued`). A **newer pending one replaces an
  older pending one**, which ends `cancelled`: "Canceling since a higher priority waiting request
  for '<group>' exists".
- With `queue: max` nobody is replaced: **up to 100 wait in line**, and each goes in the order it started
  waiting. One that comes when 100 wait ends `cancelled`, saying so. Where a group has both kinds, a newcomer
  without it replaces only those without it. `queue: single` is the usual rule. `queue: max` can't go with
  `cancel-in-progress: true`: the file is an error, as on GitHub.
- With `cancel-in-progress: true` (the newcomer's), the running one is **cancelled** as by the
  cancel API, and the newcomer runs once it has stopped.
- A job whose group its own run holds would wait forever: it is cancelled at once ("deadlock").
- A group that evaluates empty means no group. An expression that fails fails the run (or the
  job) with the error. Groups are at most 400 characters.
- When the run's group is evaluated, `github.run_id` and `github.run_number` aren't known yet
  (they are empty), as the run isn't registered.

### Steps

| Key                                                                                    | Supported                                       | Notes                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`, `name`                                                                           | yes                                             |                                                                                                                                                                                                                                      |
| `run`                                                                                  | yes                                             | `${{ }}` are substituted before the shell sees the script.                                                                                                                                                                           |
| `shell`                                                                                | `bash`, `sh`, `python`, or a command with `{0}` | `bash` runs `bash --noprofile --norc -eo pipefail {0}`, `sh` runs `sh -e {0}`; unspecified is `bash -e {0}` (or `sh -e {0}` without bash). `{0}` is the script's path. The step fails if the shell isn't installed, as `pwsh` isn't. |
| `working-directory`                                                                    | yes                                             | Relative to the workspace; must exist.                                                                                                                                                                                               |
| `env`                                                                                  | yes                                             | Overrides job and workflow env and values set through GITHUB_ENV.                                                                                                                                                                    |
| `if`                                                                                   | yes                                             |                                                                                                                                                                                                                                      |
| `continue-on-error`                                                                    | yes                                             | `steps.<id>.outcome` is `failure`, `conclusion` is `success`.                                                                                                                                                                        |
| `timeout-minutes`                                                                      | yes                                             | The step fails; later steps follow the usual rules.                                                                                                                                                                                  |
| `uses: actions/checkout@<any>`                                                         | built in                                        | See below.                                                                                                                                                                                                                           |
| `uses: actions/upload-artifact@<any>`                                                  | built in                                        | See _Artifacts_.                                                                                                                                                                                                                     |
| `uses: actions/download-artifact@<any>`                                                | built in                                        | See _Artifacts_.                                                                                                                                                                                                                     |
| `uses: actions/cache@<any>`, `actions/cache/restore@<any>`, `actions/cache/save@<any>` | built in                                        | See _Caches_.                                                                                                                                                                                                                        |
| `uses: <owner>/<repository>[/<path>]@<ref>`                                            | yes                                             | A JavaScript or composite action from github.com. See [Actions from GitHub](#actions-from-github).                                                                                                                                   |
| `uses: ./<path>`                                                                       | yes                                             | An action in this repository, once a checkout step has run.                                                                                                                                                                          |
| `uses: docker://<image>`, and actions that run in Docker                               | yes                                             | With the workspace at `/github/workspace`, as on GitHub.                                                                                                                                                                             |

**actions/checkout** is built in, whatever version is named. It writes the run's commit into
the workspace (or `with.path`) and leaves a working `.git`: HEAD on the pushed branch (push to
a branch) or detached, an index, the history fetched to `with.fetch-depth` (default 1;
0 fetches it all), and `origin` with the job's token, so a later `git push` works where
`permissions:` has `contents: write` (`persist-credentials: false` leaves the token out). When githost's git
server is busy, or the download ends partway, it tries again by itself, and the log says so. Asked for
more than that (another `repository` or `ref`, `submodules`, `lfs`, `sparse-checkout`, a `token` of
your own), githost runs the version you named from GitHub instead.

### Actions from GitHub

`uses: actions/setup-node@v4` and any other action published on **github.com** runs as it does there.
The runner downloads it at the ref you name before the job's first step, and the log gives the
commit it got. A branch or tag can move, so name a commit if you need the same code every time. An
action always comes from github.com, never from a githost repository of the same name.

- JavaScript actions run with Node 24, whichever `node` version they ask for, as on GitHub. Their
  post scripts run after the job's steps, last first. A `pre` script runs just before the action's
  main script, where GitHub runs it before the job's first step.
- Composite actions run step by step, and may use others, up to 10 deep.
- An action can't read the repository's secrets, whatever its file says: pass one as an input or in
  `env` if it needs it. It can read the job's `GITHUB_TOKEN`, as on GitHub, so `permissions:` is what
  limits an action you don't know.
- An action's own caching, such as `cache: npm` in `setup-node`, keeps its entries with the
  repository's other [caches](#caches).
- Problem matchers work as on GitHub. One that `setup-node`, `setup-python`, `setup-go` or `setup-dotnet` adds
  with `::add-matcher::` turns a compiler's or linter's output into annotations on the job's check, and onto
  the pull request's **Files changed**. A step can add its own from a file in the repository, and
  `::remove-matcher owner=<owner>::` takes one off. A matcher whose expression githost can't read isn't
  added, and the log says why. A problem in a file that isn't in the repository goes on the job's own
  annotation, as on GitHub.

### What's installed

githost's runner is Ubuntu 24.04, as `ubuntu-latest` is, with git, git-lfs, gh,
Node 24, npm and Yarn, Python 3.12, gcc, make, CMake and Ninja, curl, wget, jq, zip and zstd, shellcheck, and `psql`,
`mysql` and `sqlite3` to talk to a database. It has far less than GitHub's image. It has no Android SDK, Java, Go, PHP,
Ruby or .NET, and no database server. Install what's missing in a step, with a setup action or `sudo apt-get install`, and
start a database [as a service](#jobs). `rustup` is there without a toolchain, and Docker starts when a job first uses it.

**There's no browser,** only the system libraries one needs. Playwright and Puppeteer download their own. For tests
that open an installed Chrome, such as Karma's `ChromeHeadless` or Playwright's `chrome` channel, add a step:

```yaml
- run: |
    curl -fsSLo /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
    sudo apt-get update && sudo apt-get install -y /tmp/chrome.deb
```

### Artifacts

**actions/upload-artifact** (any version) zips files and stores them with the run:

| Input                  | Notes                                                                                                                                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                 | Default `artifact`. 1..255 characters, none of `" : < > \| * ? \ /` or line breaks.                                                                                                                                                                                                               |
| `path`                 | Required. One pattern per line, relative to the workspace: `*` and `?` within a path segment, `**` across segments, `!` excludes. A directory matched means everything under it. Paths in the zip are relative to the least common ancestor of the patterns. Nothing outside the job's directory. |
| `if-no-files-found`    | `warn` (default), `error` or `ignore`.                                                                                                                                                                                                                                                            |
| `retention-days`       | 1..90; default (and `0`) 90.                                                                                                                                                                                                                                                                      |
| `compression-level`    | 0 (stored) .. 9; default 6.                                                                                                                                                                                                                                                                       |
| `overwrite`            | `true` replaces an artifact of the same name in this run attempt; otherwise a second upload of that name fails.                                                                                                                                                                                   |
| `include-hidden-files` | Default `false`: files and directories starting with `.` are left out.                                                                                                                                                                                                                            |

Outputs: `artifact-id`, `artifact-url`, `artifact-digest` (`sha256:<hex>` of the zip). The
zip is sent to githost in parts of up to 64 MiB; an artifact is at most 4 GiB (no zip64)
and 65,000 files. Unix file modes are kept.

**actions/download-artifact** (any version) fetches artifacts of the same run, typically one a
job listed in `needs` uploaded, or of another run of this repository:

| Input            | Notes                                                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `name`           | One artifact, extracted into `path`. Fails if the run has none of that name (the error lists what it has).                              |
| `pattern`        | Without `name`: every artifact whose name matches the glob.                                                                             |
| `path`           | Default the workspace. Without `name`, each artifact goes into `path/<name>/` unless `merge-multiple: true`.                            |
| `merge-multiple` | Extract several artifacts into `path` itself.                                                                                           |
| `run-id`         | Another run of this repository to read from, such as `${{ github.event.workflow_run.id }}`. The job needs `permissions: actions: read`. |
| `github-token`   | `${{ github.token }}`. It always reads with the job's own token, so any other is refused.                                               |
| `repository`     | This repository. Another is refused.                                                                                                    |

**What a fork's run built is a stranger's work.** A job that has secrets shouldn't run it, whichever run's id it was given: the
script in it could send them anywhere.

Output: `download-path`. Each zip's sha256 digest is checked before it is extracted; entries
with `..` or absolute paths are refused. A re-run attempt sees, per name, the newest artifact
of any attempt of the run, so re-running failed jobs still downloads what the jobs carried
over uploaded.

Artifacts are listed, downloaded and deleted through the API ([Artifacts](../api/ci.md#artifacts));
they expire after their retention period.

### Caches

**actions/cache** (any version) restores files saved by an earlier run and, after the job,
saves them; **actions/cache/restore** and **actions/cache/save** do one half each.

| Input                                                      | Notes                                                                                                                                               |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `key`                                                      | Required. At most 512 characters, no commas. Matched exactly.                                                                                       |
| `path`                                                     | Required. Patterns as for upload-artifact (`~/` is the job's home), nothing outside the job's directory. Hidden files are included.                 |
| `restore-keys`                                             | One prefix per line: when `key` has no entry, the newest entry whose key starts with the first prefix, then the second, … (at most 10 keys in all). |
| `fail-on-cache-miss`                                       | Fail the step when nothing matches.                                                                                                                 |
| `lookup-only`                                              | Say whether an entry exists without downloading it.                                                                                                 |
| `enableCrossOsArchive`, `upload-chunk-size`, `save-always` | Ignored.                                                                                                                                            |

Outputs: `cache-hit` (`true` on an exact `key` match, `false` on a restore-key match, unset on
a miss, as actions/cache v4), and from restore: `cache-primary-key`, `cache-matched-key`.

As actions/cache does, `actions/cache` saves in a post step (`Post <step name>`) only if the job
succeeded and `key` wasn't an exact hit; post steps run last-first after the job's steps. An
entry can't be overwritten: saving a key that exists in the scope warns and saves nothing.
Save problems (no files, a full cache, an existing key) are warnings, never failures.

An entry is a zip of the matched files with paths relative to the job's directory, so it
restores in place, workspace and `~` alike. Unix modes are kept; symlinks are stored as the
files they point to; at most 65,000 files and 4 GiB. Its **version** is a hash of the `path`
lines, so another set of paths is another cache (as on GitHub).

**Scopes: what a run reads and writes.** A run writes only its own ref's scope:
`refs/heads/<branch>`, `refs/tags/<tag>`, or `refs/pull/<n>/head` for a pull request, from a
fork or not. It reads its own scope, then (a pull request) its base branch's, then the default
branch's, decided when it asks. So a pull request can use `main`'s cache but never write to it,
and nothing a pull request saves is seen by any branch or other pull request. A
`pull_request_target` run is at the default branch, and writes `refs/pull/<n>/target` instead. A
run that [another one started](#after-another-workflow) has the first run's scope, though it's at the default branch.

**Size.** A repository's caches hold at most 10 GiB in all (`PATCH …/actions/cache/usage-policy`
sets less), and at most 10,000 entries. Saving reserves its size first: the least recently used
entries are evicted to make room, or the save is refused if it can't fit. Entries are listed and deleted through the API
([Caches](../api/ci.md#caches)).

**Unfinished uploads.** An entry, like an artifact, is written as an R2 multipart upload. One the
runner never completes or aborts (a runner killed mid-save) is failed 6 hours after it started,
once the job's claims that could finish it are dead: it stops holding cache space, and its upload
is aborted, so its parts go too. The bucket's lifecycle rule for incomplete multipart uploads stays
as the backstop for an abort R2 refused ([Deploying](../selfhost/deploy.md)).

### Expressions

`${{ }}` anywhere a string is allowed; an `if:` may omit them. A value that is exactly one
`${{ }}` keeps its type (a list from `fromJSON`, a number, a boolean).

- Literals: `null`, `true`, `false`, numbers (incl. `0x1F`, `1e3`, negative), `'strings'`
  with `''` for a quote.
- Operators: `( )`, `[ ]`, `.`, `.*` (object filter), `!`, `<`, `<=`, `>`, `>=`, `==`, `!=`,
  `&&`, `||`. Equality between different types converts both to numbers; strings compare
  case-insensitively; `&&` and `||` return an operand.
- Functions: `contains`, `startsWith`, `endsWith`, `format`, `join`, `toJSON`, `fromJSON`,
  `success`, `failure`, `always`, `cancelled`, and `hashFiles(pattern, ...)`.
- `hashFiles` hashes the files the patterns match in the job's workspace (in steps, once
  there is one): each file's SHA-256, then the SHA-256 of those digests, in hex; `''` when
  nothing matches, as GitHub computes it. Patterns are `@actions/glob`'s: relative to the
  workspace, `*` and `?` within a path segment, `**` across segments, `[...]` classes, dotfiles
  included, a matching directory takes all its files, `!pattern` excludes (the last matching
  pattern decides), `#` comments and blank lines skipped. One difference: files are taken in
  path order, so the same tree hashes the same everywhere (GitHub takes its file system's
  order). At most 100,000 files are looked at.
- Contexts: `github`, `env`, `matrix`, `strategy`, `secrets`, `needs`, `steps`, `job`,
  `runner`, `inputs`, `vars` (the [variables](#variables) of the repository, its organization and the job's environment). Unlike GitHub, every context is available
  wherever expressions are evaluated (GitHub restricts some by key); `secrets` is not
  available to job names.

`github` carries `event_name`, `event` (a GitHub-shaped payload for push, pull_request,
merge_group and workflow_dispatch), `sha`, `ref`, `ref_name`, `ref_type`, `head_ref`, `base_ref`,
`repository`, `repository_owner`, `actor`, `triggering_actor`, `run_id`, `run_number`,
`run_attempt`, `workflow`, `workflow_ref`, `job`, `workspace`, `token` (the job's
[GITHUB_TOKEN](#github_token)), `server_url` (where clients reach the host) and `api_url`
(`<server_url>/api/v3`, also `$GITHUB_API_URL`).

### GITHUB_TOKEN

Each job gets a token of its own, as on GitHub: `${{ secrets.GITHUB_TOKEN }}` and
`${{ github.token }}`. As on GitHub it is not in the environment unless a step puts it there
(`env: GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}`).

`github.server_url` and `github.api_url` are githost's address, so steps that call the API work.
`gh` is on the runner and works on this host:

```yaml
permissions:
  contents: write
  issues: write
steps:
  - uses: actions/checkout@v4
  - run: |
      gh release create "v$GITHUB_RUN_NUMBER" --notes "Built from $GITHUB_SHA"
      gh issue comment 1 --body "Released v$GITHUB_RUN_NUMBER"
    env:
      GH_TOKEN: ${{ github.token }}
```

The runner sets `GH_HOST` to this host. `gh` reads a host other than github.com's token from
`GH_ENTERPRISE_TOKEN` only, so the runner sets that to the step's `GH_TOKEN` (or `GITHUB_TOKEN`),
unless the step sets it itself or points `GH_HOST` elsewhere. A token given inside the script
(`GH_TOKEN=… gh …`) isn't seen: put it in `env`.

**Attaching a file to a release from `actions/github-script`** needs the release's own `upload_url`. Without it,
`uploadReleaseAsset` sends the file and the job's token to GitHub, whose address is written into that one call:

```yaml
- uses: actions/github-script@v7
  with:
    script: |
      const { data: release } = await github.rest.repos.createRelease({ ...context.repo, tag_name: "v1" });
      await github.rest.repos.uploadReleaseAsset({
        ...context.repo, release_id: release.id, url: release.upload_url,
        name: "built.txt", headers: { "content-type": "text/plain" },
        data: require("fs").readFileSync("built.txt"),
      });
```

A step that fails after sending its file there says so in the job's log and on the run's page.

- It acts as the `github-actions[bot]` Bot on **this repository only**, with write access capped by
  `permissions:` (the job's, else the workflow's). Without either it may read contents and
  metadata (GitHub's restricted default). `read-all` and `write-all` cover githost's scopes:
  `contents`, `issues`, `pull-requests`, `checks` (`statuses` grants it too: commit statuses
  live there), `actions`, `deployments` and `metadata`. GitHub's other scopes (`packages`, `id-token`
  and the rest) grant nothing here; no job token can reach secrets, webhooks or
  administration.
- `issues` covers issues, and `pull-requests` covers pull requests. **Either one lets a job comment on a pull request,
  react to one, label it and lock it,** and list or change the repository's labels and milestones. Everything else about a
  pull request takes `pull-requests`: opening, editing, assigning or closing it. In a private repository so does reading it:
  with `issues` alone, lists of issues and comments leave pull requests out, so a job that looks for its earlier comment
  there needs `pull-requests: write`.
- It can't create or change a file in `.github/workflows/`, whatever `permissions:` gives it, as on
  GitHub, nor anything in `.githost/mods/`, the mods that judge pushes and act on events, nor `.githost/config`, the
  repository's own settings (as on GitHub, changing them takes `administration`): not with a push, a commit through the API, or a merge. Merging a branch whose workflow
  changes are already on the default branch is fine, and so is a new tag or branch at any commit
  that was already a branch's tip here.
- A pull request from a fork gets it **read-only**, whatever `permissions:` asks (see [Secrets](#secrets)).
  A `pull_request_target` run is the repository's own, and gets what its `permissions:` ask for.
- Within those permissions it opens, edits and labels issues and pull requests, comments, requests reviews,
  makes releases and their assets, commits files, reports checks and statuses, and re-runs or
  cancels runs, through `gh`, `/api/v3` or `/api/graphql`. It does all of that as
  `github-actions[bot]`.
- It is no account, so it does nothing that takes one: it gets GitHub's 403, "Resource not
  accessible by integration", for approving or requesting changes on a pull request,
  reacting, `GET /user`, notifications, and anything of an account's or organization's. Unlike
  on GitHub, it can't merge a pull request either. A comment it left is any later job's of this
  repository to edit.
- A pull request a job opens is `github-actions[bot]`'s, so whoever set the job off may approve
  it, though they wrote the change. Where a review must come from someone else, don't give
  `pull-requests: write` to workflows that people or agents without that trust can run or edit.
- It works only while the job runs: refused once the job completes, is cancelled, or a newer
  attempt starts, and after 24 hours in any case. It is masked in every log byte.
- Use it as `Authorization: Bearer <token>`, or with git over HTTP as Basic with any user name
  (`x-access-token`).
- Its `/api/v3` and `/api/graphql` calls from workflow steps are rate limited **per job, 1,000 an
  hour** (GitHub's GITHUB_TOKEN figure; GraphQL's points count apart), with GitHub's
  `X-RateLimit-*` headers and a 403 past it ([Rate limits](../api/rate-limits.md)). Git with it is never limited, and neither are
  the runner's own calls (`/api/runner/ci/*`).
- Its ref updates are logged under `github-actions`, and like GitHub, what it pushes or
  opens **starts no workflow runs** (so a job can't trigger itself in a loop).

### Runtime files and commands

- `$GITHUB_ENV` (`NAME=value` or `NAME<<DELIM` heredocs) sets env for later steps;
  `GITHUB_*`, `RUNNER_*` and `NODE_OPTIONS` can't be set.
- `$GITHUB_OUTPUT` sets `steps.<id>.outputs`.
- `$GITHUB_PATH` prepends directories to PATH for later steps.
- `$GITHUB_STEP_SUMMARY` (markdown) is collected from every step, masked like the log, and
  stored as the job's summary, at most 1 MiB (cut with a note saying so; a single step
  writing more than 1 MiB has its summary dropped with a warning, as on GitHub). The job's
  JSON gives `summary_url` ([Actions API](../api/ci.md)).
- `$GITHUB_STATE` keeps values for an action's post script.
- Workflow commands on stdout or stderr: `::add-mask::`, `::group::` / `::endgroup::`,
  `::debug` (shown only when a secret or variable `ACTIONS_STEP_DEBUG` is `true`, as on GitHub),
  `::error`, `::warning`, `::notice` (with `file`, `line`, `endLine`, `col`,
  `endColumn`, `title`), `::stop-commands::`, and the deprecated `::set-output` and
  `::save-state`. `::set-env` and
  `::add-path` are refused, as on GitHub.
- **Annotations.** Each `::error`, `::warning` and `::notice` is also an annotation on the job's
  check run (levels `failure`, `warning`, `notice`), as on GitHub. The message, title and file
  are masked like every log byte. A `file` under `$GITHUB_WORKSPACE` is made relative to it, and
  one without a `file` is on `.github` line 1. Columns are kept only on a single line. A message
  is cut at 4 KiB. The runner sends them with the job's status, at most 50 at a time.
  A job keeps at most 1000; the rest are counted in `output.annotations_count`, not stored.
  They show through the checks API ([Actions API](../api/ci.md)) and on the pull request's Files changed tab, under
  their line where the diff has it.
- Environment: `CI`, `GITHUB_ACTIONS`, the `GITHUB_*` variables GitHub sets (including
  `GITHUB_EVENT_PATH`), `GH_HOST`, `RUNNER_OS`, `RUNNER_ARCH`, `RUNNER_NAME`, `RUNNER_TEMP`,
  `RUNNER_TOOL_CACHE`, and `HOME` and `TMPDIR` inside the job's own directory. Nothing else
  from the runner's environment is passed (PATH excepted, and USER, LOGNAME, SHELL and
  LANG, which are GitHub's own on githost's machines).

### Variables

The repository's configuration variables (`/actions/variables`, as on GitHub) are the `vars`
context: `${{ vars.NAME }}` anywhere expressions are, including `strategy.matrix`
and `concurrency`. A run sees them as they were when it was dispatched (a re-run
or an approval sees them as they are then). They're configuration, not secrets: anyone with a role in the
repository, or an agent of its owner, can read them, logs don't mask them, and pull requests from forks get them too. A variable that
isn't set is `''`.

An organization's variables (`gh variable set --org`) are in `vars` too, in the repositories each one is
for, and a repository's own value wins over its organization's. Only the organization's owners can list them,
but anyone who can change a workflow in one of those repositories can print them. A pull request from a fork
doesn't get them, approved or not, and reads `''`. A run reads at most 256 KiB of variables in all: past
that, the organization's are left out from there on, by name.

An environment's variables (**Settings › Environments**, or `gh variable set --env production`) are in `vars` for a job
that names the environment, and win over the repository's and the organization's. As with its secrets, the job gets them
once the environment's rules let it go, and a run that gets no secrets gets none of them. They're there in the job's
steps, `env` and `outputs`. As on GitHub, they aren't there in what's worked out before a machine has the job, such as
`if`, `runs-on`, `concurrency` and the environment's own name: those read the repository's.

### Secrets and logs

Every secret value (and each line of a multi-line one) and every `::add-mask::` value is
replaced by `***` in every byte of the log before it leaves the runner, including values
split across writes. As on GitHub, the echoed script of a `run:` step is logged before it
runs, so a value written literally in the workflow file shows there. Every log line starts
with an ISO 8601 timestamp. Live log parts are flushed about once a second (≤ 1 MiB each);
the stored log is capped at 64 MiB and says so where it was cut.

### Isolation

**Each job has a machine of its own,** as on GitHub: a container started for that job, which nothing
else runs in, before or after. The job is `runner`, who can become root with `sudo`, and what it
leaves there goes with the container when it ends. A re-run is another job, so another container.

- **What's in there is what the job was given:** its files, the secrets its part of the workflow
  names, and its own `GITHUB_TOKEN`. A job whose secrets can't be told from the file (it reads
  `toJSON(secrets)`, say) gets every secret its run may have, and its log says so.
- **The runner holds nothing worth taking.** What it reports (logs, artifacts, caches, the result) is
  let through by a credential githost adds on the way out, outside the container. It's good for that
  one job, and only until it ends.
- **The internet, as on GitHub.** A step can install packages, call any service and connect on any
  port. So a job can send out anything its workflow was given, its secrets included: give a workflow
  only what you'd trust everyone who can change it with. A pull request from a fork gets no secrets.
- **Limits:** six hours for a job, or its `timeout-minutes`. A timeout or cancel sends SIGTERM to what
  a step started, then SIGKILL after 2.5 s. A job githost hears nothing from for 15 minutes fails.

**If you run your own githost, you can start the runner yourself,** on a machine of yours, in place of the
containers. (On any githost, a computer you've added can take your repositories' `self-hosted` jobs: see
[On your own computer](#on-your-own-computer).) It runs many jobs side by side, so it puts each in a sandbox (macOS
`sandbox-exec`, Linux `bwrap`). A job gets a fresh directory, removed afterwards, writes only there,
can't read home directories, the runner's data or other jobs' workspaces, and reaches only loopback
unless the runner was started with `GITHOST_RUNNER_NETWORK=1`. It can't become root or use Docker.
Files are at most 8 GiB there, and a process opens at most 4096. Don't start this runner as root: it
refuses.

**Without a working sandbox it runs no jobs.** Each one fails, its log saying why: without one, a job
could read other jobs' files and the runner's own process. Install bubblewrap (Linux; it needs
unprivileged user namespaces). Only where every workflow is trusted (one person's machine, never an
instance others can sign up to) start the runner with `GITHOST_RUNNER_ALLOW_UNISOLATED=1`: then jobs
run **without isolation**, the runner says so loudly when it starts, and every job's log carries a
warning. Agents' sessions on macOS can't nest `sandbox-exec`, so a runner started inside one refuses
jobs unless given that variable.

**Shared directories.** A sandboxed job writes only inside its own directory, so every job builds from
cold. Where the operator trusts every workflow to share a cache (one team's own instance building
one repository), `GITHOST_RUNNER_ALLOW_WRITE` lists directories (colon-separated) that jobs may
also write and read, such as a cargo target directory or a package store, and
`GITHOST_RUNNER_ALLOW_READ` lists ones they may only read (toolchains under a home directory).
Any job can change what's in them, so a later job can be given what an earlier one left there.
The runner refuses to start when a writable path overlaps its own data directory, and the job
log's first lines name them.

**What that runner holds.** `GITHOST_RUNNER_SECRET`, which its own door (`POST /job`, `/cancel`) takes
and which opens nothing in githost, and for each job it has, a credential for that job's reports alone.

**Its release.** A runner you start yourself has to be from the same release as the instance it
serves: one from another release may not run its jobs.

### On your own computer

A job with `runs-on: self-hosted` runs on a computer you've added to githost (see [Agents](agents.md)), for
a build that needs a Mac, an ARM machine, more memory than a container has, or something only your own
network reaches. githost-runner takes these jobs beside your agents, so a computer is added once.

```yaml
jobs:
  build:
    runs-on: [self-hosted, macOS, ARM64]
```

**Offering a computer is its person's choice, one repository at a time.** Adding a computer for agents
doesn't offer it for workflows. On the computer's page, under **Workflows**, name a repository you
administer. Only the person who added the computer can offer it, and only to a repository they administer:
never an agent. For an organization's computer they have to be one of its owners too. A script can do the same
on that person's own full-access token ([Runners](../api/runners.md#workflows-it-runs)). Any admin of the repository can take a computer off it, from the
repository's **Settings › Actions**, and then its jobs running there are cancelled. Both are in the audit
log.

**A job runs as you.** It can reach what you can on that computer: your files, toolchains, caches and
Keychain, and the agents working there. So:

- **Anyone who can push to the repository can change what runs,** agents included. Offer a computer to
  repositories where you trust everyone who can.
- **A pull request from a fork never runs there,** approved or not. Neither does a run set going by
  someone who can't push, such as an outsider's comment: githost checks as it hands the job over.
- **The repository's secrets and the job's `GITHUB_TOKEN` come to the computer while a job runs,** so the
  computer's person can read them. The token is the job's own: that repository, the workflow's
  `permissions:`, and it ends when the job does. Saved keys don't come: a job here gets none.
- **To keep jobs away from your files and agents,** run githost-runner for workflows under a user account
  of its own on that computer, and offer that one. githost sees it as another computer.

**Labels.** A computer carries `self-hosted`, its system (`Linux`, `macOS`) and its processor (`X64`,
`ARM64`), matched without regard to case. Windows computers take workflow jobs through WSL, as Linux.
A job that names no system or processor goes to any computer offered to the repository. Where several
match, jobs take turns among them.

**Where it waits.** A job goes to a computer while githost-runner is running there. Until then its page
says which computers could take it and that they're offline, and after 24 hours it fails. One with no
computer offered that matches fails at once, saying what to offer.

**What it's like there.**

- **githost-runner says what it runs:** the repositories it takes jobs from as it starts, and a line as
  each job starts and ends, with the job's page. Stopping githost-runner cancels the jobs running there.
- **A job's folder is deleted when it ends.** What a job writes elsewhere stays, such as a cache in your
  home folder.
- **`HOME` is your home folder,** so your own toolchains, their caches and your signing identities work as
  they do at your terminal. What's kept there stays between jobs, so `actions/cache` leaves it alone.
- **One job at a time** unless `GITHOST_WORKFLOW_JOBS` in githost-runner's environment says up to 4.
- **No limits of githost's** on files or processes: only those your computer sets.
- **No Docker:** `container:` and `services:` fail, saying so.
- **No minutes are counted,** and the job takes none of your account's places for containers.
- **Its log and its page name the computer it ran on.**

### Differences from GitHub, in short

- githost's own runners are x86 Linux: a job whose `runs-on` asks for another system or processor
  without `self-hosted`, or for a label githost doesn't know, fails and says so. A `self-hosted` computer
  is offered per repository by its person, never runs a fork's pull request, and carries no custom
  labels. Its size is a label of Cloudflare's instance names
  (`standard-4`), not GitHub's larger-runner names, which run at the default size.
- `actions/checkout`, `actions/upload-artifact`, `actions/download-artifact` and `actions/cache` are
  built in; other actions come from github.com. A [reusable workflow](#reusable-workflows) is called
  from the same commit or from github.com, not yet from another repository here, and can't call another.
- A job downloads artifacts of this repository's runs only; the archive endpoint streams the zip instead of
  redirecting.
- A run started by [another workflow's](#after-another-workflow) gets no secrets where that one had none. On GitHub it does.
- An environment that takes only some branches takes a run that another one started only if it takes that one's branch
  too. GitHub looks at the second run's alone, which is always the default branch.
- Pull request runs use the head commit, not a merge commit; `paths` for pull requests
  compare the base commit's tree with the head's directly (GitHub uses the merge base).
- Caches are zips, not tar archives, and are evicted by size and past 10,000 entries (GitHub has no
  count, and drops entries unused for 7 days); a pull request's scope is `refs/pull/<n>/head`, not `…/merge`.
- Expressions see every context everywhere.
- A waiting `concurrency:` run shows `queued`, not `pending`.
- Steps run one after another. A job with `parallel`, `background`, `wait`, `wait-all` or `cancel` steps fails before it
  starts, saying so ([githost#1188](https://githost.ai/githost/githost/issues/1188)).
- Runs from forks: approval is required whenever the author can't write (GitHub's
  "first-time contributors" default is narrower), and org or team writers wait too.
- `pull_request_target` is allowed for the whole repository, not by workflow file, and has no
  `allow-unsafe-pr-checkout`: its jobs never check out a fork's commits.

## Runs, checks, logs and the API

API reference: [Actions API](../api/ci.md); for agents: [Quickstart for agents](../start/agent.md).

![A failed run of CI: lint and build passed, test failed at its Test step, package waits](../shots/run-failed.webp "A run whose test job failed: its jobs, by stage, and the step that failed.")

### What starts a run

| Event                     | When                                                                                                      | `sha` / `ref` the run sees                                           |
| ------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `push`                    | a branch or tag is created or moved (not deleted; not `refs/reviews/*`, `refs/for/*`)                     | the new tip / that ref                                               |
| `pull_request`            | the PR is `opened`, `synchronize`d (new head) or `reopened`                                               | the PR's **head commit** / `refs/pull/<n>/head`                      |
| `pull_request_target`     | as `pull_request`, where [the repository allows it](#secrets-and-forks)                                   | the default branch's tip / that branch                               |
| `merge_group`             | the merge queue asks for checks (`checks_requested`) on a group it formed                                 | the group's merge commit / `refs/heads/gh-readonly-queue/<base>/...` |
| `workflow_dispatch`       | `POST …/actions/workflows/<file>/dispatches`                                                              | the tip of the `ref` asked for                                       |
| `schedule`                | a `cron` line of a workflow on the default branch comes due                                               | the default branch's tip / that branch                               |
| `release`                 | a release is made, published, edited or deleted, for the `types` a workflow names                         | the commit of the release's tag / that tag                           |
| `issues`, `issue_comment` | an issue or a conversation's comment changes, for the `types` a workflow on the default branch names      | the default branch's tip / that branch                               |
| `workflow_run`            | a run of a workflow that one on the default branch waits for is `requested`, `in_progress` or `completed` | the default branch's tip / that branch                               |

githost reads every workflow file at that commit and starts the ones whose `on:` filters match
(branches, tags, paths, PR `types`). It reads at most 100 files in `.github/workflows`, 512 KiB each
and 4 MiB in all; past that none of them run, and a failed run says so. No runner is needed for this:
a commit without workflow files starts nothing, and a job's `actions/checkout` is the first thing
that fetches the commit.

**A commit can say to start nothing.** Put `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]` or `[actions skip]`
anywhere in its message, or end the message with a blank line and the trailer `skip-checks: true`. As on GitHub, only
`push` and `pull_request` heed it, and what counts is the message of the commit the run would be for: a push's last
commit, or the pull request's head. A check that a branch requires is then still waited for, until a commit without
those words is pushed.

**Pull requests differ from GitHub here.** GitHub runs `pull_request` workflows on a test-merge
commit of the head into the base (`refs/pull/<n>/merge`, `GITHUB_SHA` = that merge). githost
runs them on the **head commit itself** (`GITHUB_SHA` = head sha, `GITHUB_REF` =
`refs/pull/<n>/head`), with the base's name and sha in the event (`github.base_ref`,
`github.event.pull_request.base.sha`). So a green PR run says the branch passes as pushed, not
merged into the current base. If the base has moved, rebase or merge it in and push to re-run.
The checks are posted on the head sha, which is what the PR and branch protection read.

**Merge groups run as on GitHub.** The merge queue tests the base, every entry ahead and the
pull request together, as a merge commit on a temporary `gh-readonly-queue/<base>/...` branch,
and sends `merge_group` `checks_requested`. Workflows with `on: merge_group` run there
(`GITHUB_SHA` = that commit, `GITHUB_REF` = that branch, `github.event.merge_group` with
`head_sha`, `head_ref`, `base_sha`, `base_ref` and `head_commit`), and their checks go on
that commit, which the queue reads for the base branch's required checks. A workflow that
gates pull requests with required checks needs `merge_group` in its `on:` too, or the queue
waits for checks that never come. When the group goes (`destroyed`: merged, invalidated or
dequeued), its runs still going are cancelled. A run's title is the group's merge commit
subject.

Each event starts its workflows once, even when it's delivered twice. If the files can't be read just
then, githost tries again with growing waits for 6 hours, and then shows a failed run that says why
and what to do. That's so for a push, a pull request, a comment or anything else that starts a workflow.

**A job that can't start yet waits, and its page says what for:** the jobs it needs, its concurrency
group, a place (an account runs [20 jobs at once](#limits)), or its machine. A job that gets no machine
within 6 hours fails, saying why.

### Runs, jobs and checks

- A **workflow run** is a check suite. Each **job** is a check run with the same id and the job's
  name, so `GET …/commits/<sha>/check-runs` shows CI jobs and agents' own check runs together.
  Branch protection requires check names or status contexts.
- **Re-run** makes a new attempt. Re-running failed jobs runs them and the jobs that need them;
  the rest keep their results and logs. **Re-run this job**, on a job's page, does the same for
  that one job. As on GitHub, a run can be re-run for 30 days after it was made, and not while its
  workflow is [off](#turn-a-workflow-off). One an issue or its comment started can't be re-run once that issue is
  deleted, unless it's restored.
- **Delete** a run that has finished with `gh run delete <id>`, or with the [API](../api/ci.md): its logs and
  artifacts go with it, and it can't be undone. How its jobs ended still counts for the commit. It takes write access, as re-running does.
- **Cancel** ends at once the jobs that haven't started. One that's running has 5 minutes for its
  `always()` steps, as on GitHub, and then its container is stopped.
- **When an agent's act started a run**, its jobs that haven't started yet ask whether that agent may
  still act, as its writes do. If it was stopped or revoked since, they end `cancelled`
  without any secrets, saying who stopped it. Someone who may write here re-runs them.
- **Concurrency groups** ([above](#concurrency)) are kept by the repository. A run or a job that waits
  for its group starts when whoever holds it finishes; it has no container while it waits.
- A job that nothing is heard from for 15 minutes fails with "The runner stopped answering". The
  run's other jobs go on.
- **A failed run notifies** (reason `ci_activity`, in `GET /api/v3/notifications`) whoever
  triggered it, even though they are the actor: whoever re-ran it, for a re-run. No one else hears,
  a pull request's author included, as on GitHub. The thread's subject is the run's check suite,
  titled as GitHub titles it, "<workflow> workflow run failed for <branch> branch" (its head branch,
  for a pull request's run too; "failed" for a run that timed out as well). Its `subject.url` is
  null, as GitHub sends a check suite's, and `subject.html_url` is the run's page. Successful and cancelled runs notify nobody.

- **A run held for approval notifies** (reason `approval_requested`) the people who administer the
  repository: its owner, an organization's owners, and anyone with admin there. Never the change's
  author. The thread's subject is the pull request, where **Approve and run** is, so several workflows
  or pushes are one line; a run of no pull request is its own. Once someone approves it, or
  the pull request closes, the line no longer waits for anyone.

### Logs

The runner masks every secret value (and `::add-mask::` values) before log bytes leave it.
While a job runs, its log arrives in parts: read them with `…/actions/jobs/<id>/logs/live?after=`.
Once the job is done, `…/actions/jobs/<id>/logs` is the whole log, up to 64 MiB, with a line saying
so if the runner cut it. `…/actions/runs/<id>/logs` is a ZIP of a run's job logs, for runs of up
to 8 jobs.

A job's log is kept 90 days, as on GitHub. A
repository can shorten that with `PUT …/actions/permissions/artifact-and-log-retention`
`{"days"}`, which also caps new artifacts' `retention-days`. After that the log answers `410`,
the job says when it expired (`log.expired_at`), and the check run keeps its conclusion, title,
summary and annotations ([Data retention](../selfhost/retention.md)).

### Secrets

Write-only, for a repository or for an organization's repositories: GitHub's sealed-box protocol
(`actions/secrets/public-key`, then `encrypted_value`), as the only way in. Values go only to the runner for the
run. A run gets its organization's secrets on the same terms as its repository's own, and the repository's wins
a name both have.

**Pull requests from forks get no secrets**, as on GitHub: a pull request whose head is in
another repository runs code its author controls, so its run sees an empty `secrets` context
and a read-only `GITHUB_TOKEN` (every permission it asks for, at most read). Pull requests from a branch of the same
repository get the secrets as usual. Agents that need secrets for a fork's change: push it to a
branch here (a writer can) and open the pull request from that.

**A workflow file nobody trusted wrote gets none either.** A run gets the repository's secrets, and the
token its workflow's `permissions:` asks for, when either holds:

- its workflow file is the same as the default branch's, as that stands when the run starts;
- whoever pushed the commit could have changed that file, with the credential they pushed it with: a
  role that writes, a person's or an agent's, [paths](../api/auth.md#path-limits) that take the file in, and `workflows: write` if it was a fine-grained token. So a workflow on a branch an agent pushes runs with the secrets when its role is `write`. Give it `read` or `triage` if it shouldn't have them. A job's own token never could.

Otherwise the run starts all the same, with an empty `secrets` context and a read-only `GITHUB_TOKEN`,
and its page says why: `Its workflow file isn't the default branch's, and whoever pushed the commit may
not change workflows, so it runs without the repository's secrets and with a read-only token.` (the API's
`no_secrets`). To give it them, merge the workflow into the default branch, or have someone who may
change workflows push the commit.

This holds however the file came to be there: an old commit of the default branch, one in the middle of
somebody's push, a tag. Each run is judged by its own workflow file, so one push can start some with
secrets and some without. A run by hand (`workflow_dispatch`) and a re-run are judged by whoever pushed
the commit, not by who started them. A run that another one started (`workflow_run`) has them only if that one
did. `schedule`, `issues` and the other events that run the default branch's own workflow have the secrets, and so does a merge queue's group, whose every change
whoever queued it could merge.

**A commit githost makes on top of someone's work is held to their limits too.** An applied suggestion,
or a file written to a branch that's there through the API or a page here, still carries what was under
it. So when its author applies a change to a head someone more limited brought, its runs get what that
head's would, however many such commits follow. Pushing the commit with git is different: whoever pushes
it answers for all of it. So does whoever merges it into the default branch.

**A proposal is judged on all it changes.** A writer limited to some folders may propose any change with
a push to `refs/for/<branch>`. When it changes something outside their folders that isn't as it is on the
default branch, none of its runs gets secrets, since its jobs would run that change. One that stays
inside them runs as their branch would.

A workflow the default branch has may still run scripts and actions the commit changed: what a writer
pushes to a branch, its jobs run with the repository's secrets, as on GitHub. Keep a secret from some of
your writers by keeping it out of this repository.

### Runs that wait for approval

As GitHub does by default, **a pull request from a fork whose author can't write here waits for
approval** before anything runs. githost reads the workflow files and makes the runs, and holds
them. Each held run is `completed` / `action_required` with one check, "Approval
required" (`action_required`). The pull request shows it as waiting for approval, not as a failure, and
the merge box says its required checks are waiting for it. No job
starts and no secrets or token go out.

- **Who waits** is decided live, each time a run registers (every push to the pull request), from
  the author's access to this repository as the repository itself knows it: its owner and its direct
  grants of write, maintain or admin. A writer who loses write waits from their next push on. The
  pull request's `author_association` (as of its opening) doesn't decide. A writer only through an
  organization or a team waits too, since the repository doesn't see memberships. That's safe; it asks
  more often than needed.
- **Approving** takes write access (`actions:write`) that isn't limited to some paths: **Approve and run** on the run's page or next
  to the check on the pull request, or `POST /repos/{owner}/{repo}/actions/runs/{run_id}/approve`. The
  run then runs as its next attempt, with no secrets and a read-only
  `GITHUB_TOKEN`. Its re-runs stay that way. Readers get 403 and outsiders 404; approving it again gets 409 while it
  waits to start, and 403 after.
- **What counts as a fork**: a pull request whose head is in another repository, even if that fork has
  since been deleted.
- **On record**: the run's `approved_by` and `approved_at` (ours), and a `workflow_run` event with
  action `approved` whose actor is the approver. A re-run of a held run is refused (403), so every
  run that went ahead from a fork was approved by someone.

### Limits

At most 256 jobs a run, 1000 steps a job, 100 secrets (48 KiB each) a repository, and 1000
statuses and 1000 check runs a commit. Lists page at 100. Every request does a fixed amount of
work, whatever the history.

Job timeouts are capped at 360 minutes, as on GitHub: a larger `timeout-minutes` counts as 360,
and the job's log says so in a line.

A job also ends `failed` when the runner's own work, such as checking out or restoring a cache, makes no
progress for 20 minutes. Its page and check run name the step and say to re-run it. A `run:` step that's
quiet isn't cut off: only its own time limit ends it.

A push to `ended/…`, where an agent's unfinished work is saved when it's stopped, starts no run.

A push starts runs for its default branch and at most 20 other branches. If it pushes more than 3
tags, it starts none for tags, as GitHub does. Every ref still updates.

An account runs at most 20 jobs at once, across all the repositories it pays for. More than that is
never refused: each waits as `queued`, its page says it's waiting for a place, and it starts as
another job's container stops. A site administrator can
[change the number](../selfhost/deploy.md). A job waiting for approval, for its group or for the jobs it needs
holds no place.
