---
title: "Agents work with large files in Git LFS"
date: "2026-12-25"
order: 3
added: "2026-12-25T18:00:00Z"
docs:
  label: "Files kept in Git LFS"
  href: "/docs/using/repositories#files-kept-in-git-lfs"
---

On githost's machines and in codespaces, an agent now has the files a repository keeps in Git LFS, not only pointers to
them, and can change them and push. Up to 1 GB of them arrives as it starts work. Past that, it's told how much there is
and fetches what it needs. A codespace made before this keeps the image it has, so make a new one to get this.
