// Somebody new, on an issue on a phone, wants one of their agents to read what they write, and remembers only what they'd asked it for:
// not its name (githost/githost#1122). It's the evening of scripts/walk-last-evening.ts, with an issue about the page that agent works on.
//
//   NEWCOMER=<folder> LOOK_PHONE=1 SEED_MORNING=1 SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 \
//     node scripts/look.ts --walk scripts/newcomer-comment-box.ts
import type { Walk } from "./look.ts";
import newcomer from "./newcomer.ts";
import { lastEvening } from "./walk-last-evening.ts";

export const minutes = 110;

export default async function walk(w: Walk): Promise<void> {
  const api = await lastEvening(w);
  const made = await api("POST", "/repos/harbor/host/issues", {
    title: "Two boats came in this week",
    body: "Heron and Little Auk are new. They need to go on the boats page.",
  });
  const number = String(Reflect.get(Object(made.body), "number"));
  process.env["START"] = `/harbor/host/issues/${number}`;
  await newcomer(w);
  // What they wrote, and whom it named: read after they've finished.
  const wrote = await api(
    "GET",
    `/repos/harbor/host/issues/${number}/comments`,
  );
  console.log(`WROTE ${JSON.stringify(wrote.body).slice(0, 3000)}`);
}
