// Somebody judges their agent's finished work on its pull request, on a phone: its words lead to the work with its
// changes (githost#1097), the merge box doesn't sound as if githost had checked the work (githost#1099), and a table in its
// words can be read to its last column (githost#1100).
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-judge-the-work.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 15;
const AGENT = "tide-tables";
const REPO = "harbor/host";

const front = (hours: string): string =>
  `<!doctype html><title>Boat hire</title><h1>Boat hire</h1><p id="hours">${hours}</p>\n`;

const PRICES = `
| Boat | Half day | Day | Member half day | Member day |
| --- | ---: | ---: | ---: | ---: |
| Marigold | $49.50 | $88.00 | $44.50 | $79.00 |
| Kittiwake | $62.00 | $110.00 | $56.00 | $99.00 |
`;
const EARNED = `
| Boat | September | October | November | Total |
| --- | ---: | ---: | ---: | ---: |
| Marigold | $1,204.00 | $846.50 | $310.00 | $2,360.50 |
| Kittiwake | $1,870.00 | $1,122.00 | $496.00 | $3,488.00 |
| Sandpiper | $940.00 | $505.50 | $0.00 | $1,445.50 |
`;
const OPENS = `
| Boat | What its page says | Opens at |
| --- | --- | --- |
| Marigold | Seats four, with a small outboard and two pairs of oars | the north pier |
| Kittiwake | Seats six, and isn't rented for half a day in the winter | the slipway |
`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const token = await sessionToken(team, AGENT);
  const commit = (branch: string, more: Record<string, unknown>) =>
    tool(team, token, "commit_files", { repo: REPO, branch, ...more });
  // What everybody sees today, taken in by a pull request of its own.
  const files = {
    "hire/index.html": front("Summer hours: 9 to 6"),
    "hire/prices.csv": "boat,day\nmarigold,88.00\n",
  };
  await commit("agents/hire", {
    from: "main",
    message: "The boat hire's front page",
    edits: Object.entries(files).map(([path, content]) => ({
      path,
      base: null,
      content,
    })),
  });
  const first = await tool(team, token, "open_pull_request", {
    repo: REPO,
    head: "agents/hire",
    base: "main",
    title: "The boat hire's front page",
    body: `You can now see [the front page](${base}/${REPO}/blob/main/hire/index.html).`,
    reviewers: ["mara"],
  });
  await page.goto(`${base}/${REPO}/pull/${String(first["number"])}`);
  await page.locator(".btn-merge").click();
  await page.locator(".merge-box.merged").waitFor();
  const words = page.locator("#issue-body a", { hasText: "the front page" });
  check(
    "once merged, the link is the agent's own",
    (await words.getAttribute("href"))?.endsWith(
      "/blob/main/hire/index.html",
    ) === true,
    await words.getAttribute("href"),
  );

  await commit("agents/winter", {
    from: "main",
    message: "Winter hours",
    edits: [
      {
        path: "hire/index.html",
        replace: [
          { old: "Summer hours: 9 to 6", new: "Winter hours: 10 to 4" },
        ],
      },
      { path: "hire/prices.csv", replace: [{ old: "88.00", new: "79.00" }] },
    ],
  });
  const opened = await tool(team, token, "open_pull_request", {
    repo: REPO,
    head: "agents/winter",
    base: "main",
    title: "Winter hours on the front page",
    body: `You can now see the winter hours on [the front page](${base}/${REPO}/blob/main/hire/index.html), and [the till's prices](${base}/${REPO}/blob?path=hire%2Fprices.csv).\n${PRICES}\nWhat each boat earned:\n${EARNED}\nWhere each one opens:\n${OPENS}`,
    reviewers: ["mara"],
  });
  const at = `${base}/${REPO}/pull/${String(opened["number"])}`;
  const box = page.locator("#merge");
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const as = `${String(width)}-${colorScheme}`;
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(at);
      await box.getByText("Nothing blocks merging").waitFor();
      const says = (await box.innerText()).replace(/\s+/g, " ");
      check(
        `${as}: the box hands the judging over`,
        says.includes("Whether the work is right is for you to judge."),
        says.slice(0, 300),
      );
      check(
        `${as}: nothing says requirements`,
        !/requirements|Ready to merge/.test(says),
      );
      check(
        `${as}: it isn't green`,
        (await box.getAttribute("class"))?.includes("mb-ok") === false,
      );
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`${as}: the page fits`, over <= 0, over);
      await shot(`words-${as}`, true);
      await box.scrollIntoViewIfNeeded();
      await shot(`box-${as}`);
      const tables = page.locator("#issue-body table");
      for (let i = 0; i < 3; i++) {
        const t = tables.nth(i);
        const table = `document.querySelectorAll("#issue-body table")[${String(i)}]`;
        const past = await page.evaluate<number>(
          `${table}.scrollWidth - ${table}.clientWidth`,
        );
        const line = await page.evaluate<string>(
          `[${table}.previousElementSibling].filter((p) => p?.className === "table-goes-on" && getComputedStyle(p).display !== "none").map((p) => p.textContent).join("")`,
        );
        check(
          `${as}: table ${String(i)} is whole, or says what's past its edge`,
          width > 640 || past <= 1 || line !== "",
          { past, line },
        );
        if (line !== "") {
          await page
            .locator("#issue-body .table-goes-on:visible", { hasText: line })
            .first()
            .click();
          await page.waitForTimeout(700);
          const there = await page.evaluate<string>(
            `${table}.previousElementSibling.textContent`,
          );
          check(
            `${as}: at its end, the line above table ${String(i)} leads back`,
            there === "Back to the left",
            there,
          );
          await t.scrollIntoViewIfNeeded();
          await shot(`table-${String(i)}-moved-${as}`);
        }
      }
      await page
        .locator("#issue-body a", { hasText: "the front page" })
        .click();
      const hours = page.frameLocator("iframe").locator("#hours");
      await hours.waitFor();
      check(
        `${as}: the link opens the page with its changes`,
        (await hours.innerText()).startsWith("Winter"),
        await hours.innerText(),
      );
      check(
        `${as}: and says so`,
        (await page.locator(".rp-in").first().innerText()).includes(
          `With pull request #${String(opened["number"])}'s changes, not in ${REPO} until merged`,
        ),
      );
      await shot(`landed-${as}`);
      await page.goto(at);
      await page
        .locator("#issue-body a", { hasText: "the till's prices" })
        .click();
      await page.locator(".flash", { hasText: "until merged" }).waitFor();
      check(
        `${as}: so does a file that doesn't run`,
        (await page.locator("main").innerText()).includes("79.00"),
      );
      await shot(`file-${as}`);
    }
}
