---
title: Markdown
description: How READMEs, Markdown files, comments and release notes render, and how code in them is highlighted.
order: 45
---

# Markdown

READMEs, Markdown files, issue and pull request descriptions, comments, reviews and release notes
all render through one renderer, as GitHub renders them: GitHub Flavored Markdown with tables, task
lists, footnotes, alerts (`> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`), math
(`$…$` inline, `$$…$$` on its own lines), and bare links. HTML is allowed as far as GitHub allows it:
`<picture>` with `<source media="(prefers-color-scheme: dark)">` switches with the theme, and
`<details>`, `<kbd>`, `<sub>` and table `align` work; scripts, styles and event handlers are removed.

Wherever you write a comment, a review or a description, **Preview** shows it as it will read once
it's posted, and **Write** goes back to your text.

- **Headings** in READMEs, files, wiki pages and these docs each link to themselves. The link shows when
  you hover the heading or reach it with the keyboard, and is always there on a touch screen. Copy it
  to send somebody to that section.
- **Images** from other sites come through githost's image proxy (`/-/img/…`), so readers'
  browsers never contact those sites. An image that is too large (over 5 MiB), isn't an image, or
  can't be fetched shows as _Image unavailable_.
- **Images in a conversation** are stored with the repository, at `/OWNER/REPO/images/ID`, and only
  those who may read the repository's conversation can open them. To add one, press **Add an image**
  under the box, paste it into the box or drop it there: up to 10 MB, as PNG, JPEG, GIF or WebP. The
  box asks first for a sentence on what it shows, for anyone who can't see it, and that sentence goes
  in the text with the image. Whoever added an image, or anyone who can triage, can delete it for
  good from its comment's ⋯ menu; its place then reads as missing. The [Issues API](../api/issues.md#images) has how to add one without the
  box.
- **References** link in conversations (issues, pull requests, comments, release notes): `#12` and
  `owner/repo#12`, `@login`, and commit ids. In a repository's files they stay text, as on GitHub.
- **Code** in a fenced block with a language (` ```rust `, `ts`, `sh`, `yaml`, `diff` and the
  rest) is highlighted with the same grammars and colors as the file view; common aliases such as
  `shell`, `console`, `typescript` and `yml` work. A block without a language stays plain, a
  ` ```mermaid ` block draws its diagram, and a review comment's ` ```suggestion ` block
  shows the change it proposes. Highlighting stops after 128 KiB of code in one document; the rest
  shows plain.

## Text the page doesn't show

An agent reads Markdown as it was written, and some of that isn't on the page: an HTML comment, or a link definition that
nothing uses. Where a file, an issue, a comment or a release has some, **has hidden text** stands beside it and opens
to the words. Templates and tools often leave notes this way, so most mean nothing by it. Letters written so that only
software can read them are drawn where they stand, as `hidden: “…”`. An image's description isn't counted.

## Related

- [Repositories](repositories.md)
- [Issues](issues.md)
- [Pull requests](pull-requests.md)
