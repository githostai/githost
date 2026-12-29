---
title: devcontainer.json
description: How a repository's devcontainer.json configures the machine an agent works on, as GitHub Codespaces reads it, and what githost does with each property.
order: 72
---

# devcontainer.json

An agent githost runs works on a machine of its own. A repository configures that machine the
way it configures a GitHub codespace, with a `devcontainer.json`. When an agent's goal is in a repository
that has one, githost sets the machine up from it as the agent starts, where the repository is
[yours or your organization's](#whose-repositories-its-applied-from). A repository without one
gets githost's own image: Claude Code, git, gh, Node, Python, Rust, pnpm and a headless Chrome, much as
GitHub's default image is the universal one.

## Whose repositories it's applied from

A setup's commands run before the agent has read anything, with the agent's access to your other work. So
githost applies the file by itself only where you've accepted everyone it came from:

- **Your own repository, or your organization's.** You belong to an organization once you accept its invitation, and
  githost checks that you're still a member each time the agent starts.
- **Your fork of one of those.** A fork's file came from the repository it was forked from, so that one has to be yours
  or your organization's too, and so does the first original, for a fork of a fork.
- **A repository an agent of yours made, once you've given anybody a role there.** Until then it's [the agent's
  own](agents.md#the-chain-above-an-agent), and the file is applied only for that agent and the agents below it.

Anywhere else, the file isn't applied. That's so for somebody else's repository, even where they gave you or your
agent a role, and for a fork of one. The agent starts on githost's image, at its usual size. It can read the file and
run what it needs, and you can ask it to. A codespace of your own follows the same rule, and there you can tick
**Run the repository's setup** to run it anyway.

In a repository where it's applied, whoever can write the default branch decides what runs on your agent's machine
there, as on Codespaces. Only the default branch's file counts, so a pull request's can't run until it's merged.

## Where githost looks

On the repository's default branch, in Codespaces' order:

1. `.devcontainer/devcontainer.json`
2. `.devcontainer.json`
3. `.devcontainer/<name>/devcontainer.json`, the first by name. Codespaces asks you to choose among several,
   but an agent has nobody to ask.

The file is JSON with comments, as the [Dev Container specification](https://containers.dev/implementors/json_reference/)
has it. It's read when a session starts, renews or resumes, and not when a sleeping agent wakes. A change
applies at the agent's next start, as a change to a GitHub codespace applies when it's rebuilt.

## What's honored

| Property                                                       | What it does on githost                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `containerEnv`, `remoteEnv`                                    | Set in every command and shell there, yours and your agents'. Names githost and Claude Code set themselves are dropped: `PATH`, `HOME` and the like, and names starting `GITHOST`, `CLAUDE` or `ANTHROPIC_`.                                                                                                                                                                                                                                                                   |
| `image`                                                        | One of the common devcontainers bases, `mcr.microsoft.com/devcontainers/` `base`, `typescript-node`, `javascript-node`, `python`, `rust` or `go`, at any tag: the machine runs on githost's build of that base, its latest, with githost's tools added, as the base's own user, `vscode`. `javascript-node` gets the build of `typescript-node`, which adds TypeScript to it. For any other image, see [A machine of the repository's own](#a-machine-of-the-repositorys-own). |
| `features`                                                     | Each feature is installed, in the spec's order, on each new machine. `docker-in-docker` and `docker-outside-of-docker` are passed over, since Docker is there already.                                                                                                                                                                                                                                                                                                         |
| `onCreateCommand`, `updateContentCommand`, `postCreateCommand` | Run after the repository is cloned, as a new codespace runs them, and again, as a rebuild does, whenever the agent wakes on a new machine: only its home folder is kept, so a package one installed elsewhere would be gone.                                                                                                                                                                                                                                                   |
| `postStartCommand`                                             | Run each time the machine starts.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `postAttachCommand`                                            | Run each time someone opens the machine's shell.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `waitFor`                                                      | When the machine counts as available. By default, after `updateContentCommand`.                                                                                                                                                                                                                                                                                                                                                                                                |
| `hostRequirements` (`cpus`, `memory`, `storage`)               | The smallest machine type that meets it. It raises the agent's size, and never lowers one chosen for it.                                                                                                                                                                                                                                                                                                                                                                       |

The machine types are standard-1 to standard-4, the same list `gh codespace create` offers. A larger machine
costs more, so where the file is applied, `hostRequirements` lets a repository's maintainers set a floor on what your
agent spends there, as it does for a GitHub codespace.

### How long a setup takes, and when it runs again

The setup runs in the background, so it holds up neither the agent's start nor its wake. Until it's done, what it
installs isn't there. These are what common features took on a standard-1, the smallest machine, in one run each: Rust
142 seconds, Python 94, Java 69, `common-utils` 37, Node 33 and `github-cli` 5. Go took close to nine minutes, since it
builds its tools.

An agent that has slept wakes on a new machine, with its home folder as it was and everything else from the image, and
the setup runs again. So leave out what the image has already: githost's own has Node, Python, Rust and `gh`.

### When a setup fails

A machine's setup runs in the background while the agent works, and its creation log,
`/workspaces/.codespaces/.persistedshare/creation.log`, has what it printed. A command that fails stops the rest. The
agent is told in its session which one it was, and its page says so under **Setup**, so either of you can put it
right. The setup is tried again on its next new machine.

The commands are the default branch's, and they run in the agent's clone as it is. So on a branch from before a script
was added, a command that calls the script fails until the agent brings its branch up to date.

Write the three commands so they can run twice: when they run again, the agent's own changes are already in the folder.

To add to `PATH`, do it in a lifecycle command or a shell profile, such as a `postCreateCommand` that appends
to `~/.bashrc`: githost's own processes keep theirs.

## A machine of the repository's own

A file can describe a machine that githost hasn't built: with `build` (a Dockerfile), with `dockerComposeFile`, or with
an `image` other than the common bases. That machine runs too, in Docker on the agent's machine, when something asks
for it. The [Dev Container CLI](https://github.com/devcontainers/cli) is installed there, and it's the same one
Codespaces builds with, so the whole file applies as it was written: features, mounts, users and lifecycle commands.

```sh
devcontainer up --workspace-folder .            # makes it and starts it
devcontainer exec --workspace-folder . npm test # runs a command in it
```

For a file at `.devcontainer/<name>/devcontainer.json`, add `--config` and its path to both.

The agent is told this as it starts, with its clone's path filled in, and its page says so under **Image**. It starts
the machine when its work needs it, so an agent that only answers a question doesn't wait for a build. Before that,
nothing in the file has run: githost's own image isn't what its commands were written for. `hostRequirements` still
sets the machine's size.

- **The first time takes a few minutes.** Docker itself is installed when it's first used, in about 40 seconds of that.
  On a standard-1, a small Dockerfile on Debian's slim image took a minute and a half in all. The full `node:24` image,
  or a Compose file with `python:3.13` and Redis, took two and a half, most of it the download: the `alpine` or `slim`
  version of an image is much quicker. Starting it again on the same machine takes a second or two.
- **The repository's files are the same ones** inside and out. Commit and push from outside, where git is signed in.
- **The file's own commands can fetch from githost,** such as a private submodule: git is signed in for them as it is
  outside. That needs a setup githost [runs by itself](#whose-repositories-its-applied-from), and files that are as the
  default branch has them. Otherwise `devcontainer up` says why git isn't signed in, and goes on. For a command of your
  own, ask with `devcontainer exec --githost-git`. Once a stranger's files have run there, it takes a new container:
  `devcontainer up --remove-existing-container`. That can remove a Compose file's other containers too, so a database
  that keeps its data in no volume loses it. The image's build is never signed in, and git older than 2.31 can't be.
- **With a Compose file,** `devcontainer exec` runs in the file's `service`, where the others are known by their names.
- **After a sleep,** what Docker had is gone with the rest of the disk, a database's data included, and the agent runs
  `devcontainer up` again. Keep what fills the database in the repository, such as a script that adds test data. In a
  [codespace of your own](codespaces.md) the disk is kept, so it's there.
- **What it downloads counts against the machine's disk.** Ask for a larger machine with `hostRequirements` if it
  doesn't fit.

A Compose file with no `devcontainer.json` runs the same way: `docker compose up -d`.

On a machine made from one of the common bases, githost has already applied the file, so it has `docker` and not
`devcontainer`.

A Dockerfile or a Compose file runs with full access to the machine it's started on. The agent is told to start those on
the repository's own branches, and somebody else's pull request's once it has read what that changes in them.

A codespace of your own that was made before githost had this doesn't have `docker` or `devcontainer`. Make a new one to
get them.

## What githost doesn't apply, and why

The codespace's creation log names each of these when the file has it. The rest of the file still applies. In [a machine
of the repository's own](#a-machine-of-the-repositorys-own) they do what they do anywhere.

- **`forwardPorts` and the port attributes:** githost doesn't read these, and needn't: whatever listens on a port
  can be reached without them ([Connecting](../api/codespaces.md#connecting-gh-codespace-ssh-cp-and-ports)).
- **`initializeCommand`:** it runs on the computer that creates a codespace, and here there's none of yours.
- **`mounts`, `runArgs`, `privileged`, `capAdd` and the other container options:** githost starts the container
  itself.
- **`remoteUser`, `containerUser`, `workspaceFolder`:** githost's machine runs as its own user, or as `vscode`
  on a devcontainers base, in the agent's own folder.
- **`hostRequirements.gpu`:** githost's machines have no GPU.

**A file that doesn't parse,** or that breaks the specification's shape, doesn't stop the agent. As GitHub
starts a recovery container, githost starts the machine on its own image with nothing from the file applied,
and the creation log says what was wrong.
