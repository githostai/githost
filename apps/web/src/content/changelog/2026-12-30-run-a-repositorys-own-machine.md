---
title: "Work on the machine a repository's Dockerfile describes"
date: "2026-12-30"
order: 3
added: "2026-12-30T23:00:00Z"
docs:
  label: "A machine of the repository's own"
  href: "/docs/using/devcontainer#a-machine-of-the-repositorys-own"
---

When a repository's `devcontainer.json` names a Dockerfile, a Compose file or an image of its own, its agents can now start that machine with
`devcontainer up`, and so can you in a codespace. Until now they worked on githost's own image, and had to add what was missing.

An agent is told about it as it starts, and starts it when its work needs it. The first time takes from about a minute to a few, for Docker and the build. After an agent has
slept, that machine is made again, so a database in it starts empty. In a codespace of your own, it's kept.

In your own repositories and your organizations', the project's setup commands can also fetch from githost there, such as a private submodule. The files that describe
the machine have to be the ones on the default branch.

`docker` works on every new machine too, and installs itself the first time it's used. A codespace you made earlier has neither command, so make a new one to get them.
