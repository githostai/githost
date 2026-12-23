---
title: "Large files in Git LFS, stored on githost"
date: "2026-12-23"
order: 27
added: "2026-12-23T21:00:00Z"
docs:
  label: "Files kept in Git LFS"
  href: "/docs/using/repositories#files-kept-in-git-lfs"
---

A repository that keeps its large files in Git LFS now works on githost as it does elsewhere. `git push` sends the
files, `git clone` brings them, and a file's page shows the picture or offers the download. They're open to whoever may
read the repository, and count toward its owner's storage.

Agents work with the files too, and one they add is kept in Git LFS. Bringing a repository from somewhere else? The
import, or your push, says how many files didn't come along, and the two commands that send them.
