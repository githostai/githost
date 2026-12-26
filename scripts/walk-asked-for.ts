// Beside Merge, somebody reads what they asked for in their own words, next to what their agent made of it (githost#1095).
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-asked-for.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 12;
const AGENT = "tide-tables";
const REPO = "harbor/host";
const RULE = "Every price and every rule has to stay exactly as it is.";
const ASKED = `People open the rates on a phone in the car park and can't read them.\n\nMake the page easy to read on a phone.\n\n- ${RULE}\n- Nothing else on the site changes.`;
const LATER = "The dog rule matters most to us.";
const LONG = `${ASKED}\n\n${Array.from({ length: 60 }, (_, i) => `Boat ${String(i + 1)} is let by the half day and by the day, and the deposit is the same for both.`).join("\n\n")}`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const token = await sessionToken(team, AGENT);
  const ask = async (title: string, body: string): Promise<number> => {
    await page.goto(`${base}/${REPO}/issues/new?blank=1`);
    await page.locator('[name="title"]').fill(title);
    await page.locator('[name="body"]').fill(body);
    await page.locator("form.new-issue button[type=submit]").first().click();
    await page.waitForURL(/\/issues\/\d+/);
    return Number(
      page
        .url()
        .replace(/[?#].*/, "")
        .split("/")
        .at(-1),
    );
  };
  let made = 0;
  const propose = async (title: string, body: string): Promise<string> => {
    const branch = `agents/asked-${String((made += 1))}`;
    await tool(team, token, "commit_files", {
      repo: REPO,
      branch,
      from: "main",
      message: title,
      edits: [
        {
          path: `asked/${String(made)}.html`,
          base: null,
          content: `<!doctype html><title>Rates</title><h1>Rates</h1>\n`,
        },
      ],
    });
    const pull = await tool(team, token, "open_pull_request", {
      repo: REPO,
      head: branch,
      base: "main",
      title,
      body,
      reviewers: ["mara"],
    });
    return `${base}/${REPO}/pull/${String(pull["number"])}`;
  };

  const rates = await ask("The rates are hard to read on a phone", ASKED);
  await page.locator('textarea[name="markdown"]').last().fill(LATER);
  await page.locator('button[value="comment"]').last().click();
  await page.getByText(LATER).first().waitFor();
  const said =
    "You can now read the rates on a phone. Every price and rule is still there.";
  const plain = await propose(
    "Rates you can read on a phone",
    `${said}\n\nFixes #${String(rates)}`,
  );
  const hours = await ask("Winter hours", "Put the winter hours up.");
  await tool(team, token, "update_issue", {
    repo: REPO,
    number: hours,
    markdown: "Put the winter hours up. The prices may change too.",
  });
  await tool(team, token, "update_issue", {
    repo: REPO,
    number: hours,
    title: "Winter hours and prices",
  });
  const reworded = await propose(
    "Winter hours",
    `The winter hours are up.\n\nFixes #${String(hours)}`,
  );
  const whole = await ask("The whole price list", LONG);
  const long = await propose("The price list", `Fixes #${String(whole)}`);
  const own = await tool(team, token, "open_issue", {
    repo: REPO,
    title: "Tidy the footer",
    body: "The footer has two copyright lines.",
  });
  const itself = await propose(
    "One copyright line",
    `Fixes #${String(own["number"])}`,
  );
  const views: readonly (readonly [string, string, (t: string) => boolean])[] =
    [
      [
        "asked",
        plain,
        (t) =>
          t.includes("You asked for") &&
          t.includes(RULE) &&
          t.includes("You added") &&
          t.includes(LATER),
      ],
      [
        "reworded",
        reworded,
        (t) =>
          t.includes(`${AGENT} changed these words`) &&
          t.includes(`${AGENT} changed this title`) &&
          t.includes("Winter hours") &&
          t.includes("See what they said before"),
      ],
      [
        "long",
        long,
        (t) =>
          t.includes(RULE) &&
          /This is only its first part: \d+ more words on/.test(t),
      ],
      [
        "itself",
        itself,
        (t) =>
          t.includes("The request") &&
          t.includes(`${AGENT} wrote this request itself.`),
      ],
      [
        "unnamed",
        await propose("A quicker page", said),
        (t) => t === "This doesn't say which request it's for.",
      ],
      [
        "mentioned",
        await propose("Part of it", `${said} Part of #${String(rates)}.`),
        (t) =>
          t.startsWith("This doesn't say which request it's for.") &&
          t.includes("It mentions The rates are hard to read on a phone"),
      ],
    ];
  const card = page.locator(".asked");
  for (const [name, at, right] of views)
    for (const width of [390, 1440])
      for (const colorScheme of name === "asked" || name === "reworded"
        ? (["light", "dark"] as const)
        : (["light"] as const)) {
        const as = `${name}-${String(width)}-${colorScheme}`;
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.goto(at);
        const says = (await card.innerText()).replace(/\s+/g, " ").trim();
        check(
          `${as}: says what was asked for`,
          right(says),
          says.slice(0, 700),
        );
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${as}: the page fits`, over <= 0, over);
        await page.evaluate(
          `document.querySelector(".asked").scrollIntoView({ block: "start" })`,
        );
        await shot(as);
      }
  // What they said before the agent changed it is a press away.
  await page.goto(reworded);
  await page.getByRole("link", { name: "See what they said before" }).click();
  await page.getByText("Put the winter hours up.").first().waitFor();
  check("the words before are there", page.url().includes("/history"));
  // Merged, the page is about what's done.
  await page.goto(plain);
  await page.locator(".btn-merge").click();
  await page.locator(".merge-box.merged").waitFor();
  await page.goto(plain);
  check("it's gone once merged", (await card.count()) === 0);
}
