---
title: "Tell people when work on their issue is out"
does: "When you publish a release, tells people which of their open issues it has work on, so they can look and close them."
writes: "One notification a release to each person assigned to an open issue that a commit in the release names, such as #12. Where nobody is assigned, whoever wrote those commits hears instead. You aren't told of a release you publish yourself."
skip: "When your commits don't name issues, or merging closes every issue that's done."
example_what: "Notifies mona"
example: "v1.4 is out, with work on #12 and #15. Look at each, and close it if it's done."
order: 2
---

```ts
// Tell people when work on their issue is out
//
// When you publish a release, tells people which of their open issues it has work on, so they can look and close them.
export const permissions = {};

export function register(on) {
  on("release.published", {}, function workIsOut($, e) {
    const yours = new Map(); // each person's issues
    for (const i of e.issues) {
      if (i.state !== "open") continue;
      const people = i.assignees.length > 0 ? i.assignees : i.commits.map((c) => c.author.login);
      for (const who of new Set(people)) if (who !== null) yours.set(who, [...(yours.get(who) ?? []), `#${i.number}`]);
    }
    // A run may tell 250 people.
    for (const [who, all] of [...yours].slice(0, 250)) {
      const named = all.length > 10 ? [...all.slice(0, 10), `${all.length - 10} more`] : all;
      const names = named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : named[0];
      const look = all.length > 1 ? "Look at each, and close it if it's done." : "Look at it, and close it if it's done.";
      $.notify(who, `${e.release.tag_name.slice(0, 60)} is out, with work on ${names}. ${look}`);
    }
  });
}
```
