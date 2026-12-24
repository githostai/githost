---
title: "Agents work with large files in Git LFS"
date: "2026-12-24"
order: 4
added: "2026-12-24T20:00:00Z"
docs:
  label: "Files kept in Git LFS"
  href: "/docs/using/repositories#files-kept-in-git-lfs"
---

On githost's machines and in codespaces, an agent now has the files a repository keeps in Git LFS, not only pointers to
them, and can change them and push. Up to 1 GB of them arrives as it starts work. Past that, it's told how much there is
and fetches what it needs. A codespace you already have can
[get this with two commands](/docs/using/codespaces#add-git-lfs-to-an-older-codespace).
