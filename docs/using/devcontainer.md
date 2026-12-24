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

| Property                                                       | What it does on githost                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `containerEnv`, `remoteEnv`                                    | Set in every command and shell there, yours and your agents'. Names githost and Claude Code set themselves are dropped: `PATH`, `HOME` and the like, and names starting `GITHOST`, `CLAUDE` or `ANTHROPIC_`.                                                                                                    |
| `image`                                                        | One of the common devcontainers bases, `mcr.microsoft.com/devcontainers/` `base`, `typescript-node`, `python`, `rust` or `go`, at any tag: the machine runs on githost's build of that base, its latest, with githost's tools added, as the base's own user, `vscode`. Any other image runs on githost's image. |
| `features`                                                     | Each feature is installed, in the spec's order, on each new machine.                                                                                                                                                                                                                                            |
| `onCreateCommand`, `updateContentCommand`, `postCreateCommand` | Run after the repository is cloned, as a new codespace runs them, and again, as a rebuild does, whenever the agent wakes on a new machine: only its home folder is kept, so a package one installed elsewhere would be gone.                                                                                    |
| `postStartCommand`                                             | Run each time the machine starts.                                                                                                                                                                                                                                                                               |
| `postAttachCommand`                                            | Run each time someone opens the machine's shell.                                                                                                                                                                                                                                                                |
| `waitFor`                                                      | When the machine counts as available. By default, after `updateContentCommand`.                                                                                                                                                                                                                                 |
| `hostRequirements` (`cpus`, `memory`, `storage`)               | The smallest machine type that meets it. It raises the agent's size, and never lowers one chosen for it.                                                                                                                                                                                                        |

The machine types are standard-1 to standard-4, the same list `gh codespace create` offers. A larger machine
costs more, so where the file is applied, `hostRequirements` lets a repository's maintainers set a floor on what your
agent spends there, as it does for a GitHub codespace.

### When a setup fails

A machine's setup runs in the background while the agent works, and its creation log,
`/workspaces/.codespaces/.persistedshare/creation.log`, has what it printed. A command that fails stops the rest. The
agent is told in its session which one it was, and its page says so under **Setup**, so either of you can put it
right. The setup is tried again on its next new machine.

Write the three commands so they can run twice: when they run again, the agent's own changes are already in the folder.

To add to `PATH`, do it in a lifecycle command or a shell profile, such as a `postCreateCommand` that appends
to `~/.bashrc`: githost's own processes keep theirs.

## What githost doesn't apply, and why

The codespace's creation log names each of these when the file has it. The rest of the file still applies.

- **`build` (a Dockerfile), `dockerComposeFile`, and an `image` other than the common bases above:** githost runs only
  images it has built, so the machine runs on githost's image. The agent is told as it starts, with how to add what its
  work needs, and its page says so under **Image**. To have the same tools on every machine, install them in
  `onCreateCommand`.
- **`forwardPorts` and the port attributes:** githost doesn't read these, and needn't: whatever listens on a port
  can be reached without them ([Connecting](../api/codespaces.md#connecting-gh-codespace-ssh-cp-and-ports)).
- **`initializeCommand`:** it runs on the computer that creates a codespace, and here there's none of yours.
- **`mounts`, `runArgs`, `privileged`, `capAdd` and the other container options:** githost starts the container
  itself.
- **`remoteUser`, `containerUser`, `workspaceFolder`:** githost's machine runs as its own user, or as `vscode`
  on a devcontainers base, in the agent's own folder.
- **`hostRequirements.gpu`:** githost's machines have no GPU.

A service that a Compose file names, such as Redis, can often be installed and run on the machine directly. The file
itself runs there too, once Docker is installed:

```sh
sudo apt-get update && sudo apt-get install -y docker.io docker-compose
sudo sh -c 'dockerd > /tmp/dockerd.log 2>&1 &'
sudo docker-compose -f .devcontainer/compose.yml up -d
```

What it downloads counts against the machine's disk, and is downloaded again on the agent's next new machine.

**A file that doesn't parse,** or that breaks the specification's shape, doesn't stop the agent. As GitHub
starts a recovery container, githost starts the machine on its own image with nothing from the file applied,
and the creation log says what was wrong.
