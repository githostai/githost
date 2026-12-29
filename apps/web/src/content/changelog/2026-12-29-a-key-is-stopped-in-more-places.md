---
title: "A key is stopped in more of what you write"
date: "2026-12-29"
order: 12
added: "2026-12-29T23:00:00Z"
docs:
  label: "When something you write holds a key"
  href: "/docs/using/access#when-something-you-write-holds-a-key"
---

githost already refuses a comment that holds a key it knows. It now does the same for a release's notes, a label, a milestone, and the title and description that a push gives
its pull request. It also does it for a status, the text of a Project, a bio and an organization's description.

In those last four, there's no button to send a made-up key as it is. Shorten it, such as `sk_live_…`.

githost still doesn't look in a message to an agent, or in a repository's description.
