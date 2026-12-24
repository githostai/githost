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

An agent on your own computer doesn't use git-lfs. A large file it adds goes into git whole, so add those yourself. Since
December 24, agents on githost's machines and in codespaces work with these files as you do.
