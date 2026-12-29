---
title: How a workflow runs
description: "For contributors: how an event becomes a run, why each job gets a container of its own, what a job may reach, and every way one can end without finishing."
order: 13
---

# How a workflow runs

Read this before you change `apps/repo/src/ci/`, the engine's job containers or `crates/runner`. [Actions](../using/ci.md) is for people writing workflows, and [the Actions API](../api/ci.md) is GitHub's.

## From an event to a job

1. **The event makes a dispatch,** in the transaction that records it (`ci-dispatch-ops.ts`). It's keyed by the event, so recording one twice runs nothing twice.
2. **`ci/dispatch` plans it.** The paying account's Tenant admits it first, so an account over its minutes starts nothing. The planner then says which workflows the event starts, and those are the runs.
3. **`ci/step` says what goes next,** whenever something of a run changes: a job ended, a concurrency group let it go, it was cancelled. One call gives the planner the jobs as they stand. It answers which are ready, which end without running, and which matrix can be worked out now, and all of that is applied in one transaction (`ci-step-ops.ts`).
4. **`ci/pump` starts jobs, watches them and stops them,** a few at a time (`ci-pump-ops.ts`).
5. **The job's last report** closes its check, gives its place back and queues the next step.

Each is one message on [the repository's queue](queues.md), with a fixed number of calls however many jobs a run has. A job that's waiting holds no container. **Nothing in a step or a pump throws:** a message that throws is held, and holds up everything behind it, so a call that fails is made again later.

## The planner

`crates/workflow` reads workflow files: the YAML, the expressions, the matrices. The engine's Worker runs it as wasm to plan, and the runner links the same crate, so a file can't mean one thing to githost and another to its job. It's a pure function, and no secret's value goes in.

- **Not in a Container,** which would cost a start on every push.
- **Not in the repository's object,** which does one thing at a time, so one hostile file would hold up everything there.
- **Its answer isn't trusted.** The repository holds it to its own limits, caps the permissions, and decides which secrets a run may have.

## One container for each job

A job gets a container that nothing else runs in, before or after. The job may be root there, so **anything in the container is something the job can read.** It's given its own files, its own secrets and its own token, and nothing of githost's.

- **Its reports are trusted by something it never holds.** Each call goes out through the job's object, which adds that job's credential on the way (`apps/engine/src/runner-egress.ts`). The calls open to it are that job's checkout, report, log, artifacts and caches.
- **Secrets are opened as the job is sent,** and never stored or queued in the open. The job's object holds them in memory until the runner has them. If it restarts first, the repository hears no report and sends the job again.
- **A job that's over is always stopped, and never sent again,** whoever said it was over (`apps/engine/src/job-domain.ts`).
- **Places are leased.** An account has a number of places for jobs and as many for awake agent sessions, counted apart so that agents can't leave CI none. The repository renews a place while the job reports, so a container that dies costs the account its place for a while and never for good. Repositories take turns, so one with a large matrix doesn't shut out another (`apps/repo/src/tenant/places/`). An ask reads the same rows however many places are held or wait. How many are held and how many are wanted are kept as counts (`place_counts`), changed with every place and wait. The line ahead is read at most `AHEAD` deep, and one further back waits its turn while those ahead are told. A wait told of a place that doesn't ask within `ANSWER_MS` leaves the line, and rejoins at its back if it asks later. A place that runs out still counts until it's taken out: every ask takes out `LAPSE` first, and the queue takes the rest.

Two rules come from what workflows can do to each other. **An action comes from github.com,** never from a githost repository of the same name, or anyone could register `actions` here and run their code in other people's jobs. **An action's own file sees only the contexts GitHub gives it,** not the workflow's.

## A job on a person's computer

`runs-on: self-hosted` sends a job to a computer somebody added to githost (githost#463). githost-runner
(`crates/githostd`) links this runner's crate, so the job runs the same code as in a Container, and its log
and result read the same.

- **The offer is kept twice, and the computer decides.** The repository keeps the computers offered to it
  (`ci_computers`), so the pump routes with no call out. The computer's RunnerQueue keeps the repositories it
  takes (its `workflows` aspect), and refuses a job for any other. Only whoever added the computer (the page asks auth, `workflowsPost`) and
  administers the repository offers, as a person on their full credential (`ci-computers-ops.ts`), because the
  computer runs what the repository's writers write, and the repository's secrets go to whoever holds the
  computer.
- **Only work set going by someone who can push reaches it,** because a job runs there as the computer's
  person. The pump sends no untrusted run (a fork's, or one that needed approval). `takeOnComputer` asks again
  as the job is handed over: that the offer still stands, and that whoever caused the run, and whoever ran it
  again, can push now (`setGoingByWriters`). It reads the list once more after its last wait, because a
  computer taken off until then has no job here to end. That covers what a fork check doesn't, such as an outsider's
  comment, or their pull request's `pull_request_target`.
- **Whoever offered a computer has to administer the repository each time a job is handed over**
  (`administersHere`). Nothing tells the list when they lose their role or the repository is transferred, and
  their computer would go on being given its code and secrets. If they don't, the computer is taken off and the
  job goes to another.
- **Taking a computer off ends the jobs it has taken, from both ends.** The repository tells them to stop
  (`endJobsOn`), as a person's cancel does, with the reason on each as an annotation. Their runner hears so at
  its next report and ends each cancelled, its log whole; the pump ends one that doesn't, as for any stop.
  Ending them here at once would end their report credential with them, and their log with it. One only sent
  to it goes to another computer. A job told to stop, by this or any cancel, ends cancelled whatever its last
  report says, and keeps no outputs, artifacts or caches, so a computer taken off can't turn a check green.
  The computer's own queue stops them too, because its person may have lost their role at the repository, and
  then the repository refuses to hear them. The queue asks githostd for a report (a `report` frame), githostd
  says which workflow jobs it's `running`, and the answer's `stop_workflows` names those it no longer takes.
- **A computer whose queue refuses is taken off the repository's list, and its jobs there end at once**
  (`computerGone`). That's how a removed or revoked computer leaves every repository without a call to each.
- **A job names the computer it was sent to** (`ranOn`, from its plan's `computer_name`): REST's `runner_name`, with
  `labels` `self-hosted` and the system it asked for as GitHub spells them, and "Ran on" on its page.
- **No places, no minutes, no saved keys.** The places are githost's Containers. A key's stand-in is
  answered only behind a Container's way out.
- **Secrets never wait in a queue.** The pump sends the computer's queue only `{repoId, jobId}`, and only
  while the computer is connected. githostd then calls `POST /api/runner/ci/take` on its own credential.
  The repository checks the job was sent to that computer (`computer_id`), opens its secrets, mints its
  `GITHUB_TOKEN` and its report claims, and counts it heard (`takeOnComputer`).
- **repo signs a computer's job's report claims,** as the engine signs a Container's: whoever hands the job
  to its machine can say which job is calling. Each job's row says which, and `runningJob` refuses the
  other's.
- **A cancel or stop needs nothing new.** The runner stops when a report's answer says `cancel`. githost
  refuses a job's reports and log once it's over, and the runner takes the first refusal (403) as its end:
  it stops the steps and sends nothing more (gateway.rs `over`). In a Container the engine stops the
  machine anyway. On a computer, that refusal is one of the two ways a job whose offer was taken back stops.
- **It runs with `Kind::Person`** (exec.rs): the person's own `HOME`, and no limits of githost's. An empty
  `HOME` hid rustup's toolchain from the first job walked here.
- **A computer that's offline is passed over** and asked again in 30 seconds, with the next computer that
  matches first. The job's `error` says which computers could take it, and its page shows it. Past 24
  hours it fails (GitHub's time, so a laptop closed for the night takes the job in the morning).

## A call of a reusable workflow

A job with `uses:` never runs itself. When its turn comes, the planner puts the called file's jobs in its
place, in the same run (`expand_call` in `crates/workflow/src/plan.rs`), and answers for the call when they
end: `needs.<call>.result` is their worst, and its outputs are worked out from theirs.

- **The run keeps the files it calls,** as they are at its commit or were read elsewhere (`ci_plan_calls`), since the planner holds
  nothing between steps. They go with the run's plan when it ends.
- **A called job runs from its own file.** The runner takes one file and one job id, so it's sent the called
  file, the job's id in it and the call's inputs, and needn't know there was a call.
- **Secrets are renamed on the way.** The planner says which of the caller's a job reads, by the caller's
  names; `calledNames` (`ci-pump-ops.ts`) hands them over by the called file's. What the call doesn't pass
  is never opened.
- **Permissions are the lesser of the two,** the calling job's and the called job's, scope by scope.
- **A run is trusted only if every file it calls is.** `ownFiles` judges each one, or an outsider's pull
  request could leave the calling file alone, change the called one, and read the repository's secrets.
  A file in another repository is the caller's own choice, judged with the file that names it.
- **A workflow on github.com is read by the engine** (`apps/engine/src/called-files.ts`) when the run is
  registered, without a sign-in: the commit from git's `ls-refs`, since GitHub's API allows 60 calls an hour
  that way, then the file at that commit. A redirect is refused, since it means the repository has another
  name now and anyone may take the old one. If github.com doesn't answer, the dispatch is
  tried again, and after five tries only the calling jobs fail, since the event's other runs wait with them.
- **Whose name it is comes first** (`ci-called-ops.ts`). `acme` here and `acme` on github.com may be two
  people, and a workflow can be handed secrets. So a call that names one this repository moved
  from (`repo_past_owners`, and the directory's redirects for moves before that table) or its fork parent's
  owner is refused, never read there. An unrelated account's name here goes to github.com, as an action's does.
- **One of its own owner's repositories is asked for the file** (`ci-lend-ops.ts`, `POST /ci/lend`), at every
  read, with whose the caller is and who can read it. The lender decides, because the person who writes
  the calling line and the one who starts the run may not be allowed to read the file, and its work ends up in the caller's
  logs. It gives the same words whether it won't lend or there's no such repository.
- **A lent branch or tag is judged by who moved it last,** as a push's own files are, since the caller's
  secrets go to whatever it names now. A commit id needs no judging: the caller's author chose what it holds.
- **The run keeps each file's commit** (`ci_runs.called`), for its page, for `referenced_workflows` in REST,
  and so that a re-run of some of its jobs reads the same file.
- **A call that can't be made fails its own job,** saying why, and the rest of the run goes on.

## A run that another one starts

A workflow with `on: workflow_run` runs when another one's run is `requested`, `in_progress` or `completed`
(`ci-follow-ops.ts`). The run that moved queues `ci/trigger`, in the transaction that moved it, only if a workflow of the default
branch waits for that. From there it goes the way of an issue's event.

**It never gets more than the run that started it.** GitHub gives it the repository's secrets and a token that writes,
whoever set the first one going. Its own advice is to be careful, and people have lost secrets that way: a stranger's pull request makes
a file, and the second workflow trusts it. Here the second run is given what the first one had, however many runs on and
however often it's run again.

- **What it takes is written down as it's started** (`takenFrom`): why the first has no secrets, the cache it writes, when and
  by whom it was set going, whether a schedule began it. It goes on the dispatch, and the next run in the row
  takes it from there. Read later, the first run could have been run again by somebody else.
- **A run that never went starts nothing.** One that's held, refused or unreadable has no plan for its attempt, and nothing
  has said yet what it may have.
- **Its cache scope is the first run's** (`cacheRefs`). It's at the default branch, whose cache every branch reads, so
  a pull request could otherwise leave something there through it.
- **An agent's stop reaches it as it reaches the first.** `cutOffAgent` asks whether the agent was stopped since the first run
  was set going, not since this one was. A re-run is its re-runner's from then on.
- **Three in a row at most** (`MAX_DEPTH`), as on GitHub, so two workflows that wait for each other end.
- **An issue's title isn't passed on,** nor anything else a payload has that the first run's own row doesn't.
- **Another run's artifacts** are the job's to download when its token may read Actions (`requireReadable`), which is what the token
  could fetch through REST anyway.

**Nothing calls `moved` yet.** The release before this one would run such a dispatch as the default branch's own, with every
secret, so the release that starts these runs has to come after one that knows what they may have.

What was weighed and with whom is on [#414](https://githost.ai/githost/githost/issues/414).

## Where a job deploys

A job's `environment:` is worked out by the planner as its turn comes, as its concurrency group is, and `ci/step`
records it (`ci-environment-ops.ts`): the environment on the job's own row (`ci_checks`), and a deployment of the
run's commit in the deployments aspect.

- **`putJob` moves the deployment,** in the transaction that moves the job, whoever moved it: its runner, a cancel or
  the pump. So a deployment never says something else than its job does.
- **The address is the runner's to work out,** since only it has the steps' outputs. It comes with the last report, as
  the job's outputs do (`environmentUrl`).
- **A run that isn't trusted records none.** It would be a stranger's word for what's in production, and a success
  marks the real one inactive.

**An open pull request's page reads the deployments of its newest commit** (`site-before.ts` in `apps/web`), so a site that has
to be built can be seen before it's merged. The read asks for a few earlier commits too (`commits`, at most `MAX_COMMITS`),
only to say that the newest isn't online yet. A deployment's address is the word of whoever sent its newest status (`said`), so
the page names them, and not whoever made the deployment. A job's is the workflow's, never the name of whoever ran it again.

**An environment's rules are a gate at the job's turn** (`ci-reviews-ops.ts` `gate`), before its concurrency group, so a
job that waits for someone holds nobody else up and has no machine. It stays `waiting` in its plan, with one row in
`ci_reviews`.

- **The rules are read as they stand when the job goes.** The planner says a waiting job is ready at every step of its
  run, and each time the gate looks again. A change of the rules sets the jobs waiting there back to unapproved and
  steps their runs, in its own transaction. Deleting the environment fails them: the next job to name it makes it
  afresh, and it would ask for nothing.
- **They're read once more as the job leaves for a machine** (`ci-reviews-again.ts`), since it may queue long after it
  met them: behind another deployment in its group, for one of the payer's places, or for a computer that's offline. If
  they've changed, it goes back to wait, gives back what it held, and its reviewers are asked again. Looking then takes
  a few rows of one job. Finding every queued job when a rule changes would have no bound.
- **They hold for a run that isn't trusted too.** It gets no secrets, but its job may run on someone's own computer,
  which can reach things.
- **Who may approve is Repo's to say** (`whyNot`): one of the reviewers, with a role here. An agent counts only if it's
  named itself. A job's token and a mod never do.
- **`protected`, with no protected branch, lets nothing deploy.** GitHub lets everything.
- **An environment's secrets go by the job's own names** (`Deploys.secrets` in the plan), so a reusable workflow's
  caller can't be given one by a name it passes on.
- **Who may change its secrets and variables goes by its rules** (`changeable` in `ci-environment-values.ts`): write
  access where it has none, an administrator's where it has any, whatever the token is for. What a deployment is
  given decides where it goes, so it's kept by whoever keeps the rules. It's asked in the write's own transaction,
  since the rules can change while a secret is sealed. Each change is in the audit log, without the value.
- **The run is `waiting`** while none of its jobs runs and one waits here, as on GitHub, and no event says so.

## A fork's pull request

When its author can't write here, its run waits until someone who can approves it: never the author, nor an agent of theirs. Those who administer the repository are told, up to 20 and never an agent, and they're kept on the run, so that the approval clears the line for the same people. Closing the pull request clears it too.

A fork's commit isn't in the base repository, so each read of it for the run borrows the fork's packs for that one read. A `pull_request_target` run borrows nothing for its checkout, so it can't reach the fork's code (`ci-checkout.ts`).

## How a job ends without finishing

Each says why on the check run.

| What happened                                      | How it's noticed                                                                       | Cause           |
| -------------------------------------------------- | -------------------------------------------------------------------------------------- | --------------- |
| The runner is alive and its work makes no progress | The runner's own pulse is silent for 20 minutes (`GITHOST_RUNNER_STUCK_SECS`)          | `machine-stuck` |
| The container ended first                          | Its object reports it at once, with the exit code. On 137 it suggests a larger machine | `machine-lost`  |
| Nothing is heard at all                            | The repository has had no report for 15 minutes (`SILENT_MS`)                          | `machine-lost`  |

**An end is said until it's heard.** While githost can't take a job's log or its end, the runner goes on sending them for up to 14 minutes in all, so a job that passed isn't recorded as lost because githost was away for a moment. The object does the same for a container's end, for 15 minutes, by which time the repository has given up on the job itself. Each stops at once when githost refuses: the job is over.

**The pulse beats as bytes move, not only as steps end.** Otherwise a long checkout or a slow cache download would count as stuck, since neither reports while it works. If you add work the runner does itself, have it beat the pulse. `tests/system/stuck-job.test.ts` stalls a checkout to check this.

**A deploy doesn't stop a job.** Cloudflare's rollouts replace instances only under its default scheduling policy, and githost's Containers use `durable-object` (`config/worker-config.ts`).

## A runner without a container

In development and tests the same runner runs as a native process and takes many jobs, so it puts each in an operating-system sandbox (`sandbox-exec` on macOS, `bwrap` on Linux). Where neither works, it runs no jobs and their logs say why, because a job could otherwise read the others' files. `sandbox-exec` can't be nested, so a runner started inside another macOS sandbox has none.

`GITHOST_RUNNER_ALLOW_UNISOLATED=1` runs them anyway, for a machine where every workflow is trusted. Such a job can do whatever the runner's user can. The head of `crates/runner/src/exec.rs` says what still holds.

## Logs, artifacts and caches

- **A log is stored whole when the job ends,** and read a range at a time. Until then it's kept in parts, which is also what's shown for a job whose runner died.
- **An artifact is one object in R2,** not one for each part, because GitHub's download is one ZIP and reading parts would make the calls grow with its size.
- **The bytes go between the runner and R2 through the repository's Worker,** never through the repository's object, which decides and keeps the rows. `ci-service.ts`, `ci-artifacts-service.ts` and `ci-cache-service.ts` list the routes and what each costs.
- **They're stored under `ci/`,** apart from `packs/`, so the clean-up that deletes packs can't reach them.

## Before you change it

- **Write the state before the call that makes it true elsewhere.** The runner once took a job and asked for its files before the repository had recorded sending it, and got a 404 it treats as final, so whether a job ran depended on timing.
- **Show a run as soon as it exists.** An empty list looks like broken CI.
- **An island on a page can't use `/api/v3`,** which takes only a token, and a browser has a cookie. A live log once never updated for that reason, with no error.
- **A new call in a pump has to fit the alarm's budget,** or the queue never runs it: `apps/repo/test/alarms.test.ts`.
