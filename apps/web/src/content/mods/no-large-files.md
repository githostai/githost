---
title: "Keep large files out"
does: "Refuses a push that adds a file over 10 MB, or makes one that big, before everybody who clones has to download it."
writes: "Which files are too large, and how to take them out of the push. In a push that changes over 1,000 files, only the first 1,000 are checked."
skip: "When your work is large files, such as video or data that belongs beside the code."
example_what: "Refuses a push that adds demo/walkthrough.mov"
example: "demo/walkthrough.mov is 48.2 MB, and files here stay under 10 MB.\nLeave it out, or attach it to a release, on the repository's Releases page. If you're pushing with git, take it out of the commit that adds it, since every clone downloads what any commit holds."
try_path: "demo/walkthrough.mov"
try_megabytes: "50"
order: 5
---

```ts
// Keep large files out
//
// Refuses a push that adds a file over 10 MB, or makes one that big, before everybody who clones has to download it.
const MOST = 10; // MB, on every branch

export const permissions = {};

export function register(on) {
  // partial: a push that changes over 1,000 files is judged by the first 1,000, and not refused for being long.
  on("pre-receive", { partial: true }, function noLargeFiles($, e, next) {
    // A change with a commit is what that commit holds and a later one took out or changed again: in the history all the
    // same. Those first: each file is named once, by the first commit to change.
    const first = new Map();
    for (const c of [...e.changes.filter((c) => c.commit), ...e.changes.filter((c) => !c.commit)]) {
      // A file that only moved is here already.
      if (c.status !== "R" && (c.size ?? 0) > MOST * 1_000_000 && !first.has(c.path)) first.set(c.path, c);
    }
    const large = [...first.values()];
    if (large.length === 0) {
      if (e.truncated) $.log("Only the first 1,000 files of this push were checked for their size.");
      return next(e);
    }
    const named = large
      .slice(0, 5)
      .map((c) => `${c.path}${c.commit ? ` in ${c.commit.slice(0, 7)}` : ""} is ${((c.size ?? 0) / 1_000_000).toFixed(1)} MB`)
      .join(", ");
    const more = large.length > 5 ? `, and ${large.length - 5} more` : "";
    const [it, commit] = large.length === 1 ? ["it", "commit that adds it"] : ["them", "commits that add them"];
    // What's wrong first, since git's last line shows only that. Then what to do about it, all on one line: whoever keeps
    // only git's last five lines has that one.
    return {
      refuse: `${named}${more}, and files here stay under ${MOST} MB.\nLeave ${it} out, or attach ${it} to a release, on the repository's Releases page. If you're pushing with git, take ${it} out of the ${commit}, since every clone downloads what any commit holds.`,
    };
  });
}
```
