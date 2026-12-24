---
title: "Ask for more when an issue says too little"
does: "When somebody who doesn't work in this repository opens an issue with hardly a word in it, asks them to tell you more."
writes: "One comment on such an issue, as it's opened, and none on the others. A title that asks a question is enough by itself."
skip: "When your issues are often only a title, or a template already asks for this."
example_what: "Comments on #41"
example: "Thank you for writing. If you can, tell us a bit more. If something went wrong, say what you did and what happened instead. If it's a question or an idea, say what you're hoping to do."
order: 3
---

```ts
// Ask for more when an issue says too little
//
// When somebody who doesn't work in this repository opens an issue with hardly a word in it, asks them to tell you more.
const ENOUGH = 60; // characters, title and text together, that need no question
const ASK =
  "Thank you for writing. If you can, tell us a bit more. If something went wrong, say what you did and what happened instead. If it's a question or an idea, say what you're hoping to do.";

export const permissions = { issues: "write" };

export function register(on) {
  on("issues.opened", { from: "anyone" }, function askForMore($, e) {
    const works = ["OWNER", "MEMBER", "COLLABORATOR"].includes(e.issue.author_association);
    // An issue form or template leaves headings and comments behind: only what somebody wrote counts.
    const wrote = (e.issue.body ?? "").replace(/<!--[\s\S]*?-->|^#+ .*$/gm, "").trim();
    const title = e.issue.title.trim();
    // "Does this run on Windows?" says it all, with nothing under it.
    if (works || /[?？]$/.test(title) || title.length + wrote.length >= ENOUGH) return;
    $.comment({ issue: e.issue.number }, ASK);
  });
}
```
