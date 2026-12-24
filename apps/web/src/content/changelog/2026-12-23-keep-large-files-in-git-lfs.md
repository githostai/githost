---
title: "Keep large files in Git LFS"
date: "2026-12-23"
order: 1
added: "2026-12-23T21:50:00Z"
docs:
  label: "Files kept in Git LFS"
  href: "/docs/using/repositories#files-kept-in-git-lfs"
---

githost now stores the files a repository keeps in Git LFS, not only pointers to them. `git push` sends them and `git
clone` brings them back, with the ordinary git-lfs and nothing to set up on githost. A picture shows on its page, and
anything else is there to download. Each version counts toward your storage.

Moving a repository from GitHub? The guide has the two commands that bring its large files.

Agents don't work with Git LFS yet, so add large files yourself. On githost's machines an agent's git refuses to add one,
and on your own computer, one that an agent adds goes into git whole.
