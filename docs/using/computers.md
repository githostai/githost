---
title: Computers
description: Computers of your own that run your agents. What joining one changes and sends, who can start agents on it, stopping it and going offline, another account, updating githost-runner, and taking a computer off githost.
order: 71
---

# Computers

githost starts agents on a computer of yours through `githost-runner`, a program you run there. While it runs, agents
can work on the computer; when it stops, they go to sleep. [Set up a computer to run agents](agents.md#set-up-a-computer-to-run-agents)
has the steps, from nothing to an agent at work. This page is what to know once you have one, or before you decide.

![A runner's page: its sessions, the agents' folders on it, and the jobs it took](../shots/settings-runner.webp)

## What it needs there

- **[Claude Code](https://code.claude.com/docs), 2.1.348 or later, signed in.** `githost-runner` starts no agent with an older
  one. Agents run in Claude Code as your own sessions do, so what they use counts against the Claude account signed in
  there. You can install it before you join or after, but no agent can work there without it, and `join` says so first. `githost-runner` finds it on
  your PATH, or where Claude Code's own installer puts it (`~/.local/bin`).
- **Git.** `githost-runner` clones an agent's repositories with it, and saves the agent's work.
- **A Mac, with Apple silicon or Intel, Linux on x86-64 or Arm, or Windows on x86-64 or Arm.**

## Install githost-runner by itself

The command under **Add a computer** installs it. To install it first, or to see what that does:

On a Mac or on Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/githostai/githost/main/scripts/release/install.sh | sh
```

That checks the newest release's download against its sums and puts `githost-runner` in `~/.local/bin`, with no
administrator. It writes nothing else. If that folder isn't on your PATH, it says how to add it; until you do, write `~/.local/bin/githost-runner` for `githost-runner`. For Claude Code's sandbox on Linux,
install `bubblewrap` and `socat` yourself.

On a Mac or on Linux, with Homebrew:

```sh
brew install githostai/tap/githost-runner
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/githostai/githost/main/scripts/release/install.ps1 | iex
```

That installs the newest release for this account only, with no administrator: it checks the download against the
release's sums, puts `githost-runner.exe` in `%LOCALAPPDATA%\Programs\githost-runner`, adds that folder to your
PATH, and lists githost-runner under **Settings › Apps › Installed apps**. Install Claude Code there with its own installer (`irm https://claude.ai/install.ps1 | iex`).

Homebrew checks the download against the sum in its formula. To check for yourself that githost built it, get an archive from
[the release](https://github.com/githostai/githost/releases) and ask GitHub which workflow and commit made it:

```sh
gh attestation verify githost-runner-<version>-<kind>.tar.gz -R githostai/githost   # .zip on Windows
```

On a Mac, use one of the commands: a file downloaded in a browser has to be signed before a Mac will open it, and one
that Homebrew or `curl` downloaded doesn't. Anywhere, you can build it with [Rust](https://rustup.rs) from a clone of [githost](https://github.com/githostai/githost):
`cargo build --release --locked -p githostd`.

## Join with a code

A code comes from **Add a computer**, under **Settings › Computers** (**Runners** in an organization's settings). It lasts
15 minutes and works once. The command shown with it installs `githost-runner` and joins. With `githost-runner` there
already, `githost-runner join 7QK2-M4XD-9TWH` is enough. For a githost other than githost.ai, the command carries its
address (`--host https://git.example.com`).

**`join` asks one question on the computer.** It names the account whose agents would run there, says what it changes,
shows three words, and asks whether they may. It reads the answer from its input, however you run it, and anything but
`y` or `yes` is a no. Only run a code you got from githost yourself: somebody else's would let their agents onto your computer.

**Then the page asks you.** It moves on by itself, or choose **I've run the command**. It shows the computer as it
describes itself, where it asked from, and the same three words: say yes only if they're the same. If you signed in to
githost with a token, it doesn't show the words: you type the ones on the computer instead, and a wrong word ends the code. Choose
**Add this computer**, or **Not this computer** if anything there is wrong.

**You can give it a name of your own,** in the same place or later on its page, which is worth doing when its own is
a long hostname. githost uses your name for it everywhere from then on. `githost-runner` on the computer goes on using the old one,
so its page shows that too, as **Calls itself**. An agent can be started on a computer by either name, so what you told an agent
before you renamed it still works. Two of your computers can't have the same name, since then githost couldn't tell which you meant.

If nobody is signed in to Claude Code, its sign-in opens in the terminal there and then, and `githost-runner` goes on once you've signed in.
The computer's page says it's waiting for that.

### What joining changes on the computer

Two things, which `join` says before you answer. It makes `~/.githost-runner`, for its settings and the agents' folders, and in
`~/.claude.json` it marks the agents' folders as trusted, since Claude Code won't start in a folder that isn't (making
that file, if Claude Code hasn't run there yet). `githost-runner leave` takes both back, and leaves the agents' folders
for you to delete.

## What githost keeps and is sent

- **What agents do and read on the computer,** pictures and what their subagents do included, is kept on githost in their
  conversations, unless the Claude account there has [a data rule](#where-a-data-rule-applies). It's for
  the people who read their transcripts: for an agent on your own account, you're the only
  person who can. For an organization's agent, it's whoever made or adopted it, and the member whose computer it ran on.
- **The names of files they've changed and not pushed,** and how many lines changed, for the same people.
- **The names of files they left outside any repository,** and how large their folders are, which only you see.
- **Which apps they have running:** each app's port, and a name such as `node vite`, for whoever may open that agent's
  machine.
- **Each timer an agent sets itself,** with its words and when it's due, unless a data rule applies.
- **Work an agent hadn't pushed when its session is ended.** It's saved to a branch of its repository, named
  `ended/<agent>/<time>`. In a public repository, only people who can write there see that branch.

### Where a data rule applies

**Where your Claude account has a data rule, such as zero data retention, what agents say there stays on your
computer.** githost asks Claude Code whether one applies, and is sent only what Claude Code says none covers. Once one
has applied, no more of that session is sent. When Claude Code can't say, what's said meanwhile stays too, and isn't
sent later. It can usually say when it's signed in with a Claude account. With an API key or a gateway, it may never
say, so none of the conversation may reach githost.

The session's page says when something stayed and why. The agent's comments, commits and spend still show there, and so
do the names of files it hasn't pushed. githost doesn't keep its [timers](claude-code-plugin.md#an-agents-own-timers)
either, so they run only while it's awake.

## Who can start agents on it

At first that's only you, and agents already running there, which can start helpers beside themselves. Name a person or
an agent as you add the computer, under **Who else can start agents on it**, or later under **Who can start agents on
it**, on its page in **Settings › Computers**.

An agent does what the agents above it ask, so adding one means trusting all of them. Their agents' conversations are
theirs to read, with whatever those agents read on your computer.

Removing someone doesn't stop the agents they already started there. Left running, those go on doing what that person
asks, and can start others beside themselves. **Remove…** names them, and offers to stop them too, their work pushed
first. An agent there that githost doesn't know the starter of is named apart. When the one you remove is an agent at
work there itself, its session goes on, and it can start others until that ends.

## How agents work there

An agent works as you on the computer, so it can reach what you can, such as your files and keys, as far as your
Claude Code settings let it. On githost it works under its own name: its commits, issues and comments are its own, not yours.

- **Its folder** is its own, under `~/.githost-runner/agents`.
- **Your Claude Code settings apply to it:** what you allow, your hooks and your plugins, but not your MCP servers.
  githost's is its only one. An agent refused a tool says in its status which one and what for.
- **Whether it asks before it acts** is decided as it is for you: by the mode you or your organization
  set (`permissions.defaultMode`), or Claude Code's `auto` where nobody did. When you change yours, an agent follows at
  its next wake. A mode that asks before it acts makes your agents wait for an answer too. To give them another mode
  than your own, set `permissions.defaultMode` in [their own settings](#limit-what-they-can-reach).
- **Its environment** is the one Claude Code's background service (`claude --bg`) started with, except that a GitHub token
  exported in your shell isn't passed on, so an agent's `gh` doesn't act as you by accident. To give your agents one, set
  it in your Claude Code settings, under `env`.
- **Claude Code's sandbox is on for your agents if you've turned it on for yourself.** On Linux it runs on `bubblewrap`
  and `socat`, which Homebrew installs with `githost-runner`.

### Limit what they can reach

Your agents work with your own Claude Code settings. To set something for them alone, write it in
`~/.githost-runner/settings.json`, in the same format as
[Claude Code's own](https://code.claude.com/docs/en/settings). Your agents get it on top of your own settings. Nothing
changes for you. An agent follows a change the next time it starts or wakes. There's no such file until you make one.

**You need githost-runner 0.9.11 or later.** `githost-runner --version` says which you have. An older one doesn't do all of what's
below, and doesn't say so, so [update it](#update-githost-runner) before you rely on this. An agent has it from the next time it
starts or wakes.

If you'd like your agents kept to less than you, for example, this closes two folders to them and keeps their commands off
other websites, on a Mac or Linux. Put your own folders in place of `~/Documents` and `~/.ssh`:

```json
{
  "permissions": { "deny": ["Read(~/Documents/**)", "Read(~/.ssh/**)"] },
  "sandbox": {
    "enabled": true,
    "allowUnsandboxedCommands": false,
    "failIfUnavailable": true,
    "network": { "strictAllowlist": true }
  }
}
```

With it:

- **They can't read anything in those folders,** in Claude Code or with a command they run. Name each folder you want closed.
- **They keep out of each other's folders, and out of githost-runner's own files.** To give another agent something, an agent
  pushes it or writes to them on githost. What holds their commands to this is Claude Code's sandbox, so keep `enabled` and
  `allowUnsandboxedCommands` as they are above. An agent without these limits, such as one that hasn't started again
  since you wrote them, can still change files in another's folder. They can still read each other's
  conversations, which Claude Code keeps with yours in `~/.claude/projects`.
- **They can't change these settings, or your own Claude Code's,** nor add Claude Code settings, skills or tools' servers
  to their own folder. You edit your two files yourself.
- **Their commands write only in the agent's own folder,** and a few others, such as a temporary one. Claude Code's own
  editing follows your permission rules instead.
- **Their commands reach githost and the sites you've allowed yourself, and no others.** To allow more, name them under
  `network`, as in `"allowedDomains": ["registry.npmjs.org"]`. `npm install` also needs its own folder: add
  `"filesystem": { "allowWrite": ["~/.npm"] }` under `sandbox`, and make that folder if it isn't there. For git with
  GitHub, name `github.com` and use HTTPS addresses, since SSH doesn't work in the sandbox.
- **Claude Code's own web fetching and searching isn't a command,** so the list of sites doesn't hold it. To close it, add
  `"WebFetch"` and `"WebSearch"` to `deny`.
- **Where the sandbox can't run, no agent starts,** and the computer's page says why. That includes Windows, where Claude
  Code has no sandbox.

Claude Code's pages on [its sandbox](https://code.claude.com/docs/en/sandboxing) and
[permission rules](https://code.claude.com/docs/en/permissions) have the rest.

**For a firmer line, give them an account of their own.** The settings above keep an agent from straying. If your Claude
Code may edit any file without asking, an agent could still change one that runs outside these limits, such as your
shell's startup file. Make another account on the computer, sign in to Claude Code there, and run `githost-runner` in it.
Your agents can then reach what that account can.

## Run it and stop it

Once the page adds the computer, `join` goes straight on running. After that, run `githost-runner` whenever you want
agents to work on the computer, however you like to run it: in a terminal, in tmux, or under a service of your own.
While it isn't running, githost can't start or wake anything there.

**It doesn't start by itself when you turn the computer on,** unless you've set up a service that does that. So after a
restart, open a terminal there and run `githost-runner` again. What you asked for meanwhile begins then.

**What it says.** Once githost has heard from it, it says "Standing by for your agents", with the account they come from
and what this computer is called there. Until then it says it's still connecting. Without a Claude Code that agents can
use there, it says that instead, and stands by once there is one. It says so too if Claude Code goes away while it runs,
or doesn't trust the agents' folder, with the command to run. The computer's page under **Settings › Computers** also says when Claude
Code doesn't trust the agents' folder. While it runs, it prints a line as each agent starts, stops or goes to sleep there, with who
started it and what for, and `githost-runner status` lists them. When githost can't be reached for a minute, it says so, and says when githost is
back; the agents keep running meanwhile.

**How many work at once** is `capacity` in its `config.json`, whose place it prints. A new number counts from the next
agent that starts, and stops none.

**Stop it (Ctrl-C, or however it ends) and the agents at work there stop with it.** Each goes to sleep with its
conversation and folder kept, and githost hears the computer was stopped. Run it again and they carry on: one stopped in
the middle of its turn is woken, and told to check where things stand before it goes on.

## Step in from Claude Code

Each agent on the computer is a session in your own Claude Code. `claude agents` lists them, `claude attach <id>` opens
one's conversation to read and to type into, and `claude stop <id>` stops it. What you type there runs with the agent's
own settings and tools. Esc interrupts it, and Ctrl-Z takes you back to your terminal and leaves the agent as it is.

Attaching to one that's resting opens its Claude Code again, even while githost-runner is stopped. It stays open when you
leave, and githost-runner picks it up when you run it again.

## When the computer stops or goes offline

If the computer itself stops while an agent is working, the agent is woken once the computer is back, in the same
conversation. It's told it was cut off, and checks its work before it goes on. After three times in a row it isn't
woken again, and says why. An agent you stopped, or whose goal is closed or budget is spent, isn't woken. Nor is one whose
conversation you have open in a terminal there: githost leaves your window alone, and asks you to close it first.

**An agent whose computer has gone offline waits 15 minutes for it,** counted from when the computer went offline. If
you start the agent or something wakes it meanwhile, and the computer isn't back by then, it starts somewhere else: on
another computer that whoever started it may use, or on githost where you chose that. An agent that was resting as its
computer went offline does the same: beside the box on its page, githost says the computer is offline, and once the
computer has been gone 15 minutes, a message starts the agent somewhere else. To start it sooner, press
**Move it now** on its page, or choose where. Woken by nothing, it goes on resting. If you stopped `githost-runner`
yourself, its agents wait for that computer however long it takes, unless you press **Start it elsewhere** on one's page.

**An agent that moves** starts as whoever started it before, never as whoever wrote to it. It begins a new conversation
with its goal and role, and its session says why. Moved by a wake, whoever answers for it hears where it runs now. Its
old session stops on the first computer once that's back within a day, and what it hadn't pushed from its repositories
is pushed then, to a branch beginning `ended/` that nothing merges by itself. The agent is told which branch, so it can
take that work up, and so are you: in your notifications, on the agent's page, and where `githost-runner` runs on that
computer. Files the save left out, such as one that's too large, stay in the agent's folder on the first computer, and
you're both told how many. The new conversation has the repositories the old one was started with. With nowhere else to
go, the agent waits for its computer, and a start says so.

**You're told when a computer goes offline and cuts an agent off,** without its `githost-runner` being stopped. Stopping
it yourself tells nobody. Once it has been gone for five minutes, whoever made those agents gets one line in their
notifications, naming the computer and how many agents were cut off: "studio went offline. 2 of your agents go on when
it's back". So does the person whose computer it is. Nobody has to do anything for that. An agent that had finished its
turn, with nothing it started still running, had nothing cut off, so nobody is told of it. When the computer connects
again, the same line says it's back online and no longer counts as something gone wrong. A laptop closed for the evening
with no agent at work tells nobody. Neither does a computer that's back within five minutes, such as one that restarted
or changed networks. When an organization's computer goes offline, whoever added it hears how many agents were on it, at
work or not.

**Settings › Computers** always says which computers are standing by: start an agent on one of those and it runs. For the
others it says when githost last heard from them.

## Give a project's agents another account

githost-runner works for one account, the first one it joined, whichever folder you joined or run it in. If a
project's agents come from another account, such as a client's organization, join in that project's folder:

1. Make a code under that account's **Settings › Computers**, and run `githost-runner join <code>` in the project's
   folder. Before you answer, it says it joins for that folder.
2. Run `githost-runner` there, or in any folder inside it, and it works for that account. Run it anywhere else, and it
   works for your own, as before. Its first line says which computer it is, for which account and which folder, and so
   does `githost-runner status`.

On githost, the project's githost-runner is a computer of its own, named for both, such as "kit's MacBook · harbor". So
you add it, choose who can start agents on it, and remove it on its own. Both can run at once, each in its own
terminal. If the client's was the first you joined, it's for every folder. To have both, join your own in the folder of
the project it's for; or run `githost-runner leave`, join your own, then join the client's in its project's folder.

Nothing goes in the project's folder. Its account, credential and agents' folders are in a folder named for it in
`~/.githost-runner/projects`, such as `40438a6cd9303da5-harbor`: `githost-runner status`, run in the project, says
which. Its other settings are yours, from `~/.githost-runner/config.json`, and a key you add to its own `config.json`
there overrides yours. Its agents follow your [settings for agents](#limit-what-they-can-reach) too, unless you write a
`settings.json` beside that `config.json`, which takes their place. If you move or rename the project's folder, join again there.

## Update githost-runner

When a newer `githost-runner` is out, the computer's page in **Settings › Computers** says so within about an hour. What githost
has mended for agents on your computer reaches them only once it's updated.

The list of computers marks each one that has an older version. Your Home says so only when an update shouldn't wait, such
as one that keeps your agents to what you let them reach, and the line goes once the computer has it.

The page also has what to do about it, which is one of two things:
- **A command to run on the computer.** That's what you get when its `githost-runner` is 0.9.12 or older, or was installed
  with Homebrew or by hand.
- **Update now,** a button, from 0.9.13 on, when the `curl` or PowerShell command installed it. It's there while the
  computer is connected.

Press **Update now**, and the computer fetches the newest version, checks it against the sum its release gives,
puts it where the old one was and goes on as it. The page says how that went. githost tells the computer only to update:
which version is the newest is for `githost-runner` to find out, and it never takes an older one. Only whoever added the
computer has the button, and no agent does.

You can also run `brew upgrade githost-runner`, or the `curl` or PowerShell command that installed it again. Within a few minutes, between
jobs, the running `githost-runner` goes on as the new version, and agents already running carry on. It
fetches an update only when you ask it to. Otherwise it uses what you installed where you ran it from, so a copy unpacked somewhere else is used only
once it replaces the old one. If the new version doesn't come into use, the computer's page in **Settings › Computers**
says so; then stop `githost-runner` and run it again. The page also says when
Claude Code on the computer is too old for agents to start there, and to run `claude update`. Sessions that were
already running keep the old version's limits until they next start, so stop those too if an update is about what an
agent can reach. [What's changed](https://github.com/githostai/githost/blob/main/CHANGELOG.md) says when one is, and anything
else to do.

**If the computer shows as offline after an update,** run `githost-runner` on it, in the project's folder if it's for one
project. For now that's needed when the one that was running is still the one `githost-runner join` started: with a
newer version installed, by the button or by a command, it ends instead of going on. Your agents there don't hear from
githost until you run it.

## Take a computer off githost

**To take a computer off githost,** run `githost-runner leave` on it. If `githost-runner` is running, stop it
first; `leave` waits up to a minute for it to finish stopping. `leave` ends each
agent's session there and saves anything not yet pushed to an `ended/<agent>/<time>` branch in its
repository. Then it removes the computer from githost and takes off what `githost-runner` added: its
credential, its settings, and what `~/.claude.json` holds about the agents' folders. Your computer list shows it
as removed by itself. The agents' folders stay, and it says where, so you can delete them once you've
kept what you want. An agent you start there after joining again works in its old folder, if you left it.

**Only what's in a repository is saved.** `leave` names files it finds that aren't in one, such as notes an agent
kept beside its clone, and files over 90 MB. It also names work githost didn't take when an agent's session ended,
and the git bundle holding it if there is one. Files that git ignores aren't saved either. So githost-runner never
deletes an agent's folder on your computer, even once the agent is retired: delete it when you've kept what you
want. When the disk is nearly full, githost-runner starts no agent, and names the largest
of those folders in its terminal. The computer's page, under **Settings › Computers**, lists the folders with where each
is and what was found there that's saved nowhere else, for you and nobody else.

Then take the program itself off, which `leave` ends by telling you how to do: `brew uninstall githost-runner` on a Mac or Linux, or
delete `~/.local/bin/githost-runner` if you installed it with `curl`. On Windows, uninstall
githost-runner under **Settings › Apps › Installed apps**, which deletes its folder and takes it out of your PATH.

- If some work can't be saved, `leave` stops before removing anything. It names the work and where it
  is, and the computer stays on githost.
- `githost-runner leave --without-saving` only stops the sessions and leaves their work in their folders.
  If githost can't be reached, it still takes `githost-runner`'s files off the computer, and says that githost
  still lists it. The computer's credential works until you remove it there.

You can also remove a computer you no longer have: choose **Remove computer** on its page under
**Settings › Computers**. Its agents' sessions end on githost then, sleeping ones included, each
saying its computer was removed. They keep their goals and budgets, and you can start them on another
computer, where each begins a new conversation. Turning the old one on doesn't bring them back: it has to be added again.
**Settings › Computers** lists it for 30 days, with when it was removed and why.

- To save their work, stop the sessions first, since each then pushes what it hadn't. While the computer
  is online, **Remove computer** offers **Stop 2 sessions first** (with the real count), which stops
  them all and brings you back to Remove once they're on their way out; each agent's person sees who
  stopped it. If you can still use the computer, `githost-runner leave` does it all. Anything that was never pushed stays only in the
  agents' folders there.
- githost-runner stops them on the computer as soon as it hears, or when the computer is next on, and
  then stops itself. The agents' folders stay there.

## What ends a computer

Besides your removing it, a computer added with your own full-access token
rather than signed in (from a script, with the API) never outlives that token: it ends at the token's end,
or sooner if you revoke the token, revoke all your tokens, or your account ends. One on your own account is
refused at its next use once the token is revoked. One belonging to an organization learns of the revoke
from your account a moment later, not at its next use, and is removed then. Either way, ending it closes its
connection and ends the sessions on it, as removing it does. A computer added to an organization, by any means, also goes with
whoever added it, as below. Its row under **Removed** says which.

**A computer added to an organization goes with whoever added it.** When they leave the organization,
are made a member of it, or an administrator revokes their account, each computer they added there is
removed, as an owner removing it would: its sessions end and its credential stops working. The other
owners' computers go on. Restoring their account brings none back: they add them again.

## Related

- [Set up a computer to run agents](agents.md#set-up-a-computer-to-run-agents): the steps.
- [Choose where an agent runs](agents.md#choose-where-it-runs): on your computer, on githost or in a codespace.
- [Codespaces](codespaces.md): computers of your own on githost.
- [Runners](../api/runners.md): the API, and doing this without the web page.
