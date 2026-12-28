---
title: How the docs are built
description: "For anyone writing or changing these docs: how a Markdown file becomes a page, why reading one runs no Worker, how search is built, and what to run after an edit."
order: 11
---

# How the docs are built

Every githost serves its docs at `/docs`, from the Markdown in `docs/` and `ARCHITECTURE.md`. They use githost's own
layout and design system, so going from the app to the docs doesn't feel like leaving.

## Writing a page

- **Where it goes:** the folder for its reader (`start`, `program`, `using`, `api`, `selfhost`, `contributing`). Each file
  has `title` (its name in the nav), `description` and `order` in its front matter. Add it to `docs/index.md`.
- **Links are paths between files,** such as `../api/auth.md`. They work as they are when someone browses the
  repository, and the build turns them into `/docs` addresses.
- **Headings are addresses.** Other pages and the code link to them, and search ranks by them, so renaming one can break
  a link or move a result.
- **A page says what githost does, and why.** Nothing about what it doesn't do yet, what's planned or what it will do:
  there's no end of things it isn't, and naming some tells a reader nothing about it.

After an edit, run `node --test test/docs.test.ts` in `apps/web`. It checks how links and screenshots are turned into a
page, that every API route a page names exists, and that what people type into search (`test/docs-queries.tsv`) finds
the right page. `test/ui.test.ts` builds the docs and follows every link and anchor. For the pictures, see
[the docs' screenshots](checking-pages.md#the-docs-screenshots).

## From a file to a page

A loader of ours reads the files (`apps/web/src/lib/docs/loader.ts`), and not Astro's `glob`, because of screenshots.
Astro imports a Markdown image's path as a file, and a screenshot is named by one path but kept as light, dark and phone
cuts. Ours hands Astro an `<img>` it leaves alone, and `html.ts` makes that a `<picture>` that follows the reader's theme.

Pages are prerendered, so reading one is a static file and runs no Worker. `astro.config.ts` says why they're built in
Node and not `workerd`.

Each page is also there whole, in Markdown, at its address and `.txt` (`/docs/using/ci.txt`). An agent's fetching tool sums up
a web page, and leaves out what it was sent there to copy, so give an agent this address. The file's own `.md`
address goes to the page, since a person who follows it from GitHub wants to read it.

The header depends on who's reading, so it's a server island (`DocsHeader.astro`), asked for after the page. Until it
comes, the page shows the signed-out header at the same size, so nothing moves.

## Search

The index is built with the site, one record for each heading's section, and bundled with the Worker (`index-build.ts`).
A search makes no subrequest, and its work is bounded by the size of the docs. It answers on the server without
JavaScript, and a small script adds results as you type. A match in a page's title counts most, then a heading, then the
text (`search.ts`).
