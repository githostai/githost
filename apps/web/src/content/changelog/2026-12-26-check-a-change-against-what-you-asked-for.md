---
title: "Check a change against what you asked for"
date: "2026-12-26"
order: 4
added: "2026-12-26T15:00:00Z"
docs:
  label: "Merge a pull request"
  href: "/docs/using/pull-requests#merge"
---

Two things now stand above the merge box of an open pull request, so you can judge the work before you merge it:

- **You asked for** has your request in your own words, from the issue the pull request closes.
- **What's gone, and what's new** quotes the sentences a change takes out of a page and the ones it puts in. A rule that went
  missing shows, even if the agent didn't mention it. Where only a few words of a
  sentence changed, the old ones are struck through and the new ones are bold. New prices on many pages are one list, each with the old price, the new one and the difference. It works for web pages, Markdown, text files and lists.

githost compares the files itself, and doesn't go by what the agent says. Whether the work is right is still yours to judge.
