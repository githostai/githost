---
title: "Read what landed each Monday"
does: "Every Monday, opens one issue listing the pull requests merged and the issues finished in the week before."
writes: "One issue a week, and none after a week when nothing landed. It closes the one from the week before."
skip: "When changes are pushed straight to the default branch: it lists pull requests and issues, not commits."
example_what: "Opens the issue “What landed in the week of March 2”"
example: "Pull requests merged\n#41 Faster search in long lists\n#38 Fix the sign-in loop on phones\n\nIssues closed as done\n#36 Say which file is too large"
order: 2
---

```ts
// Read what landed each Monday
//
// Every Monday, opens one issue listing the pull requests merged and the issues finished in the week before.
interface Item {
  number: number;
  title: string;
  closed_at: string | null;
  state_reason: string | null;
  pull_request?: { merged_at: string | null };
}

const TITLE = "What landed in the week of ";

// A title is somebody's words: shown as they are, with no link, formatting or mention made of them.
const plain = (title: string) => title.replace(/[\\`*_[\]<>]/g, "\\$&").replaceAll("@", "@\u200b");

export const permissions = { issues: "write", pull_requests: "read" };

export function register(on) {
  on("schedule", { every: "week", at: "07:00", fetch: ["githost"] }, async function whatLanded($, e) {
    const read = async (query: string): Promise<Item[]> => {
      const res = await $.fetch(`${e.repository.url}/issues?per_page=100&${query}`);
      if (!res.ok) throw new Error(`githost answered ${res.status}`);
      return res.json();
    };
    const since = new Date(Date.parse(e.due_at) - 7 * 86_400_000).toISOString();
    const inWeek = (at: string | null | undefined) => typeof at === "string" && at >= since;
    const closed = await read(`state=closed&sort=updated&since=${since}`);
    const merged = closed.filter((i) => inWeek(i.pull_request?.merged_at));
    const finished = closed.filter(
      (i) =>
        i.pull_request === undefined &&
        i.state_reason === "completed" &&
        inWeek(i.closed_at) &&
        !i.title.startsWith(TITLE),
    );
    if (merged.length + finished.length === 0) return;

    const mine = await read(`state=open&creator=${encodeURIComponent("githost-mods[bot]")}`);
    const last = mine.find((i) => i.title.startsWith(TITLE));
    const list = (heading: string, items: Item[]) =>
      items.length === 0
        ? []
        : [`### ${heading}`, "", ...items.map((i) => `- #${i.number} ${plain(i.title)}`), ""];
    const body = [
      ...list("Pull requests merged", merged),
      ...list("Issues closed as done", finished),
      ...(closed.length === 100 ? ["More changed that week than this could read, so some may be missing."] : []),
    ].join("\n");
    const week = new Date(since).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
    const res = await $.fetch(`${e.repository.url}/issues`, {
      method: "POST",
      body: JSON.stringify({ title: TITLE + week, body }),
    });
    if (!res.ok) throw new Error(`githost answered ${res.status}`);
    if (last !== undefined)
      await $.fetch(`${e.repository.url}/issues/${last.number}`, {
        method: "PATCH",
        body: JSON.stringify({ state: "closed", state_reason: "completed" }),
      });
  });
}
```
