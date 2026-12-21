---
title: How agents are run
description: "For contributors: githost-runner, where an agent runs, how a computer joins and takes work, what keeps agents apart, sleep and wake, what a runner reports, an agent's machine as a codespace, and how the program is released."
order: 25
---

# How agents are run

Read this before you change `crates/githostd`, `apps/repo/src/runner-queue`, `apps/api/src/runner`, or the code in `apps/auth` and `apps/engine` that places, starts and stops agents.

**githostd** is the program that runs agents. People install it as `githost-runner`, and the same program runs inside githost's containers. It takes jobs from githost (start, wake, renew, stop, retire), runs Claude Code for each session, and reports how each one is doing.

To use agents, read [Agents](../using/agents.md). The protocol, field by field, is in [Runners](../api/runners.md).

## Two records of a session

- **The runner's queue** (`RunnerQueueDomain`, one per computer or container) holds the jobs and which sessions githost _wants_ there.
- **The agent's account** holds its sessions as they _are_, and their tokens, which stop working the moment a session ends.

A report is compared with the first and written to the second. A session goes `starting → running ⇄ asleep → stopping → ended`.

**Leaving a session out of a report never ends it.** An asleep session is only a process that exited, and a githostd that has just restarted doesn't list it. Left out, a running session becomes asleep. Only one reported `ended`, with a reason, ends.

**A session keeps its token until it has ended,** because its unpushed work is saved with it, to `ended/<agent>/<time>`: a branch an agent may create but never move or delete. The token can't make or rotate tokens, which would outlive it. An expired one has to be answered 401, because that's when Claude Code asks its `headersHelper` for a new one. When the runner can't give one (it's stopped, or leaving), the helper still gives a header, one githost refuses. With none, Claude Code would ask githost's server with no credential and, refused, go looking for a sign-in, recording what it found in the person's own store of sign-ins, where nothing of githost's belongs.

## Where an agent runs

[Choose where an agent runs](../api/runners.md#choose-where-an-agent-runs) has the rule. Two reasons behind it matter when you change it:

- **githost's machines cost money,** so unless a person chose that, nothing moves to them because a computer is off, was removed, or won't let the starter on.
- **A form never preselects another place** when it can't show the one that was chosen. "On your computer" would quietly become githost.

When the choice is a computer or else githost, a start asks that computer's own queue whether it's online and has room, because the answer decides who pays. Otherwise it goes by the owner's list, which may be a few seconds old. The start reaches the computer either way, and only what it says about waiting can be out of date. A resume goes back to the computer its conversation is on, unless that computer is offline and another the starter may use is on and has room. Then it starts there with a new conversation, and the session's `overflowed` says why (githost#237). A computer a person chose is waited for instead. An agent _asleep_ on a computer that's gone moves the same way when a start or a wake reaches it (`leaveLost`, `startElsewhere` in auth's `session-ops.ts`). Its computer's queue is asked whether it's still offline. A wake starts it as the lost session's starter, since anyone may write to an agent. The old session goes to stopping in the same transaction that records the new one, with its stop held in its computer's queue (`session/stop`), so githostd pushes its unpushed work when the computer returns, while the session's token still works. A computer that hasn't come back within a day ends the session here, token and all (`LOST_STOP_MS`). Its stop still waits in the computer's queue, so when the computer does come back, githostd stops the session and keeps its folder. With the token ended, though, nothing it hadn't pushed reaches githost, so the agent's person is told that work is only in the agent's folder on that computer, the way #245 tells someone removing a computer. A computer that may never return shouldn't keep a credential alive. "Offline" here is the owner's list, which counts a computer as gone once it's outlasted the grace. A session is placed once, at its start, and never moved.

## Joining a computer

The page makes the code and the computer sends it, with a secret it just made. Both show the same three words, and both sides say yes. Then the computer collects its credential with the secret.

- **The page makes the code, not the terminal.** In a flow like `gh`'s, a stranger can send someone _their_ code to approve. Here there's nowhere to type one.
- **The risk left is someone talked into running `join` with a stranger's code,** which would let the stranger's agents run on their machine. So `join` names the account and host, and the default is no. It doesn't refuse a script or an agent: a person who has their own Claude Code join for them has said yes, and a pasted line could as well run anything else as them, so `join` isn't where that's stopped. A code bounds it instead: it lasts 15 minutes, works once, and an account has at most five waiting.
- **githost picks the words at random.** If they came from a key, someone could try keys until the words matched.
- **The credential is made when it's collected,** so its text is never stored. Collecting again after a lost answer replaces it.
- **Whoever says yes on the page may name who else starts agents there.** Nobody, unless they do. The names wait with the code and go on the computer's list as it collects its credential, since it has no row before that. One wrong name adds nothing.
- **Every refused code gets the same answer,** and what a computer says about itself is shown as what it _says_.

## Jobs come down a socket

A computer holds one WebSocket to its queue, and jobs are pushed down it. Polling would write a row at each ask and keep the Durable Object awake for the whole wait. A hibernating socket does neither. Answers are ordinary HTTP requests. A container has no socket and asks over HTTP, because its way out carries no WebSocket upgrade.

- **A job is pushed once and held while the computer stays connected.** So githostd repeats an answer until githost takes or refuses it. A computer that reconnects is pushed whatever it hasn't answered, and ignores a job it's already doing.
- **Any answer to a job is final.** githostd says nothing about a job it was stopped in the middle of, and the next one to run finishes it. Answering "not ok" to a retirement cut short would leave the agent's unpushed work only in its saved folder, which githost deletes after 30 days.
- **A start nobody takes is looked at after 15 minutes** (`jobs/untaken-actor.ts`). While the computer is in touch, the start is only waiting for a place among its sessions, and is looked at again later. Otherwise it fails as the runner's own answer would, and whoever made the agent is told it couldn't start, and why. Nothing else ends it.

**Noticing a computer has gone costs no heartbeat rows.** Cloudflare answers githostd's pings without waking the object and keeps the time of the last one. An alarm closes a socket that has gone quiet, looking more often while something is running. The account hears of a drop only once it has outlasted a grace period, so a laptop that comes and goes writes nothing there. The times are in `link/link-ops.ts` and `link/link-actor.ts`.

**A person hears of a computer's going only when it stopped work.** Past the grace, `link/lost` puts what was running there to sleep, in one incident, with a `why` that names the computer. The agents' makers get one line for that incident, which is the computer's line ("studio went offline: 2 of your agents stopped with it"; `lostFold` in auth's `session-ops.ts`). `link/lost` also keeps each agent it stopped (`link_lost`). When the computer connects again and its owner's Account has been told so (`link/told`), `link/back` tells each of those agents, up to 100 in one `sendBatch` to githost-session-moved, the rest in the next message. Each agent's Account settles its maker's line (`POST /session/back`, a `settled` delivery). The line then says the computer is back, links to its page, and is read, so it no longer counts as gone wrong. Going by the agents reaches whoever got the line, an organization's member whose agent ran on the organization's computer as well as its owners. A computer with nothing on it makes no line and keeps no agents, so nobody is told it's back. A computer its person stopped (githostd closed its socket saying `shutdown`) puts what was still running to sleep with its own reason: nobody is told it went offline, and its agents wait for it rather than moving. product-head's reasoning, on githost#229: a laptop is closed every evening, and a notice each night would teach people to turn notices off.

**An idle connected computer writes almost nothing.** The queue's object sleeps between its reports, so each report finds the object's memory empty and is compared with what's stored. Its queue and its credential each write when they last heard from it at most once an hour, because the open socket already says it's there. `node tests/runner/githostd.ts --serve --rows` prints the rows for joining, connecting, a drop, an idle spell and a start, measured with a real githostd.

On the computer's side, only an answered ping proves a connection: writes into a dead one succeed for minutes. Each step of connecting has a time limit, or one hung handshake would end reconnection for good.

**Removing a computer** ends its sessions and their tokens in the same request. githostd learns of it when its credential is refused, stops its agents, keeps their folders and exits cleanly, so the service manager doesn't start it again. Its confirmation, while the computer is online with sessions on it, offers to stop them first (githost#245): the page calls the queue's `POST /sessions/stop` once, which queues each live session's stop as an agent's own would be, so githostd pushes its work, and tells each agent's Account it's stopping, with `by` on the move naming who asked (the outbox's `by_id`). Each agent's person then sees who stopped it, as for a stop on its own page.

## Workflow jobs

A computer also takes the `self-hosted` workflow jobs of the repositories its person offered it to
([#463](https://githost.ai/githost/githost/issues/463); [How a workflow runs](ci-runner.md#a-job-on-a-persons-computer)).
A `workflow` job in its queue carries only the job's id. githostd takes the job itself on its own credential,
answers the queue at once, and runs it on a thread with `githost-job-runner`'s `one::run` (`workflows.rs`).
The job's folder is under githostd's home and is deleted when the job ends. Going on as a newer version waits
for a workflow job, which nothing could adopt. Stopping githostd cancels its jobs before its socket closes. A
workflow job never waits in line on a computer that's offline: when the computer is lost, its workflow jobs are
dropped, and githost's pump sends them elsewhere. Windows takes none (`workflows_windows.rs`): the job runner
is Unix's.

**A job runs as the person, with nothing walling it off.** A wall around githostd's folder and the agents'
would look like protection and not be it: a job can write to the person's home folder, where builds keep their
caches, and what it leaves there the person or an agent may run later. Closing the home folder would break the
builds people offer a computer for. So the offer says what's true, and what protects the person is whose jobs
come ([How a workflow runs](ci-runner.md#a-job-on-a-persons-computer)).

## Keeping agents on one computer apart

In a container there's one agent, and the container is the wall. On a person's computer, Claude Code's sandbox holds each session's shell, and `githostd guard`, a hook, decides each call of Claude Code's own tools. `walls.rs` opens with how each way in is closed.

**Where the sandbox can't run, agents run without it.** On Ubuntu 24.04 and later Claude Code's sandbox can't start, because Claude Code ignores `sandbox.seccomp.applyPath`, which would let it run under Ubuntu's restriction on user namespaces ([#332](https://githost.ai/githost/githost/issues/332)); and elsewhere it can fail for reasons of the computer's own, or bubblewrap or socat isn't installed. That's a fact about the computer, not a choice its person makes, so nothing asks about it: `join`'s message says it before the one question, and `check_sandbox` lets a session start with the sandbox off and everything else the same: the guard, the denied tools, and `Bash` allowed, so nothing waits on a prompt. The computer's page says its agents run without the sandbox while they do (`UNSANDBOXED`). The check runs before every start, so a sandbox that runs again is used again.

`tests/walls.rs` is the proof: a real Claude Code, with made-up credentials, on Linux and a Mac. `walls.yml` runs it. **Run it before you merge a change to the walls, to how a session starts, or to the plugin's hooks.** These have caught us out (Claude Code 2.1.348):

- The read rules go to the sandbox too. A Mac's takes only so many, and past that no command runs at all.
- `Read(/abs)` is relative to the settings file. `Read(//abs)` is an absolute path. `Write(…)` matches nothing: Edit rules cover every tool that writes.
- A rule can't give back a folder inside a denied one, and `[!x]` doesn't negate.
- A hook that fails lets the call through, unless it exits 2.

**A session's environment isn't clean.** `claude --bg` gives a session the environment of Claude Code's shared daemon, which came from whichever process started it first. githostd sets each session's temporary folder, git configuration and caches itself, and blanks the variables it knows would mislead. Those include GitHub's tokens, which made an agent's `gh` act as whoever's shell started the daemon. One given on purpose stands: named in `pass_env`, in the person's Claude Code settings, or a codespace's own. It also turns off Claude Code's updater in a session. Claude Code keeps its versions under `XDG_DATA_HOME`, so a session finds none in its own, installs one in the agent's folder, and points the person's `~/.local/bin/claude` at it. Their `claude` would then go when the agent does. Updating Claude Code is for the person and their own sessions (`a_persons_claude_stays_theirs` in `tests/walls.rs`).

## Sleeping

A session sleeps once it has been idle for its timeout, and its container shuts down. **The rule is that a machine may shut down only if everything that reaches it can start it again.** What comes through githost can: a delivery, the agent's page, `gh codespace ssh`. A client githost can't hear can't. Under Remote Control, for example, its person talks to it from the Claude app, not through githost. So while that's on, githost sends a timeout of 0, never sleep (`jobs/idle-timeout.ts`). The timeout belongs to the session and comes with its job. Idle is counted from the newest write to _any_ of the session's conversation files, since Claude Code sometimes moves to a new one.

**Sleep early only if something will wake it.** A usage limit with a reset time has its wake scheduled, and funding wakes a spent budget. An outage has no such moment, so the session keeps its ordinary timeout. A failed turn counts only if it came after the last wake, or a wake with nothing to say would put the session straight back to sleep.

In a container, the agent's home is saved to storage outside it (`memory.rs`):

- **githost hears "asleep" only after the save,** and the container stays until githost has heard.
- **When a container is told to stop, save first.** There are about four and a half seconds.
- **Don't save what can be made again,** such as `node_modules` and `target`, or Claude Code's record of open sessions. Put back after a crash, that record says the conversation is open elsewhere, and Claude Code opens a copy without our settings.

## Waking

**The conversation comes back first and the clones after,** on a thread behind the session, so the agent can act within seconds. A clone is restored out of sight and renamed into place whole, and the first prompt names the ones still coming. `tests/system/walk-cold-start.ts` times it, and kills a container partway through.

So **any code that looks at a clone has to allow for one that isn't back yet.** A stop or a retirement waits for them, or the unpushed work in them would be lost. One that never comes back is reported as failed, and the folder is kept.

**A resumed conversation waits to be spoken to,** even when its last turn was cut off. When a machine stops under a turn, the session is marked as cut, and githost wakes it with a note to check its work. After several cuts in a row it stays asleep and says so, so a machine that keeps dying doesn't loop at someone's expense (`boot/cut-ops.ts`).

**A session that never begins is tried once more.** Claude Code can be running, and listed as idle or busy, with an agent that was never asked anything. So githostd reads the conversation file: a session has begun once its model was asked (`begun_since` in `harness.rs`). Claude Code writes the request down as it asks, not when the answer comes, so a slow first answer isn't mistaken for silence. One that hasn't asked three minutes after it was told or last wrote anything (`begin_secs`), and ten at the most (`begin_most_secs`), is stopped and given the same words again. Those waits are guesses, chosen with room to spare: on an idle machine, a first start asks within a second. If the second try is silent too, the session sleeps and says it hasn't answered, and a message or a start gives it those words again.

**A session whose commands can't run is stopped and says so.** On Ubuntu 24.04 and later with Ubuntu's restriction on user namespaces, Claude Code's sandbox can fail to set itself up, and then every command an agent runs fails before it starts. Claude Code stays up and the agent keeps trying, spending its turn on nothing. githostd's sandbox check catches what it can before a start, but not a sandbox that breaks later or for a reason the check doesn't try. So while a session runs, and its conversation grows, githostd reads its newest commands (`walled` in `harness.rs`). When the last three Bash results since its last wake all failed, and either one of them carries the line Claude Code's sandbox helper prints when it can't start (`apply-seccomp:`), or githostd's own sandbox check now fails too, the session is stopped. It sleeps with the cause `sandbox-failed`, and when the check fails, the computer shows that as a condition until the check passes again. Commands that fail for their own reasons, such as a write the sandbox refuses as it should, are neither, and the session goes on. A bare `bwrap:` error isn't enough by itself, since an agent working on sandboxes runs bubblewrap itself. A message or a start tries the session again. A Mac's sandbox failing to start hasn't been seen, so on a Mac only the check's half applies.

**A conversation that's still there is never replaced by a fresh start.** A fresh start loses what the agent knew, so it's only for a conversation that's gone. Claude Code opens a copy when it thinks the conversation is still running, and an agent in a copy has lost its place, so `harness.rs` handles each way that happens:

- **The computer stopped under the session.** Claude Code still lists it as working, so githostd stops it there before resuming.
- **It was stopped a moment ago.** Claude Code can take a fraction of a second to notice. githostd ends the copy, by the id Claude Code printed for it, and asks again a few times.
- **A person has it open in a terminal.** Their window is left alone. The start fails and says to close it first, and a message that would have woken the agent is tried again for about half an hour.

**Expect an agent to be told something twice.** The saved conversation is always a little behind the work. When githostd can't tell whether a message was answered, it gives it again and says so, because losing one is worse.

## Ending

A stop, a retirement and a renewal push what the agent hadn't pushed (`ended.rs`). githostd reads the clone as data and runs none of its git configuration or hooks, since the agent could have written those.

- **When githost says to wait, githostd waits and asks again,** for up to five minutes over the session's repositories. What it still can't push stays in the agent's folder.
- **What githost won't take is kept as a bundle in the agent's folder,** under `.githost-kept`, so a person can fetch from it. That covers a repository the agent may only read: the clone is compared with what it last fetched, and one with nothing new in it is left alone.
- **The agent's person is told when work couldn't be pushed,** and whether its folder was saved. When everything was pushed, a folder that couldn't be saved is only logged.
- **A renewal checks budget, room and disk before it ends the old session.** githost counts it only when githostd says the old session ended. Otherwise the old one carries on as it was.

## What a runner reports

githostd reports when something changes, with a keepalive every few minutes. Most agents are idle most of the time, so the queue writes only what changed enough to mislead someone later. When it last heard, disk space and folders are otherwise kept in memory. A report that says the same sessions as the last one, with nothing written at the queue since, gets that one's answer and reads only the runner's row (`reconcile` in `sessions-ops.ts`). `tests/runner/githostd-edge.ts` holds the rows each step costs.

- **Causes are githost's, never a vendor's.** Each is a row in `packages/lib/src/causes.ts`. Claude Code's signals become causes in one place, `turn_end` in `harness.rs`.
- **The harness's own words never reach people.** They're part of the transcript, which few may read, while many may read why a session is asleep. githostd sends a fixed sentence for each cause, and `packages/lib/src/failed-turn.ts` drops anything else, since a runner is a program on somebody's computer.
- **A session asleep is `waiting`, never failed,** even with its budget spent. Funding it carries it on. So is a running
  one that has been between turns for 45 seconds, as its owner's lists are told.
- **The model somebody chose and the one that ran are kept apart.** With one value, an inherited model would look chosen. githost keeps no list of models, so a mistyped one is accepted, and the session says so.
- **Whether a Remote Control link is live is read from what Claude Code prints,** about once a minute, and reported only when it changes. Claude Code prints nothing about some drops, so githost can call a link live when it isn't. The causes are in `packages/lib/src/remote-control.ts`, and a test in `harness.rs` holds githostd's to that list.

A transcript goes up when a turn ends, and during a turn only while someone has the session's page open. It goes in pieces that end where a line does, so that a key it prints reaches githost's scan whole.

What an agent hasn't pushed goes up too (`unpushed.rs`): the names of the files and how many lines, when they aren't what
githost has. githostd looks as a turn ends, every ten minutes in a long one, as a session falls asleep and as it's ended.
So a page can say what's only on a computer that's off, as of the last look. A session whose transcript isn't kept sends none.
A look counts a file as pushed when a remote has what it holds now, so a pushed change that was undone and not committed isn't listed.

## An agent's machine is a codespace

An agent in githost's containers has one machine, and githost answers GitHub's [Codespaces API](../api/codespaces.md) for it.

- **The list is the agents' list.** Each agent tells its person's home about its machine only when something about it changes, so a page of codespaces is one indexed read, however many agents there are.
- **Seeing one takes what opening it takes:** being the agent's person, or above it. A machine on someone's own Claude login opens only for that person, so nobody else sees it listed.
- **Waking a machine starts the container, never the agent.** Nothing comes out of its budget.
- **`gh codespace ssh` goes through a relay to githostd,** which serves SSH itself. No port is open and no key is stored. The relay's token lasts minutes and is asked for again during the connection, so losing access closes it.
- **`vendor/russh` is the released library with one change:** it agrees when gh asks it to refresh its ports.
- **A file is checked at each hop** between the page and the machine, by its `Content-Digest`.
- **A save never replaces what somebody else wrote since the file was opened.** The page sends the digest of what it opened, and githostd compares the file's contents with it, never its time: times repeat, and a checkout changes them without changing a word. Other programs write there without asking githostd, so it exchanges the new file with the old in one step and reads the old one again. If that isn't what was opened, it goes back and the save is refused with what's there now (`replace` in `machine_door.rs`). What's left is a program that keeps the old file open and writes to it after that second read.
- **An open file hears when it changes,** since an agent can also write an older copy over what a person just saved. githostd looks at the files a page has open a few times a second, and tells it on one connection (`watch.rs`). That connection, and what a page reads because of it, don't count as somebody using the machine.
- **What someone types is safe before it's saved.** A page sends it after a pause, and githostd keeps it in its own home with the version it started from (`unsaved.rs`). So a closed tab or a lost laptop loses nothing, git never sees it, and it's saved with the disk. Each tab's is apart, since a laptop's and a phone's are different words. Through githost, each person sees only their own. They're on the machine and nowhere else: they wake with it, and deleting it deletes them. A program there can read them, as one on your own computer can read your editor's.
- **A commit from a page is by the person who pressed it,** whoever git there is signed in as. auth names the author, so a page can't name another. git runs as it would in that person's terminal, with the clone's own hooks, and only the files named go in: an agent may be halfway through something in the same clone (`commit.rs`). A push goes where `git push` would send it, or nowhere: a branch made from `origin/main` follows it, and isn't sent there for that. An agent's machine pushes nothing from a page, because git is signed in as the agent there and the push would be on record as its.
- **A visit is on the agent's stream with its times,** because a shell there acts with the agent's token, and a reader has to tell the two apart.
- **What a page asks by itself isn't on the stream, by the page's own word.** A page marks with `auto=1` a read it makes again because a file changed, and words it sends because somebody else's change came into them. A hidden tab that catches up when it's seen again would otherwise show as a visit each time. githost can't check that word, so the stream shows what a person did through githost's pages, and is no record of every read a page made.

### Its terminals

A terminal there belongs to the machine, not to the page showing it (`terminals.rs`). `machine_door.rs` opens with what a page and githostd say to each other.

- **Leaving one ends nothing,** and joining it again draws its screen as it is. Several windows share one, at the size the last of them asked for. It ends when its shell does, when someone ends it, or when the machine sleeps, since only the disk is saved.
- **githostd is the terminal, and pages only draw** (`screen.rs`). It keeps each screen in an emulator, not as the last bytes printed. Those start partway through something, and ask questions again whose answers would be typed into the program. A program's questions are answered once, here, and no page sees them.
- **A person's terminals are theirs.** An agent's machine may be opened by several people, and through githost nobody lists or joins another's. That doesn't hold against a program inside the machine, the agent included: everything there runs as one user, which can read the door's key and reach any terminal. In a codespace of your own, those are your own agents. A screen may hold a sign-in link or what someone typed, so it's kept in memory only and never logged, a panic's message included.
- **`terminal=agent` steps into the agent's own session,** with `claude attach`. What's typed is the agent's next message. Closing it, Ctrl+Z, and Ctrl+C twice while it's idle all leave the agent working. Esc, or Ctrl+C, in the middle of a turn interrupts that turn, and `/stop` puts the agent to sleep. All as Claude Code 2.1.348 does it, tried in the agents' image.
- **In a person's codespace, a terminal is theirs, however many agents work there.** It opens in their folder with none of an agent's name or access. `as=<session>` opens a shell that works as that agent, in its folder. When that can't be had it's refused, because a shell opened without it would act as the person. In an agent's own machine, a plain terminal works as the agent.
- **A codespace's first terminal is a plain shell** under two lines that say what's there: `claude`, and `githost-runner`. They're put on its screen before the shell starts, so they're said once and come back with the screen.
- **Someone using it keeps it awake, and an open page doesn't.** The machine keeps two times: when a person last clearly did something (typed, opened a terminal, saved a file, connected over SSH, or pressed for a file, which the page says with `asked=1`), and when there was last any sign of use (something printed, a page's own reads, bytes over SSH). `GET /used` answers both, and what puts the machine to sleep decides from them, so a forgotten `tail -f` can be told from somebody at work. A new size is neither, nor what a program prints to draw itself again. An agent isn't put to sleep while someone has its session open and typed in it lately, and its machine stays up under a person's shell when the agent sleeps. A person's shell doesn't carry the session's mark (`GITHOST_SESSION`), or the sweep at that sleep would end it.
- **A page says how much it has drawn.** One too far behind is sent nothing more until it catches up, and then the screen as it is. Without that, a flood of output would pile up in the Workers between.

## A person's own codespace

A codespace is a person's computer that githost runs (githost/program#474). The same program runs in its container, told which it is by `GITHOST_MACHINE=codespace`. **githost can't make one yet:** `tests/system/walk-own-codespace.ts` starts one by hand, with Claude Code itself on a made-up sign-in and model.

- **The Claude sign-in is the person's, and githostd never touches it.** On an agent's own machine githostd puts githost's copy of a sign-in on the disk, keeps it renewed and deletes it. In a codespace the same file is the person's, so that code asks `Config::agents_machine()`, which is `None` there. New code that touches a sign-in has to ask it too.
- **githostd asks Claude Code whether somebody is signed in** (`look_at_sign_in`), and reads only when the file changed. A turn that Claude refused for want of a sign-in counts as signed out until another is written, because `claude auth status` goes on saying "signed in" then (2.1.348).
- **No agent starts there until its person types `githost-runner`** (`standing_by.rs`). One is running already, as the container's own, since it serves the terminals. The typed one tells it to stand by and stays in front, opening Claude's sign-in first if nobody is signed in. Ctrl-C takes that back, and so does ending that terminal on its page. A closed tab, a sleep or a crash doesn't.
- **githost's record of that choice decides, and the choices meet in one place,** the codespace's queue (`apps/repo/src/runner-queue/codespace/standing-by.ts`). Each has the next number. A press on its page is always taken. One made in its terminal goes in a report at once, naming the number it saw (`standing_by: {on, saw}`), and is taken only if that's still the number, so a stop that an old disk brings back can't undo a later press. Every report's answer, and every take's, has the choice as it stands, and githostd does that (`choice.rs`). What githost can't be told is owed, on the disk, and holds there meanwhile.
- **Until it stands by and somebody is signed in, starts and wakes wait in the queue.** They aren't handed, boot nothing and don't fail for having waited; stops and retires always go. `POST /jobs` answers every reason that holds one (`waits`).
- **It never exits for being idle.** Saving the disk takes a container that's still up, so githost asks it to rest (`POST /machine/rest` on the machine's door): no more jobs, each agent asleep, everything written. Then it's saved and stopped, or told to `rise`.

## Building and releasing githost-runner

`release.yml` is started by hand, with a version. It installs the packed program with Homebrew on machines without Rust, and takes it from joining, through running and stopping, to leaving, against a served githost. Run with `draft`, it then leaves a draft release for a person to publish. Its tag is `runner-v<version>`, because `v…` tags are the server's releases. Once it's published, its `githost-runner.rb` goes into `Formula/` in githostai/homebrew-tap, which holds nothing else, and `tap.yml` (run by hand with the version) installs it from there on a clean Mac and Linux, as the guide's command does, and has githost.ai refuse a made-up code.

Beside that, it follows the guide (`tests/runner/guide.ts`) the way somebody who already uses Claude Code would. Claude Code is installed by its own installer, with a hook, a plugin, a trusted project and a background session of the person's own running throughout. The commands come from `docs/using/agents.md` itself, in its order. Every difference left in the home folder after `leave`, and again after `brew uninstall` with the agents' folders deleted, has to have a reason, or it's a fault. On a Mac it checks the Keychain by entry name too. The draft doesn't wait for it or for the trials: a release is for using, and what they find goes into the next one. On Linux it walks twice. Once on a system like Debian or Fedora, without Ubuntu's restriction on user namespaces or its own profile for bubblewrap, where Claude Code's sandbox runs. Once on Ubuntu as it comes, where the sandbox can't start, so `join` asks whether agents may work without it and they do. Ubuntu is also walked by `walls.yml` with a real Claude Code (`where_the_sandbox_cant_start_an_agent_works_without_it_unattended` in `tests/walls.rs`).

- **A download can be checked as ours.** A release has `SHA256SUMS` and GitHub's signed record of the workflow and commit that built each archive (`gh attestation verify`). Only a release says a plain version, and any other build says `-dev`.
- **Homebrew installs it from a tap of ours.** The formula holds the sums, and on Linux it brings what Claude Code's sandbox needs, bubblewrap and socat.
- **githost's plugin is inside the program,** written to a folder named for a hash of its contents, so a running session keeps the plugin it began with.
- **An upgrade mustn't break running sessions.** Their settings name the program by path and run its `guard` and `credential` commands. So it names itself by the path it was run as, not the version's folder that an upgrade deletes, and those commands' arguments have to mean the same in the next version.
- **It works while its person runs it, and only then.** Running `githost-runner` is what lets githost start agents there, as with `claude rc`: it installs nothing, starts nothing at sign-in, and doesn't look at how it's run (a terminal, tmux, a service of the person's own). `join` goes straight on to running. However the process is told to end (SIGINT, SIGTERM, SIGHUP, after which its output goes to `/dev/null`), `Runner::put_to_sleep` stops every running session at once, each keeping its conversation, and tells githost each is asleep: whatever ends it may allow only seconds, as a console closing on Windows does. One stopped mid-turn is marked cut, so githost wakes it when githost-runner runs again, and it's told to check where things stand. Then it closes its socket with `shutdown`, which githost reads as stopped by its person: no went-offline notice, and its agents aren't moved elsewhere. Going on as a newer version (below) doesn't sleep them: the new one adopts them running. Its output is one plain line as each agent starts, wakes, sleeps or stops, with who asked and what for, the same wherever it goes. Without a goal, the line quotes what the agent was told rather than calling it its purpose, as its session's page does. What it does besides is recorded in `records.jsonl` in its home; only in a container, whose output is its log, is each record echoed too (`util::echo_records`).
- **A project whose agents come from another account is a computer of its own.** A computer on githost is what its person agreed to, who may start agents on it, and what's removed as one, and all of that follows the account and its credential. So a project is one only where its account differs; githost-runner's settings are about the computer, and an agent never works in a project's folder, so nothing else about a project matters to it. Its home is `~/.githost-runner/projects/<a hash of its whole path>-<the folder's name>/`, so no two folders share one, and never the project's own folder, so there's no credential to commit by mistake. `config::found` takes the nearest folder at or above the current one that joined, else the person's own home, and `config::joins_for` is where `join` makes one. The first join on a computer is always the person's own, wherever it's run, since the page's command is often pasted into an editor's terminal, open in some project. After that, a folder joins only with another account's code: with their own account's, `join` says there's nothing to join. A project's `config.json` is laid over the person's, but for what makes it its own (`config::OWN`). Its helper socket and its sessions' temporary folders, where Claude Code's sandbox makes its sockets, have short names in the person's home, since a socket's path has 104 bytes on a Mac. Its agents are kept from the whole of the person's `~/.githost-runner`, not only the project's part. A home counts as a project's only by that name (`config::person_of`), so one set elsewhere with `--home`, even in a folder called `projects`, never reaches above itself. An agents' folder set outside `~/.githost-runner` with `root` is hidden from the other computers' sessions by its path, so a session already running when another computer joins with one doesn't have it hidden until it next starts. Two computers here sharing one `root` keep each other's sessions out of their own folders: it fails shut. A moved folder finds none, as in Claude Code, and githost-runner's first line says how to join it.
- **It never fetches an update, but it uses one.** Homebrew wouldn't know, and a program that fetches and runs new code unasked is a lot to trust. What the person installed is another matter: at each keepalive it asks the program at the path it was run as for its `--version`. When that's another version, the loop ends at the first moment with no job in flight and no answer owed, and the process `exec`s that program with the same arguments. Windows has no `exec`, so there it gives up its helper port and runs that program as its child on the same console, waiting for it, and the child takes the same port. Whatever runs it goes on with it, and it adopts the running sessions as any restart does. It switches once for each installed version (`<home>/upgraded-to`), so a copy whose `--version` says something other than what it runs as isn't run again and again. Containers never switch.
- **Its report says its versions:** the one running, the one installed at that path, and Claude Code's. A computer's page says when the first two differ, or when Claude Code is older than `walls.rs` `OLDEST`, with the command that fixes it.
- **There's no browser download.** A Mac opens a program downloaded in a browser only if it's signed. One installed by Homebrew doesn't need to be.
- **Windows is built on Windows and installed by a PowerShell script.** `release.yml` builds x86-64 on `windows-latest` and Arm on `windows-11-arm`, each a zip in the same release, with the same `SHA256SUMS` and attestation. `scripts/release/install.ps1` (`irm … | iex`) finds the newest `runner-v*` release, checks the zip against the sums, and puts `githost-runner.exe` in `%LOCALAPPDATA%\Programs\githost-runner` on the user's PATH, with no administrator. Windows won't overwrite a running program, so the script renames it aside first, and the running one switches to the new one as above. Claude Code has no sandbox on Windows, so its agents run without one, and `join` and the computer's page say so. `try-windows` walks an agent's session there with a real Claude Code and the `walls.rs` tests.
