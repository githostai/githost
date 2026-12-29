---
title: Codespaces
description: Codespaces of your own, computers on githost for you and your agents. Making one or several from a repository's Code button or your codespaces page, what an hour costs, starting, stopping and deleting them, and what an organization decides about its code.
order: 71
---

# Codespaces

A codespace is a computer of yours in the cloud: a dev container with Claude Code installed, where your agents can
work. You sign in to Claude there once, with the plan you already have. You make it, and only you can open it.
Owning the organization or administering the site doesn't open it, and none of your agents can open it through githost.

In its terminals, `git` and `gh` are you, in every repository you can reach. An agent githost starts there works as
itself, under its own name and roles. Making a repository or a token, and inviting people or changing their roles,
are done on githost's pages.

The Codespaces secrets for its repository are set in its terminals too: your own that you've chosen it for,
whichever of your agents each is for, and the repository's and its organization's, if you can write to it. They're
set each time it starts, but for a saved Claude login: you sign in to Claude there yourself, and a saved one would
be used in place of that.

An agent there gets the secrets chosen for it, as it would on githost, each time it starts or wakes, and
the [keys](keys.md) it's been given, which it uses without seeing. The secrets of a repository or an organization it can't use when the
codespace is on another owner's repository, and it's told their names. Secrets of a repository you own reach your
agents in any codespace of yours.

<a id="your-clock"></a>**It keeps your clock.** A terminal there and your agents' sessions are in the time zone you're in: `date` says your
time, "at 5" means your 5 o'clock, and a commit carries your offset from UTC, as on your computer. githost knows the
zone from your browser, each time you open a page. When you travel, what you open or start next has the new zone, and
what's running keeps the one it started with. To choose another, set `TZ`: in `devcontainer.json`, as a secret, or in
Claude Code's settings.

A terminal closes when you sign out of the browser it's open in. What runs in it goes on, and is there when you
open it again.

Claude Code you start there is your own, and updates itself as it does on your computer. Your agents there use the
same one. An agent githost starts there works as itself, with its own `git` and
`gh`, as on its own machine.

## Making one

From a repository, open **Code** and choose **New codespace on _branch_**. That's the branch you're looking at,
or the default branch when you're on a tag or a commit. You can also go to **Your codespaces** and choose
**New codespace**. Then you can make one with no repository at all.
An agent's page offers one too, and fills in its repository when it writes in just one of yours.

The form asks for:

- **Repository and branch.** The repository is cloned and that branch checked out. A terminal you open before it's
  there waits for it, and opens in its folder. Press Enter for a shell without waiting: it moves there once the
  repository is cloned, unless you've gone to another folder. A command you run with `gh codespace ssh -- <command>`
  waits for it too, so a script can run one right after `gh codespace create`. Your files come first, so you can work
  within seconds. The repository's older history follows, and the page says so until it's all there. You can commit
  meanwhile, and amend or revert the newest commit. Until the rest is there, `git log` and merges stop short, and
  reverting an older commit can delete files. Your agents and the repository's setup wait for the history. If it can't
  be brought, they go on without it, and the page has the command that brings it.
  Files kept in [Git LFS](repositories.md#files-kept-in-git-lfs) follow too, up to 1 GB of them, and a repository's setup
  waits for those. If any didn't come, `.git/githost-large-files` in the clone says which, and what to do.
- **Run the repository's setup.** If the repository has a [`devcontainer.json`](devcontainer.md), its
  commands run once, when the codespace is made. For somebody else's repository, or a fork of one, and for one
  that's still [an agent's own](agents.md#the-chain-above-an-agent), this is off until you tick it ([whose setup runs](devcontainer.md#whose-repositories-its-applied-from)). `gh codespace create` skips the setup there,
  and tells you how to run it.
- **Size.** A codespace's time awake comes out of your monthly machine time (see [Limits](limits.md)). Where
  that has a limit, each size says what an hour takes from it, and the form says how long the rest of the month's
  lasts at that size. Asleep, it takes nothing. Where there's no limit, the form shows no prices, since githost
  doesn't bill you for them.
- **How many.** Up to 20 in one go. Each gets a number after its name, so no two of yours share one: the first
  on harbor is `harbor-1`, ten at once are `harbor-1` to `harbor-10`, and the next one after those is `harbor-11`.
  `gh codespace create -d "low tide"` makes one, called exactly that.
- **Let agents work here.** It opens at Claude's sign-in, and once you've signed in, it stands by for your
  agents. You can do this later too.

One codespace opens as soon as it's made. Several made for agents open on the page of all their terminals,
where you sign in to each. Otherwise they're on your codespaces page.

If you may not use a codespace on the repository, the form and the Code menu say so before you fill anything
in. They say who decided, and how to change it if that's you or whom to ask if it isn't (see
[An organization's code](#an-organizations-code)).

### Images githost has

A codespace runs the image its repository's `devcontainer.json` names, when it's one of these, at any tag:

- `mcr.microsoft.com/devcontainers/base`
- `mcr.microsoft.com/devcontainers/typescript-node`, which `javascript-node` gets too
- `mcr.microsoft.com/devcontainers/python`
- `mcr.microsoft.com/devcontainers/rust`
- `mcr.microsoft.com/devcontainers/go`
- `mcr.microsoft.com/devcontainers/universal`, which githost's standard image stands for

Each has Claude Code, `git`, `git-lfs` and `gh` added. A repository that names none gets the standard image, with Node, Python,
Rust, pnpm and a headless Chrome. So does one that names another image, a Dockerfile (`build`) or a
`dockerComposeFile`: the codespace's page says which, and `devcontainer up` starts [that machine in
it](devcontainer.md#a-machine-of-the-repositorys-own). A codespace keeps the image it was made on.

### Add Git LFS to an older codespace

If `git lfs version` isn't found in a codespace on one of these images, it was made before githost added git-lfs to them.
Run this once in its terminal, and it stays there:

```sh
sudo git config --system --remove-section filter.lfs
sudo apt-get update && sudo apt-get install -y git-lfs
```

The first line takes out a setting of githost's that the package would stop at. A clone that's already there still has
pointers in place of its large files, and `git lfs pull` in it brings them.

If you installed the package without the first line, it ended in an error, and so does each `apt-get install` since. This puts it right:

```sh
sudo git lfs install --system --skip-repo --force && sudo dpkg --configure -a
```

## Your codespaces

**Your codespaces** lists them, the most recently used first. Each row shows its repository and branch, its
size, the agents there, and what it's doing: waiting for you to sign in, standing by, agents awake,
awake with none of them, asleep or couldn't start. The list keeps itself up to date as they start and stop. When some are waiting for a sign-in, the top of the page says so, with a link to
their terminals.

From a row you can open it, start it, let agents work there, put it to sleep, stop agents there, or change its
settings. Putting one to sleep, or stopping agents in it, asks first when agents are there. Their
conversations are kept. In one you put to sleep, each agent waits until you let it go on or ask it for
something. Opening the codespace doesn't set it going, so you can look at what it did first, and neither does a
build it was waiting for. The codespace says who is waiting, with a way to let each go on. In one that fell
asleep by itself, agents still wake for news.

To act on several at once, choose **Select**, tick them, and start them, let agents work in them, put them
to sleep or delete them together.

A codespace sleeps after 30 quiet minutes, counted once you've stopped using it and its agents have finished.
An agent that left an app running for you to see can stay up half an hour first, and one waiting for a build
or a test run, two hours. A build that takes longer is stopped, and the agent is woken once to hear so. Everything on its disk is there when you open it again. Opening its page is what starts it, so it uses
machine time from then until it sleeps again. One that sleeps for 30 days is deleted, and
githost tells you before, and says if an agent there never began because nobody signed in to Claude. Its settings change both, as well as its name and size.

Work in it that was never pushed isn't lost with it. About three days before, or as it's deleted if you keep it for three days or less,
githost saves that work for you to download, yours and your agents'. A notification says who left what and in which repository,
and [Your codespaces](https://githost.ai/codespaces) lists each download for 30 days. A repository's download has the files that changed, the commits with any files they
keep in [Git LFS](repositories.md#files-kept-in-git-lfs), and a note on how to use them. Another has your files in no repository. The codespace's Claude sign-in isn't in any of them, nor are hidden files in
your home folder, or folders that tools fill again, such as `node_modules`. Only you can download them, and one from a repository only while you can read
that repository. If you open the codespace before it's deleted, everything in it is kept as it was, and the downloads go.
If some of it couldn't be read from the codespace's disk, the notification says so, and the download names each file.
If githost can't save the work, it keeps trying, and keeps the codespace meanwhile, for up to 30 days.
Saving starts the codespace for a few minutes. They don't count in your machine time, and it happens even when
this month's is used up.

When a codespace is almost out of memory, its page says so and names what uses the most, since its terminals can stop
for seconds at a time once there's none left. Stop something that's running, or choose a larger size in its settings.
Nothing stops when you choose one: the codespace takes it the next time it starts.

A codespace can also stop with nobody asking, when the computer under it fails. githost starts it again by
itself, with its files as they were last saved, which is at most about 30 minutes earlier while you're using it. Its
page says when it stopped and when its files are from. An agent that was working there goes on
within seconds, with its conversation as it was to within about a minute, and is told how old its files are. Messages it
had read since then are given to it again. If the codespace stops again soon after, it's left as **Failed** for you to
start.

If githost can't save a codespace's files, it keeps the codespace on and goes on trying. Its row and its page say so, with
when its files were last saved. If the codespace failed before a save worked, what you wrote since would be gone, so push
any work you'd want back. While it's kept on, it uses machine time. If that goes on for an hour after it would have gone to sleep, you
get one notification.

**When your machine time for the month runs out,** a codespace that's asleep can't start until the month turns,
or until the limit is raised. Its files are safe, and its page says when that is, with a link to raise the limit
if you may, or who can. One that's running keeps running if it's your plan's minutes that ran out. At a monthly
limit in dollars it saves its files and sleeps within about 20 minutes, so push what you'll need (see
[Limits](limits.md#machine-time-in-a-month)).

## By keyboard

You can do a whole piece of work in a codespace's page without a mouse:

- <kbd>Ctrl</kbd>+<kbd>`</kbd> goes to the terminal. Pressed again there, it puts the terminal away and takes you back
  to where you were. <kbd>F6</kbd> leaves the terminal and keeps it open.
- <kbd>Ctrl</kbd>+<kbd>P</kbd> (<kbd>⌘ P</kbd> on a Mac) finds a file by its name and opens it, ready to type in.
- <kbd>Esc</kbd>, then <kbd>Tab</kbd>, leaves the editor. <kbd>Tab</kbd> alone indents.
- In the files, the arrow keys move and open folders. <kbd>Shift</kbd>+<kbd>F10</kbd> opens a file's menu, to rename
  or delete it.
- In **Changes**, <kbd>Ctrl</kbd>+<kbd>Enter</kbd> (<kbd>⌘ Enter</kbd> on a Mac) commits.

## Your agents beside you

A codespace's page is yours: your files, your changes and your terminals. The agents at work there are along the
top. Each works in a folder of its own, apart from your files. Choose one to open its place:
its folder, what it's doing as it does it, and its session as a terminal. What you type in its session is its
next message. A commit you make in its folder is under your name.
To send it, press **Push** in **Changes**. It goes out as you, with whatever the agent has committed there and not pushed,
and the button says whose commits those are: "Push 3 commits: 1 of yours, 2 of harbor's". Their files are listed under it,
to read first. If the agent commits again or changes branch before you press, nothing goes until you've seen the new list.

Over the box you write to it in is the last thing you wrote to it, and what it answered, with a link to all your
messages.

Beside each name is how the agent is. **Waiting for you** means it asked you something and has stopped until you
answer, or says its goal is done, as on Home. Open its place: what it asked is there beside its files, over the box to write your answer in. If it
asked on an issue or a pull request, a link takes you to the comment. One that asked and is still working says that
instead. **Goal open** means it stopped without calling its goal done. It may have finished all the same, so look at what it did. It goes on
once somebody writes to it. Its page says whose move that is first: whoever set the goal. **Running a command** means its turn is over and something it started is still going, such as a long test run.

If an agent is restarted while its place is open, a message you've begun to it is kept, and is in the box in its new
session too.

**How many work at once** goes by the codespace's size: four on ½ vCPU, six on 1, eight on 2 and twelve on 4. The next one waits, and its page says so. It starts by itself when another there
finishes or goes to sleep. To change the number, set `capacity` in `~/.githost-runner/config.json` there.

**When you retire an agent,** what it hadn't pushed goes to a branch of its repository whose name begins with `ended/`,
and its folder stays on the codespace's disk until you delete it. The codespace's settings list these folders, with the
files found that are saved nowhere else. If the codespace is asleep, the work is saved the next time it starts.
**Open** shows a folder in the same workspace as your own files, so you can read what's there, download it, or commit
and push it yourself.

## Apps you run there

An app you start in a codespace, such as a dev server on port 3000, opens in your browser at an address of its own:
`https://<codespace name>-3000.<apps domain>`, live updates included, where this githost has a domain for apps. Only
you can open it, and githost signs you in on the way. Each app is a site of its own, apart from githost, so a page
there can't act as you.

Without a domain for apps, the codespace's page shows the app beside your files. Press **Open** beside its name above
the terminal, or its `localhost` address in the terminal. A browser in the codespace opens the app, and what you see is that
browser's picture: save a file, and if the app updates itself, the picture changes. When a file you have open changes and
the picture doesn't, the page says so, with **Reload** to load the app again. An app that reads its files only when it starts has to be started again: stop it with <kbd>Ctrl C</kbd> in its terminal and run it once more,
and the picture follows. You can press, scroll and type in it,
go to another of its pages, and see it as wide as a phone or a computer. <kbd>F6</kbd> gives the keyboard back to the
page. If the connection drops, the app is as you left it for three minutes.

- Something that goes on moving by itself, such as an animation, slows down after a few seconds to save data. Move the
  pointer over the app, or press **Play smoothly** under it.
- Looking at an app doesn't keep the codespace awake. Pressing and typing in it does.
- At most two views are open at once. A third closes the oldest.
- Files can't be downloaded through it, and a screen reader can't read a picture. For those, and to work in the app for
  long, use your own browser: `gh codespace ports forward 3000:3000` brings the app to `localhost:3000` on your computer
  ([Connecting](../api/codespaces.md#connecting-gh-codespace-ssh-cp-and-ports)).
- The browser comes with githost's standard image. A codespace on another [image](#images-githost-has), such as Python's,
  shows no app beside your files. Its page has the `gh codespace ports forward` command that brings the app to your computer.

**When githost is updated,** a connection made with `gh` can be cut. Your codespace stays up, and so does your app.

- `gh codespace ports forward` stops the next time you use the app. Run it again.
- `gh codespace ssh` looks frozen until you press a key. With `gh codespace ssh -- -o ServerAliveInterval=10`, it ends
  by itself within seconds. **What you were running goes on.** The next `gh codespace ssh` says what it is and offers
  to take you back: press Enter, or `n` for a new shell. It's the same when your own network drops.
- A single command, such as `gh codespace ssh -- npm test`, ends with its connection. For something long, open a shell
  and run it there.

If you've turned on Claude Code's sandbox, an app one of your agents starts inside it listens on the sandbox's own
network rather than the codespace's, so it isn't at that address.

A command in that sandbox can't reach Docker. It can if you add a setting that allows Unix sockets, and through Docker it
can then work outside the sandbox.

## Deleting

When you delete a codespace yourself, nothing in it is saved, and that can't be undone. Nobody can open a deleted codespace, you included. githost erases its saved disk soon
after, and always within 30 days. Before it's done, the question names each codespace and what goes with it:

- **Work that was never pushed,** in each repository cloned there: commits on any branch, changed files and
  stashes. githost looks as the codespace goes to sleep, and afresh when you ask to delete one that's awake. When it
  hasn't been able to look, or not everywhere, it says there may be work there that's saved nowhere else.
  For one codespace, it offers to open it first so you can push.
- **What's only on that disk,** once your access to its repository ended: work githost couldn't save there, and
  clones it can't push for you. Deleting loses it for good, and the codespace's own page says so beside Delete.
- **Any other files in it:** those outside its repositories, ignored ones such as `.env`, and the tools installed there.
- **Agents there:** they stop. Their conversations are kept. One that never began, because nobody had signed in to
  Claude there, doesn't start somewhere else by itself: its page keeps what it was asked, and **Start it again…** opens
  with those words in it.
- **Its Claude sign-in:** only that codespace's. Your other codespaces stay signed in.

## When you sign out everywhere, or revoke a token

**Sign out everywhere** stops all your codespaces, and revoking a token stops the ones it made. Whatever runs there
stops, its terminals close, and your agents don't work there. Its files stay. Nothing starts it again but you, on
githost's pages: `gh` answers with the page's address.

- **After signing out everywhere,** Your codespaces lists what it stopped at the top, with when each was made. If
  someone else got into your account, delete any you didn't make first. **Put them back as they were** then starts those that
  were running, leaves the others asleep, and lets agents in where they were before. **Put back** does it for one.
- **After revoking a token,** the codespaces it made say so in the list, with the token's name. Each starts from its
  own page only, with **Start**. No agent works there until you choose **Let agents work here**.

Stopped either way, it's kept for seven days at least, and as long as you keep an asleep one if that's longer.

## An organization's code

An organization decides who may use codespaces on its private and internal repositories, and on private forks
of them, in **Settings › Codespaces** (see [Access control](access.md#organizations-and-teams)). Anyone may use a
codespace on a public repository.

**When your access ends,** because you lose the repository, leave the organization or are taken off its
list, your codespace on that repository stops opening for you. That happens at once if you lose the
repository, and within the hour otherwise. Its agents stop too, whoever pays for it. Your codespaces page
shows it as **Access ended**, with nothing that would open it. What you hadn't pushed is saved to the
repository, for its owners, on a branch under `ended/<your login>/`, and the page names it. Its owners get a
notification that links to the branch. It holds commits on every branch,
changes you hadn't committed, and stashes, but not files git ignores or files outside a clone. Work in a clone githost
can't push to for you, such as a repository you can't write to or a remote elsewhere, isn't saved, and the page
says which. A file too large for one push, over about 90 MB, isn't saved either, nor is one your own user can't read: the page and a notification name it, and
the rest is saved without it. Given access again within 7 days, you find it as you left it: at once when you're
given a role on the repository again, and within a day otherwise. After that it's deleted. If the save
fails, githost keeps trying, at least once a day, and keeps the codespace meanwhile, for up to about 30 days after your
access ended. You and the repository's owner are told why where one of you can do something about it: its owner's
storage is used up, or the work has keys in it that push protection refuses.

**An organization's owners** see the codespaces on its private and internal repositories in the same
settings, along with any codespace given one of its secrets. For each they see whose it is, its repository,
its size, when it was last used, whether it's awake or asleep, whether there's work that was never pushed,
and which of the organization's secrets it was given. They can stop one. That puts it to sleep with its files kept, as its person's own
Stop does. None of this lets them inside a codespace.
