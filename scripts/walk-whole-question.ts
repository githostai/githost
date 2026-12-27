// An agent reports, and asks further down (githost#1160): Home shows both, so nobody reads "it's pushed" and closes a
// question they never saw. One asks in a comment, one in a message with a numbered list, and one at great length. No model
// runs.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-whole-question.ts
import type { Walk } from "./look.ts";
import { hear, sessionToken, tool, turn, type Team } from "./play-agent.ts";

export const minutes = 12;
const REPORT =
  "@mara: the camp page is pushed to `main` as ce65494 (`camp/index.html` only; `camp/style.css` and `studio/` untouched).";
const FACTS = "Every price and time on it is from your notes.";
const DATE =
  '**Please check one date before parents see it:** the notes say "Saturday, June 13" for the visit, but June 13, 2027 is a Sunday. Tell me which date is right and I\'ll change the line.';
const LIST =
  "Which color should the boats' covers have?\n\n1. Red, as the old ones\n2. Blue, as the flag\n\nI'd take the second.";
const LONG = "The harbor's old books give each berth another name. ".repeat(12);

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const issue = seed.issues["hosted"];
  if (issue === undefined) throw new Error("the seed has no `hosted` issue");
  const comments = (markdown: string) => ({
    name: "comment",
    args: { repo: "harbor/host", number: issue, markdown, asks: true },
  });
  const asks = {
    "tide-tables": comments([REPORT, FACTS, DATE].join("\n\n")),
    "floor-queue": {
      name: "send",
      args: { to: "mara", text: LIST, asks: true },
    },
    "pack-upkeep": comments(
      [`@mara: the berths are listed.`, LONG, LONG, DATE].join("\n\n"),
    ),
  };
  for (const [name, { name: does, args }] of Object.entries(asks)) {
    // What she asked for herself comes first, and only the first few have a whole row (lib/home/waiting.ts).
    const set = await fetch(`${base}/api/v3/users/harbor/${name}/goal`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sentence: `See to ${name}'s part.` }),
    });
    if (!set.ok) throw new Error(`${name}'s goal: ${await set.text()}`);
    const token = await sessionToken(team, name);
    await hear(team, token);
    await turn(team, token, name, "working");
    await tool(team, token, does, args);
    await turn(team, token, name, "over");
  }
  const row = (name: string) =>
    page.locator(".wt-row", {
      has: page.locator(`.wt-name[title="harbor/${name}"]`),
    });
  const says = async (name: string, words: string): Promise<string> => {
    let said = "";
    for (let i = 0; i < 30; i++) {
      await page.goto(`${base}/`);
      said =
        (await row(name).count()) === 0
          ? ""
          : (await row(name).innerText()).replace(/\s+/g, " ");
      if (said.includes(words)) break;
      await page.waitForTimeout(1_500);
    }
    return said;
  };
  const visit = await says("tide-tables", "Please check one date");
  check(
    "a comment's report and its question are both there",
    visit.includes("The camp page is pushed to main") &&
      visit.includes(FACTS) &&
      visit.includes("Tell me which date is right"),
    visit,
  );
  const color = await says("floor-queue", "Which color");
  check(
    "a message keeps its list, with the numbers",
    color.includes("I'd take the second.") &&
      (await row("floor-queue").locator("ol > li").count()) === 2,
    color,
  );
  const berths = await says("pack-upkeep", "Please check one date");
  check(
    "a long one has its question, and says how much more there is",
    berths.includes("3 more paragraphs") && !berths.includes("old books"),
    berths,
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`Home fits ${String(width)}`, over <= 0, over);
      for (const name of ["tide-tables", "pack-upkeep"]) {
        await row(name).scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    }
  await row("pack-upkeep")
    .getByRole("link", { name: /3 more paragraphs/ })
    .click();
  await page.waitForURL(/#issuecomment-/);
}
