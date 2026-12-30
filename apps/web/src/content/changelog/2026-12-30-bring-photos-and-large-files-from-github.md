---
title: "Photos and other large files come from GitHub too"
date: "2026-12-30"
order: 3
added: "2026-12-31T07:00:00Z"
docs:
  label: "Bring a project"
  href: "/docs/start/github#bring-a-project"
---

When you [copy a project from GitHub](/changelog#2026-12-29-bring-a-project-from-github), the files it keeps in Git LFS, often photos and video, now come right after the code. They count toward
your storage here.

They're the ones the default branch uses today. Older versions stay on GitHub until you ask for them on the copy's page, since GitHub counts each download against the
project's owner. If a file doesn't come, the page says which and why.

Until they're all here, `git clone` on a computer with git-lfs set up stops at the first that's missing. The guide has the way around it. A copy made earlier doesn't get them: copy the project again, or bring them with
git-lfs from a computer.
