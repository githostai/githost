// Home's first line on a quiet morning (githost#1084): nothing waits for jo and nothing has gone wrong, but what she merged
// left her something to do. Somebody who reads only that line hears so, and not alone that nobody is waiting.
//
//   SEED_ACCESS=1 node scripts/look.ts --walk scripts/walk-home-quiet-morning.ts
import type { Walk } from "./look.ts";
import { tool, type Team } from "./play-agent.ts";

export const as = "jo";
export const minutes = 15;
const REPO = "jo/spring-concert";
const LINE = "choir finished, and left you something to do.";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = { base, runner: "", sessions: {} };
  const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
  const line = async (): Promise<string> =>
    flat(await page.locator("main h1").first().innerText());

  await page.goto(`${base}/new`);
  await page.locator("#repo-name").fill("spring-concert");
  await page.getByRole("button", { name: "Create repository" }).click();
  await page.waitForURL(/\/jo\/spring-concert/);
  await page.goto(`${base}/settings/agents?new=1&repo=${REPO}`);
  await page.locator("#agent-login").fill("choir");
  await page.locator('button[value="create"]').click();
  await page.waitForURL((url) => url.searchParams.get("made") === "1");
  const row = page.locator('section[aria-labelledby="agents-h"]');
  await page.goto(`${base}/`);
  const unstarted = flat(await page.locator("main").innerText());
  check(
    "one that hasn't started leads to what it needs, and isn't asked about again",
    unstarted.includes("githost hasn't started it yet.") &&
      unstarted.includes("See what it needs") &&
      !unstarted.includes("Say what it should do"),
    unstarted,
  );
  await shot("unstarted");
  await row.getByRole("link", { name: "See what it needs" }).click();
  check(
    "its page says what, at its top",
    /has nothing to do yet|needs/.test(
      flat(await page.locator(".profile-flash").first().innerText()),
    ),
  );
  await shot("what-it-needs");

  /** A token that may do whatever its form offers: the agent's plays it at work, and jo's sets its goal. */
  const tokenAt = async (path: string): Promise<string> => {
    await page.goto(`${base}${path}`);
    await page.locator('input[name="name"]').first().fill("walk");
    const full = page.locator('input[name="access"][value="full"]');
    if ((await full.count()) > 0) await full.check();
    else
      for (const select of await page.locator('select[id^="perm-"]').all())
        if ((await select.locator('option[value="write"]').count()) > 0)
          await select.selectOption("write");
    await page.locator('button[value="create"]').click();
    return await page.locator("#new-token").inputValue();
  };
  const token = await tokenAt("/settings/tokens?for=jo%2Fchoir&new=1");
  const set = await fetch(`${base}/api/v3/users/jo/choir/goal`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${await tokenAt("/settings/tokens?new=1")}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ sentence: "Neighbors can reserve a seat" }),
  });
  check("jo sets its goal", set.ok, await set.text());
  // Told, and with no Claude to run on: Home doesn't ask for what was said, and the agent's page has what's missing (githost#388).
  await page.goto(`${base}/`);
  const told = flat(await row.innerText());
  check(
    "told what to do, it isn't asked for again",
    told.includes("See what it needs") &&
      !told.includes("Say what it should do"),
    told,
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      await shot(`told-${String(width)}-${colorScheme}`);
    }
  await row.getByRole("link", { name: "See what it needs" }).click();
  await page.locator(".profile-flash").first().waitFor();
  const missing = flat(
    await page.locator(".profile-flash").first().innerText(),
  );
  check(
    "its page says that it needs a way to use Claude",
    missing.includes("Claude") && !missing.includes("has nothing to do yet"),
    missing,
  );
  await shot("told-needs");
  const commit = (branch: string, path: string, content: string) =>
    tool(team, token, "commit_files", {
      repo: REPO,
      branch,
      ...(branch === "main" ? {} : { from: "main" }),
      message: `Add ${path}`,
      edits: [{ path, base: null, content }],
    });
  await commit("main", "README.md", "# Spring concert\n");
  await commit("seats", "seats.md", "120 seats.\n");
  const opened = await tool(team, token, "open_pull_request", {
    repo: REPO,
    head: "seats",
    base: "main",
    title: "A page where neighbors reserve seats",
    body: "120 seats, and names stay private.",
    after_merge: ["Print the seat list for the door"],
  });
  const n = String(opened["number"]);
  await tool(team, token, "goal_done", {
    evidence: [{ kind: "pull_request", ref: `${REPO}#${n}` }],
  });
  await page.goto(`${base}/${REPO}/pull/${n}`);
  await page.locator("#merge .btn-merge").click();
  await page.locator(".merge-box.merged").waitFor();

  let says = "";
  for (let i = 0; i < 40 && !says.includes(LINE); i++) {
    await page.goto(`${base}/`);
    says = await line();
    if (!says.includes(LINE)) await page.waitForTimeout(1_500);
  }
  check(
    "nobody waits for her, and the line says what's left",
    says.includes(LINE),
    flat(await page.locator("main").innerText()),
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`it fits ${String(width)}`, over <= 0, over);
      await shot(`quiet-${String(width)}-${colorScheme}`);
    }
}
