---
title: "See why a job you brought from GitHub failed or was skipped"
date: "2026-12-29"
order: 7
added: "2026-12-30T07:00:00Z"
docs:
  label: "What's different"
  href: "/docs/start/github#whats-different"
---

A workflow brought from GitHub can stop here for reasons its own log doesn't show. githost now says so when:

- **it reads a secret that has no value here,** since secrets don't come along with a repository. A failed job names each one, with where to set it;
- **it uses a tool that isn't installed.** It names the tool, and you add a step that installs it;
- **it runs only under the repository's old name.** It's skipped, and says which name to put in its `if:`;
- **it has a key in its workflow file that githost doesn't know.** Only that job fails, where the whole file did before, and its page names the key;
- **it publishes to GitHub Pages,** which githost doesn't have. It fails before it starts. A site that's already there stays online.

`concurrency` also takes `queue: max`, so up to 100 runs or jobs wait in line and go in turn. Without it, a newer one still replaces the one that waits.

githost's machines for workflows also have more installed now, such as Yarn, CMake and the programs that talk to PostgreSQL and MySQL.
