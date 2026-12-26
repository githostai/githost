// Above Merge, somebody sees which words are gone from a page their agent changed, and which are new (githost#1095).
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-gone-and-new.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 15;
const AGENT = "tide-tables";
const REPO = "harbor/host";
const LOST = "Children under 12 wear a life jacket and go with an adult.";
const RULES = [
  "Bring the boat back by six.",
  LOST,
  "Dogs are welcome.",
  "We keep a deposit of $50.",
];
const rows = (many: number, day: number): string =>
  Array.from(
    { length: many },
    (_, i) => `boat ${String(i + 1)},${String(day + i)}.00`,
  ).join("\n");

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const token = await sessionToken(team, AGENT);
  const propose = async (
    branch: string,
    title: string,
    body: string,
    edits: readonly unknown[],
  ): Promise<string> => {
    await tool(team, token, "commit_files", {
      repo: REPO,
      branch,
      from: "main",
      message: title,
      edits,
    });
    const made = await tool(team, token, "open_pull_request", {
      repo: REPO,
      head: branch,
      base: "main",
      title,
      body,
      reviewers: ["mara"],
    });
    return `${base}/${REPO}/pull/${String(made["number"])}`;
  };
  const words = page.locator(".words");
  await page.goto(
    await propose("agents/hire", "The boat hire's pages", "The first pages.", [
      {
        path: "hire/rates.html",
        base: null,
        // Every rule on one line of the file, as a real agent wrote them.
        content: `<!doctype html><title>Rates</title><h1>Rates</h1><p>${RULES.join(" ")}</p>\n`,
      },
      {
        path: "hire/index.html",
        base: null,
        content:
          "<!doctype html><title>Boat hire</title><h1>Boat hire</h1><p>Open 9 to 6.</p>\n",
      },
      {
        path: "hire/prices.csv",
        base: null,
        content: `boat,day\n${rows(20, 80)}\n`,
      },
    ]),
  );
  await page.locator(".btn-merge").waitFor();
  check("pages that are only new say nothing", (await words.count()) === 0);
  await page.locator(".btn-merge").click();
  await page.locator(".merge-box.merged").waitFor();

  const rates = {
    path: "hire/rates.html",
    content: `<!doctype html><title>Rates</title>\n<h1>Rates</h1>\n<ul>\n${RULES.filter(
      (r) => r !== LOST,
    )
      .map((r) => `  <li>${r}</li>\n`)
      .join("")}</ul>\n`,
  };
  const hours = {
    path: "hire/index.html",
    replace: [{ old: "</p>", new: "</p><p>From November, 10 to 4.</p>" }],
  };
  const prices = {
    path: "hire/prices.csv",
    content: `boat,day\n${rows(20, 60)}\n`,
  };
  const views: readonly (readonly [string, string, (t: string) => boolean])[] =
    [
      [
        "lost",
        await propose(
          "agents/rates",
          "The rates page is easier to read on a phone",
          "You can now read the rates on a phone. Every price and rule is still there, in your words.",
          [rates],
        ),
        (t) => t.includes(LOST) && t.includes("Gone") && !t.includes("New "),
      ],
      [
        "right",
        await propose(
          "agents/winter",
          "Winter hours on the front page",
          "You can now see the winter hours on the front page.",
          [hours],
        ),
        (t) =>
          t.includes("Every sentence that was in the file is still in it.") &&
          t.includes("From November, 10 to 4."),
      ],
      [
        "several",
        await propose(
          "agents/all",
          "Rates, hours and the new prices",
          "You can now see the winter hours and the new prices.",
          [rates, hours, prices],
        ),
        (t) =>
          t.includes("Mostly rewritten") &&
          t.includes(LOST) &&
          t.includes("From November"),
      ],
    ];
  for (const [name, at, right] of views)
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        const as = `${name}-${String(width)}-${colorScheme}`;
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.goto(at);
        const says = (await words.innerText()).replace(/\s+/g, " ");
        check(`${as}: says what's gone and new`, right(says), says);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${as}: the page fits`, over <= 0, over);
        await page.evaluate(
          `document.querySelector(".words").scrollIntoView({ block: "start" })`,
        );
        await shot(as);
      }
}
