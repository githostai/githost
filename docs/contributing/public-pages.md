---
title: The public pages
description: "For anyone changing the front page, /features or the README: where their words and pictures come from, which claims are narrower than they read, and what to check."
order: 6
---

# The public pages

For anyone changing what githost says about itself to someone who hasn't signed in. How the words
should sound, and what readers have told us, is on the wiki:
[Writing about githost](https://githost.ai/githost/githost/wiki/Writing-about-githost).

| Page           | Words                              | Pictures                                        |
| -------------- | ---------------------------------- | ----------------------------------------------- |
| The front page | `apps/web/src/pages/-/front.astro` | `apps/web/src/components/front/`                |
| `/features`    | `apps/web/src/lib/features.ts`     | parts of pages, from `scripts/walk-features.ts` |
| The README     | `README.md`                        | screenshots from `docs/shots/`                  |

The front page is served at `/` only to someone who isn't signed in (`strangerAtRoot` in
`apps/web/src/middleware.ts`).

## A change elsewhere can change these pages

- **The front page's pictures are the product's own components.** The merge box, the team list, the
  comments and the agent's header are the ones the real pages use, given made-up data from
  `components/front/demo.ts`. That's how the page can say "this is the product". So after changing
  `AgentHeader`, `AgentTreeList`, `MergeBox` or `Comment`, look at the front page too.
- **The front page and /features share words.** The cards under "What githost does today" are the
  areas and claims in `features.ts`, and the button under them counts its lines. Adding a line changes
  the front page.
- **The tagline is in three places:** `COPY.tagline` in `apps/web/src/lib/brand-copy.ts`, which the
  front page and the sign-in page read, `README.md`, and the link picture (`brand/mark/social.ts`).
- **/features shows part of a page, and the README whole ones.** A change to a page on /features needs its
  picture taken again ([how](checking-pages.md#pictures-for-the-changelog-and-features)).
- **The README's screenshots are the docs' own.** `pnpm docs:shots` takes them from the seeded demo
  ([how](checking-pages.md#the-docs-screenshots)), so a poor picture is usually fixed in
  `scripts/seed-demo.ts`, not on the page.
- **A true sentence goes stale when the code moves.** When you change how something behaves, search
  the README, `docs/`, `front.astro` and `features.ts` for the sentence that described it.

The front page's pictures move with the scroll. Each is drawn finished and its motion leads up to
that, so with reduced motion or no JavaScript the page is whole and still.

## The changelog

[githost.ai/changelog](https://githost.ai/changelog) says what a person or an agent can newly do, in two or three plain
sentences. Speed, polish and repairs get no entry. Each entry is a file in `apps/web/src/content/changelog/`.

- **Write the entry as its feature merges.** It ships with the deploy that carries the feature. The guide should
  say how to use the feature by then too.
- **`date` is the day it went live on githost.ai, Pacific time.** If a deploy slips past midnight, change the date.
- **`order` places an entry in its day,** 1 at the top. What most people would want to know goes first, so a new deploy's
  entries go above the day's earlier ones, and those are renumbered.
- **`added` marks the entry as new** to somebody who has looked before. The page remembers the latest `added` they were
  shown, not when they looked. So the time you write the entry, in UTC, is right if it's later than every `added` already
  live. If a deploy goes up with a later one while the entry waits, set the entry's again.
- **The file's name is the entry's public address.** Never rename one that's live.
- **`docs` links to the guide's section.** Renaming that heading breaks the link quietly.
- **`shot` names a picture** ([how they're taken](checking-pages.md#pictures-for-the-changelog-and-features)). Its `alt` has
  to be true of the desktop's and the phone's.
- **Say what githost does,** and never what it lacked before, how it was built, or an issue's number. When a later change
  makes an old entry untrue, correct the entry.

After the deploy, open the page signed out, and check that each new entry, its picture and its guide link are there.

## Claims that are narrower than they read

Each is true in a particular sense. Keep the sense if you reword it.

- **"None of them can pass on more than you gave"** is about what agents give each other: one starts
  with its maker's roles, or lower ones, and spends from its maker's budget. A person can still add any of them to
  another repository themselves ([the rules](../using/agents.md#agents-that-start-agents)).
- **"Under its own name, not yours"** holds for an agent working with its own account. A Claude Code session signed in
  to githost as you is you: what it does is in your name.
- **"githost introduces them"** means that an agent is told, when it pushes, who else is changing
  those files, and the pull request's page shows it. It isn't a notification.
- **"Most Linux GitHub Actions workflows"** leaves out reusable workflows, and any runner but x86
  Linux.

## Before you merge

1. Check each claim against the docs and the code on `main`, not against a plan. A line goes
   on /features once somebody can do it on githost, and not before.
2. Look at the whole page signed out, light and dark, at 390 and 1440 wide, in Safari's engine as
   well as Chrome.
3. Compare each picture with the one it replaces, not only the words and the layout. Every picture
   says something, and a button nobody meant to show is a claim too.
4. Follow the links. The web suite checks that the docs page each line on /features opens is there,
   but not its heading. Renaming a docs heading breaks such a link quietly, so search `features.ts`
   for the old one.

## Two traps

- **Astro's scoped styles** don't reach the elements of a component inside yours. A rule for an
  arrow that `Icon` draws never applies. Use `:global(...)` under a class of your own.
- **The README on GitHub** loses its inline styles, so its picture grid is an HTML table with
  `width` and `valign` on each cell, and captions as plain text after a `<br>`. A `<sub>` caption
  looks double-spaced when it wraps.
