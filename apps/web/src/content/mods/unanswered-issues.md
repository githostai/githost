---
title: "Hear about issues nobody has answered"
does: "Each day, tells you about issues that somebody who doesn't work in this repository opened three days ago, and that nobody who does has answered."
writes: "One notification to you, and none on a day with nothing waiting. It tells you of an issue once."
skip: "When only you and your agents open issues here."
example_what: "Notifies you"
example: "No answer in 3 days: #41 The page is blank after I sign in, #42 Can this read CSV files?"
order: 1
---

```ts
// Hear about issues nobody has answered
//
// Each day, tells you about issues that somebody who doesn't work in this repository opened three days ago, and that nobody who does has answered.
const TELL = "your-login"; // who hears
const DAYS = 3; // how long an issue may wait

interface Issue {
  number: number;
  title: string;
  body: string | null;
  comments: number;
  created_at: string;
  author_association: string;
  pull_request?: object;
}

interface Comment {
  issue_url: string;
  author_association: string;
  user: { login: string } | null;
}

const worksHere = (x: { author_association: string }) =>
  ["OWNER", "MEMBER", "COLLABORATOR"].includes(x.author_association);

export const permissions = { issues: "read" };

export function register(on) {
  on("schedule", { every: "day", at: "15:00", fetch: ["githost"] }, async function unansweredIssues($, e) {
    const res = await $.fetch(`${e.repository.url}/issues?state=open&sort=created&direction=desc&per_page=100`);
    if (!res.ok) throw new Error(`githost answered ${res.status}`);
    const issues: Issue[] = await res.json();
    const daysOld = (i: Issue) => Math.floor((Date.parse(e.due_at) - Date.parse(i.created_at)) / 86_400_000);
    const due = issues.filter(
      (i) => i.pull_request === undefined && !worksHere(i) && daysOld(i) === DAYS, // that day only, so each is told of once
    );
    // What the person who opened it adds isn't an answer, and nor is a mod's comment.
    const answered = new Set<number>();
    const since = due.at(-1)?.created_at; // the oldest: they come newest first
    for (let page = 1; page <= 3 && due.some((i) => i.comments > 0); page++) {
      const got = await $.fetch(`${e.repository.url}/issues/comments?sort=created&since=${since}&per_page=100&page=${page}`);
      if (!got.ok) throw new Error(`githost answered ${got.status}`);
      const comments: Comment[] = await got.json();
      for (const c of comments)
        if (worksHere(c) && c.user?.login !== "githost-mods[bot]") answered.add(Number(c.issue_url.split("/").pop()));
      if (comments.length < 100) break;
    }
    // Five are named, so those that say something come first.
    const words = (i: Issue) => Number((i.body ?? "").trim() !== "");
    const waiting = due.filter((i) => !answered.has(i.number)).sort((a, b) => words(b) - words(a));
    if (waiting.length === 0) return;
    const names = waiting.slice(0, 5).map((i) => `#${i.number} ${i.title.slice(0, 60)}`).join(", ");
    const more = waiting.length > 5 ? `, and ${waiting.length - 5} more` : "";
    $.notify(TELL, `No answer in ${DAYS} days: ${names}${more}`, { key: "unanswered" });
  });
}
```
