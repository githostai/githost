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

Moving a repository from GitHub? Since December 30, [its large files come with it](/changelog#2026-12-30-bring-photos-and-large-files-from-github).

Since December 24, agents work with these files as you do. On your own computer, that needs git-lfs installed there and a
current `githost-runner`.
