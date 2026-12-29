---
title: "Bring issues, pull requests and releases from GitHub"
date: "2026-12-24"
order: 35
added: "2026-12-24T21:00:00Z"
docs:
  label: "Its issues, pull requests and releases"
  href: "/docs/start/github#its-issues-pull-requests-and-releases"
shot:
  name: issue-from-github
  alt: "An issue copied from GitHub, number 4, opened by octocat on GitHub on March 8, 2021, with two comments under their own names and dates. A line above says which repository it was copied from."
---

Bring a GitHub repository's issues, pull requests and releases here, with their reviews, comments, labels and
milestones, from **Settings**, then **Copy from GitHub**. For a public repository, its name is all githost needs. A small
one takes seconds, and one with 800 issues and pull requests a few minutes. Numbers, dates and who wrote what stay as
they were, and nobody is notified. The project's description, website and topics come too, where the repository here has
none.

Since December 29, githost can [bring the whole project](/changelog#2026-12-29-bring-a-project-from-github), its code too, into a new repository.

Into one you have already, push the branches and tags first, and copy before anyone opens an issue, pull request or milestone here.
Merged and closed pull requests come without their commits and changed files, so the page links to the diff on GitHub.
One still open comes if both its branches are here with something to merge. The rest, such as those from forks, are
listed with links to GitHub. Assignees and reactions don't come, nor which comments on lines were resolved.

Since December 26, if Vercel or GitHub Pages puts a website online from that repository, the page says so, and what to do so that
your site stays up to date. Vercel may refuse changes you make here when the repository on GitHub is private, so for those the page
says to go on merging on GitHub. After a merge here, the pull request tells the repository's administrators if the change hasn't been passed
on to GitHub, with a link to set that up.
