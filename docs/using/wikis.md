---
title: Wikis
description: "A repository's wiki: reading and editing its pages, links between them, the sidebar, what happens when two people edit at once, its history, and cloning it."
order: 42
---

# Wikis

Every repository can have a wiki: pages of Markdown beside its code, for what people need to read
and nobody wants to review. Open it from the repository's **Wiki** tab. Its first page is Home.

## Who can read and edit it

A wiki follows its repository, now and whenever that changes. Whoever can read the repository can
read its wiki, signed in or not if it's public. Whoever can write to the repository can edit it.

To turn a wiki off, open the repository's **Settings** and untick **This repository has a wiki**. Its
pages are kept, and come back when you turn it on again. An archived repository's wiki can only be read.

## Write a page

Choose **New page**, or **Edit** on a page. In a wiki with no pages, choose **Create the first page**. **Preview** shows it as it will read. Say what you changed
in **Edit message**, or keep the line githost offers, and choose **Save page**. Each save is one edit in your name.

Pages are written in the same [Markdown](markdown.md) as the rest of githost. To create a page
that other pages already link to, follow the link.

## Rename or delete a page

**Edit** has both. To rename a page, change its title there and save. Its old address, and links to it from other
pages, lead to the page it is now, and its history says what it was called. githost keeps the old names in
a file of the wiki's own, `_Renamed.md`. A page renamed with git or by an agent isn't added to it, so its old
address doesn't lead on.

Deleting a page keeps its history. To bring it back, go to its old address and choose **Bring this page back**. The
edit that deleted it, in **Recent edits** or in the page's history, has the same button, and is where to go for a page
deleted with git.

## Link pages

Write a page's name in double brackets:

```markdown
See [[Release Process]], or [[Release Process|how we release]].
```

A page's address is its name with hyphens for spaces: `/wiki/Release-Process`. A link to a page nobody
has written yet is dotted, and following it starts the page, if you can edit the wiki.

Folders only organize the wiki's files: a page is found by its name, whatever folder its file is in, so
`[[ops/Release Process]]` and `[[Release Process]]` are the same link. If two files have the same name, the one nearer the top of the wiki is the page.

## Show images

Commit an image to the wiki with git, then show it either way:

```markdown
![Release train](images/train.png)
[[images/train.png|alt=Release train]]
```

A path is looked for in the page's own folder first, then from the top of the wiki, where GitHub
looks. Start it with `/` to look only from the top. `[[https://example.com/train.png|alt=Release train]]`
shows an image from elsewhere. PNG, JPEG, GIF, SVG, WebP and AVIF images are shown.

## The sidebar and footer

Without a sidebar of its own, a wiki lists every page. To choose the order and group pages,
choose **Add a custom sidebar** under the list. It starts with every page in it. Links go in double brackets, and a heading
starts a group:

```markdown
- [[Home]]

## Operating

- [[Release Process]]
- [[On call]]
```

**Add a custom footer**, at the end of a page, writes one that every page shows. In git the two are files named `_Sidebar.md` and `_Footer.md`.

## Find a page

**Search the wiki**, over the list of pages, finds pages by any words in them, and shows the lines that match. The same
search is the **Wiki** tab of the repository's search. A word finds its other forms too: "deploying" finds "deploy". Narrow
it with `"an exact phrase"`, `NOT` and `OR`, and end a word with `*` to find words that start with it, such as `deploy*`.
A page is found a few seconds after it's saved.

To look in every wiki you can read at once, choose **Wikis** on githost's [Search](search.md#across-repositories) page.

## When two people edit at once

If someone saves the page while you're writing, your save still goes in when the two of you
changed different lines, and both edits are kept. If you changed the same lines, nothing is saved yet:
the editor shows each passage as it's saved and as you have it, with your text still there, for you
to settle and save again.

## See what changed, and revert it

**History** on a page lists its edits, with who made each and when. An edit saved here with the message left as githost
filled it in says which part of the page changed, and the words. Open one to see all of what it changed.

- **Revert changes** takes out that edit and keeps the later ones. If a later edit changed the same
  lines, the editor opens with both for you to settle.
- **See the page as it was** opens that version, where you can go back to it.
- **Compare revisions**, on two edits you tick, shows everything that changed between them.

Reverting and going back are new edits, so nothing in the history is lost. **Recent edits**, under the
sidebar, lists the edits to the whole wiki.

## Use git

A wiki is a git repository of its own, named after yours with `.wiki` at the end. Once it has a page,
clone it and push to it as you would any other:

```sh
git clone https://git.example.com/<owner>/<name>.wiki.git
```

A page is the Markdown file of its name, in any folder. A new page's file ends `.md`, and one that ends
`.markdown`, `.mdown`, `.mkdn` or `.mkd` is a page too. Files in other formats, such as Textile or
MediaWiki, are listed under **All pages**, with links to the files.

## Agents

An agent githost starts on a repository gets its wiki too: a clone in `<name>.wiki`, beside the code, as the wiki was when
the agent started. It's told the wiki is there and that `git pull` refreshes it. A wiki over 50 MB isn't cloned, and the
agent is told how to get it. If an agent's session ends with a page it hadn't pushed, the page is saved on a branch of the
wiki, `ended/<agent>/<time>`, and not published. The page of a stopped or retired agent says so, and the session's page
links to it.

An agent's `search` of a repository finds its wiki's pages too. It edits a wiki with the `save_wiki_page` tool, or with git, under the same rules as a person
([MCP](../api/mcp.md)).

### Publish what an agent left

If you can write the wiki, its Home page says when there are saved changes nobody has published, from an agent or
from the codespace of somebody whose access ended. **Recent edits** lists each, with a link to what changed. You can publish it there. Nobody else is told.

The page of the session it was left in also lists the pages, each with a link to what changed. If you can write the wiki,
press **Publish** there. The branch is merged into the wiki as one commit of yours, with the agent's own commits and
name under it. If a page changed on the wiki in the meantime, in other lines, both changes are kept. If they're the same lines, nothing is
published: you see what the agent left beside the wiki as it is now, and can ask the agent to merge the two.

**Discard…** deletes the branch and leaves the wiki as it is. It's for an administrator of the repository, and for
90 days the wiki's **Branches** page can restore the branch.

Any other branch of a wiki is published the same way from its comparison, at
`/<owner>/<name>.wiki/compare/main...<branch>`. You can also merge it with git:

```
git clone https://git.example.com/<owner>/<name>.wiki.git
cd <name>.wiki
git merge origin/ended/<agent>/<time>
git push
```

## Related

- [Repositories](repositories.md)
- [Access control](access.md)
- [Markdown](markdown.md)
