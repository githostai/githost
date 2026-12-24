---
title: "Hear about issues nobody has answered"
does: "Each day, tells you about issues that somebody outside opened three days ago and nobody has commented on."
writes: "One notification to you, and none on a day with nothing waiting. It tells you of an issue once."
skip: "When only you and your agents open issues here."
example_what: "Notifies you"
example: "No answer in 3 days: #41 The page is blank after I sign in, #42 Can this read CSV files?"
order: 1
---

```ts
// Hear about issues nobody has answered
//
// Each day, tells you about issues that somebody outside opened three days ago and nobody has commented on.
const TELL = "your-login"; // who hears
const DAYS = 3; // how long an issue may wait

interface Issue {
  number: number;
  title: string;
  comments: number;
  created_at: string;
  author_association: string;
  pull_request?: object;
}

export const permissions = { issues: "read" };

export function register(on) {
  on("schedule", { every: "day", at: "15:00", fetch: ["githost"] }, async function unansweredIssues($, e) {
    const res = await $.fetch(`${e.repository.url}/issues?state=open&sort=created&direction=desc&per_page=100`);
    if (!res.ok) throw new Error(`githost answered ${res.status}`);
    const issues: Issue[] = await res.json();
    const daysOld = (i: Issue) => Math.floor((Date.parse(e.due_at) - Date.parse(i.created_at)) / 86_400_000);
    const waiting = issues.filter(
      (i) =>
        i.pull_request === undefined &&
        i.comments === 0 &&
        !["OWNER", "MEMBER", "COLLABORATOR"].includes(i.author_association) &&
        daysOld(i) === DAYS, // that day only, so each is told of once
    );
    if (waiting.length === 0) return;
    const names = waiting.slice(0, 5).map((i) => `#${i.number} ${i.title.slice(0, 60)}`).join(", ");
    const more = waiting.length > 5 ? `, and ${waiting.length - 5} more` : "";
    $.notify(TELL, `No answer in ${DAYS} days: ${names}${more}`, { key: "unanswered" });
  });
}
```
