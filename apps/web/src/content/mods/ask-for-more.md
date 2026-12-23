---
title: "Ask for more when an issue says too little"
does: "When somebody outside opens an issue with hardly a word in it, asks what they did, what they expected and what happened."
writes: "One comment on such an issue, as it's opened, and none on the others."
skip: "When your issues are often only a title, or a template already asks for this."
example_what: "Comments on #41"
example: "Thank you for writing. So that somebody can look into it, could you say what you did, what you expected, and what happened instead?"
order: 3
---

```ts
// Ask for more when an issue says too little
//
// When somebody outside opens an issue with hardly a word in it, asks what they did, what they expected and what
// happened.
const ENOUGH = 80; // characters under the title that need no question
const ASK =
  "Thank you for writing. So that somebody can look into it, could you say what you did, what you expected, and what happened instead?";

export const permissions = { issues: "write" };

export function register(on) {
  on("issues.opened", { from: "anyone" }, function askForMore($, e) {
    const works = ["OWNER", "MEMBER", "COLLABORATOR"].includes(e.issue.author_association);
    // An issue form or template leaves headings and comments behind: only what somebody wrote counts.
    const wrote = (e.issue.body ?? "").replace(/<!--[\s\S]*?-->|^#+ .*$/gm, "").trim();
    if (works || wrote.length >= ENOUGH) return;
    $.comment({ issue: e.issue.number }, ASK);
  });
}
```
