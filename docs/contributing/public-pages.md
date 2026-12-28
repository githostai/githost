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

- **The front page's pictures are the product's own components.** What each agent says, Home's list of
  what you asked for, the comments and the agent's header are the ones the real pages use, given made-up
  data from `components/front/demo.ts`. That's how the page can say "this is the product". So after
  changing `AgentHeader`, `AgentStatus`, `Yours` or `Comment`, look at the front page too.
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

### At each deploy

Whoever runs the deploy says which commit they've picked, and when it's live. Whoever keeps the changelog does the rest.

1. **While changes land on `main`,** read what each one says to people, in the code and not only in the message that announces
   it. Write its entry and its guide words then. A second change to the same thing joins the first one's entry, and a change to
   something already live adds "Since December 25, …" to the live entry.
2. **When the commit is picked,** read `git log --no-merges <the live commit>..<the pick>` by its subjects, and
   `git diff <your last commit>..<the pick> -- docs/using docs/start docs/api apps/web/src/content` for guide words that others
   changed. Look for what landed late, and for words on `main` about something that isn't in the pick. Set each entry's `date`,
   and check that no two of the day have the same `order`, since no test does.
   Where an entry tells people to update something, such as `githost-runner`, ask whoever publishes it whether the version it
   needs can be installed that day. If not, say what works with the one they have.
3. **Send at most one commit of words on top of the pick,** or say that there's nothing to add. What misses it can go up with the
   next website upload.
4. **When it's live, read it on githost.ai signed out:** the entries on the page and in its feed, the changed guide pages at 390
   and 1280, light and dark, and each guide link in the changelog, down to its heading.
5. **Say on the changelog's issue what you read, and what nobody has seen working yet.** An entry written from the code is a
   claim until somebody tries it on githost.ai. Ask who will, and correct the words by what they find.

**When live words are wrong in a way that could hurt somebody,** tell whoever runs the deploys at once, before the new wording is
ready. Mend it on a branch from the live commit, touching only the words, so that it can go up as the website alone. Then bring the
same change to `main`, where the words may already differ. On December 25, 2026 the guide said that a leaked secret an agent had saved
in a file was gone once the agent's machine was off, and a trial with real agents showed that the file came back.

**What `main` says may not be true of githost.ai yet.** A website-only upload is built from the live commit and the few commits it
needs, never from `main`.

## Claims that are narrower than they read

Each is true in a particular sense. Keep the sense if you reword it.

- **"None of them can pass on more than you gave"** is about what agents give each other: one starts
  with its maker's roles, or lower ones, and spends from its maker's budget. A person can still add any of them to
  another repository themselves ([the rules](../using/agents.md#agents-that-start-agents)).
- **"Under its own name, not yours"** holds for an agent working with its own account. A Claude Code session signed in
  to githost as you is you: what it does is in your name.
- **"githost introduces them"** means that an agent is told, when it pushes, who else is changing
  those files, and its pull request gets a check that says so. It isn't a notification.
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
