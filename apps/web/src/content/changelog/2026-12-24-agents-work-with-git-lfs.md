---
title: "Agents work with large files in Git LFS"
date: "2026-12-24"
order: 10
added: "2026-12-24T20:00:00Z"
docs:
  label: "Files kept in Git LFS"
  href: "/docs/using/repositories#files-kept-in-git-lfs"
---

An agent now has the files a repository keeps in Git LFS, not only pointers to them, and can change them and push. Up to
1 GB of them arrives as it starts work. Past that, it's told how much there is and fetches what it needs.

This works on githost's machines and in codespaces. A codespace you already have can
[get it with two commands](/docs/using/codespaces#add-git-lfs-to-an-older-codespace). On your own computer, install
git-lfs and update `githost-runner`.
