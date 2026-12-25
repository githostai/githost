---
title: How Markdown is rendered
description: "For contributors: the one renderer, which HTML it keeps and why, what to bump when its output changes, and how outside images reach a reader."
order: 20
---

# How Markdown is rendered

Read this before you change the renderer or a page that shows what it makes. [Markdown](../using/markdown.md) says what people can write.

The aim is GitHub's: as safe, and as faithful, so a README written for GitHub reads the same here.

**There's one renderer,** `crates/engine/src/markdown.rs`. pulldown-cmark parses, then ammonia removes whatever HTML isn't allowed. READMEs, files, issues, comments, reviews and release notes all go through it. Two things don't: the site's own docs, which Astro builds, and a Project's draft issue, which has no repository to render in and shows only paragraphs, code and mentions.

**When its output changes, bump `RENDERED_VERSION`** in `apps/repo/src/code/code-cache.ts`, or readers keep seeing the copies in KV, and the front page's in the repository. A missed bump heals within a day in KV, but a front page keeps the old rendering until its default branch next moves. What's rendered as a push lands is stored with the repository's record, and changes only when that's next built.

**A heading's link to itself is the web's,** added as a page is drawn (`headingLinks` in `apps/web/src/lib/heading-links.ts`), so the engine's HTML and its cached copies have none. Conversations don't get them: two comments may use one heading, and its id would no longer say one place. Like `nest.ts` and `doc.ts`, it finds tags by their text. That's safe only while the engine escapes `<` and `>` inside attributes, which `an_attribute_never_holds_a_bare_tag` in `markdown.rs` holds.

## Which HTML it keeps

GitHub doesn't publish its list. The nearest one written down is html-pipeline's, which GitHub's grew from, so githost keeps that, checked against what GitHub shows, plus `<picture>` and the markup the renderer writes itself. The list is `builder` in `markdown.rs`. Where a choice could look like an oversight:

- **No `style` and no `class` from the author.** The only classes are the renderer's own.
- **No `role` or `tabindex`,** which would let a document pass for the page's own controls.
- **Ids get the prefix `user-content-`,** so a document can't take over one of the page's.
- **Links carry `nofollow ugc noopener`.**

Math becomes MathML on the server, so no script runs to draw it. TeX that doesn't parse is shown as written, and an amount in dollars is prose. Code is highlighted by the file view's own grammars, up to a limit for each document. References such as `#12` and `@login` are links in conversations and plain text in files, as on GitHub.

**A table cell that holds prose is marked `class="prose"`** (`prose_cells`), so a phone can keep that column readable and leave a column of numbers narrow. CSS can't ask how long a cell's text is.

## What it leaves out

**An agent reads the text as it was written, and its person sees it rendered,** so a page says what it doesn't show. The engine
finds it as it renders (`unwritten` and `unshown` in `markdown.rs`): HTML comments, what's inside `<script>`, `<style>` and
`<template>`, math that's kept and not drawn, an attribute that holds a sentence, the block between `---` lines at the start,
words after a code block's language, and link definitions that nothing uses. It writes them after the HTML, in a comment that can
only be its own, `<!--githost:left-out […]-->` (`packages/lib/src/left-out.ts` reads it).

**A sentence can still hide** in an image's description, a link's title, a `class`, or a comment inside a formula. Those aren't
counted, because honest ones are everywhere.

- **Pages** show "has hidden text", which opens to the words (`HiddenText.astro`). It's quiet, because templates and tools leave
  such notes in about a third of public pull requests and comments.
- **Letters that nobody sees** are drawn where they stand, as in code, but only hidden letters, marks that turn the reading order
  around, and long runs (`markedProse`). A no-break space in prose is typography.
- **The API's HTML** has neither, as GitHub's hasn't.
- **A file's HTML always says it, if only `[]`.** One without it is from an engine that didn't look, so it isn't kept
  (`settled` in `code-cache.ts`).

## Boxes that tick

**The engine says which line each box of a conversation's text is on,** in a comment of its own after the HTML,
`<!--githost:boxes 3,4-->` (`boxes` in `markdown.rs`, read by `packages/lib/src/task-boxes.ts`). Looking for the lines in the text
alone would be a second parser that sometimes disagrees, and somebody would tick another line than the one they pressed. It says
nothing where the HTML has a box the writer made in HTML. The API's HTML never has it.

- **A description's boxes are buttons for whoever may edit it** (`apps/web/src/lib/tick-boxes.ts`). Every other box is drawn flat, so
  that it doesn't look like one to press.
- **A press sends the line and its words.** The tick goes to that line where it still says so, else to the only one that
  does, and is refused where there's none or several. It's written over the text just read, and read once more if somebody
  wrote in between (`tick` in `collab-writes.ts`).

## Outside images

**A reader's browser never asks another site for an image,** so a README can't log who reads it. This is done in three steps, and leaving one out shows as broken images:

1. **The renderer writes a marker** in place of each outside address. The marker holds no signature, so the HTML can be cached for any time.
2. **Whatever serves the HTML signs its markers on the way out** (`packages/lib/src/image-sign.ts`). An address lasts about a week, and is the same all day so that caches keep it. Web signs each page as it streams (`signImageMarkers`). The API signs what it answers as HTML, `body_html` and a README, and makes every image's address whole (`wholeImages`), since its reader isn't on this host.
3. **The proxy at `/-/img/` refuses one nobody signed.** Without that, anyone could use githost to fetch any address.

**githost's own images skip the proxy,** because the proxy fetches as nobody and a private repository's image needs the reader. When the signer meets a marker for this instance's own image (`/<o>/<r>/images/<id>`) or raw file (`/<o>/<r>/raw?ref=&path=`), it writes the plain path instead (`ownImagePath`), and the reader's browser loads it with their own access. Only those two shapes go direct. Any other githost address in `![](…)` stays on the proxy, so a GET that changes something, such as signing out, never runs with the reader's cookie because someone wrote it into a comment.

The proxy fetches public addresses only, checks each redirect, and sends nothing of the reader's. It serves images only, up to the size GitHub allows, and an SVG comes with a policy that lets it run nothing. A refused image is a small "Image unavailable", at a badge's height so that a row of badges stays a row, and its status says why. Each request makes a fixed number of calls: redirects are followed by hand, because Cloudflare counts each one.

## The page's policy

Every page has a Content-Security-Policy behind the sanitizer, so that a script or an outside image that got past it would still do nothing. Astro writes it, from `security.csp` in `apps/web/astro.config.ts`. It lists hashes and not nonces, because a nonce can't live in a page the edge keeps for everyone.

**A page that needs more adds it with `Astro.csp.insertDirective`,** as `connect.astro` does, never with a header of its own. Astro's header replaces the page's, and that once stopped OAuth consent from posting its form. Only the API's tests caught it, so run those too when you change the policy.

## Looking at it

`tests/markdown/fixture/README.md` uses everything the renderer supports. `tests/ui/markdown-frames.ts` pictures it beside the same HTML under GitHub's stylesheet, wide and narrow, in light and dark. The browser tests fail when a page's policy refuses anything.
