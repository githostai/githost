// Somebody hears from their agent that its goal is done, on a deployed githost, with nothing to show it (githost#1114):
// the message leads to the goal, the goal says what the agent did after they asked, and that leads to the sentence it
// lost. The agent is played on a made-up computer, so no model runs and nobody pays.
//
//   LOOK_OUT=<folder> node scripts/live-here.ts scripts/walk-says-done-live.ts
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-says-done-live.ts
//
// Everything it makes is named walk-done-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 15;

const TAG = `walk-done-${Date.now().toString(36).slice(-5)}`;
const AGENT = `${TAG}-hall`;
const ASKED =
  "Make our hall page shorter, and keep every rule about money and the key";
const LOST = "The key goes back in the blue box, never under the mat.";
const RULES = [
  "The hall is open from eight in the morning until ten at night.",
  "An evening costs $40, and you pay before you get the key.",
  "The deposit is $25, and you get it back when the floor is clean.",
  LOST,
  "Chairs are stacked along the north wall, no more than six high.",
  "Turn off the heating and both lights when you leave.",
  "Dogs are welcome if they stay off the stage.",
  "Ring Ada if something breaks, and don't mend it yourself.",
];
const pageOf = (rules: readonly string[]): string =>
  `<!doctype html><title>The hall</title>\n<h1>The hall</h1>\n<ul>\n${rules.map((r) => `  <li>${r}</li>\n`).join("")}</ul>\n`;

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, api, step, check, shot } = w;
  page.setDefaultTimeout(60_000);
  const must = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await api(method, path, body);
    if (r.status >= 300)
      throw new Error(`${method} ${path}: ${String(r.status)}`);
    return r.body;
  };
  const four = async (name: string, at: string): Promise<void> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await page
          .locator(at)
          .first()
          .evaluate("el => el.scrollIntoView({ block: 'center' })");
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };
  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${TAG}`;
  let computer: PlayedComputer | undefined;
  let made = false;
  let agent = false;
  try {
    step("makes a repository with the hall's page, and an agent");
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    await must("PUT", `/repos/${repo}/contents/hall.html`, {
      message: "The hall's page",
      content: Buffer.from(pageOf(RULES)).toString("base64"),
    });
    const was = String(
      field(await must("GET", `/repos/${repo}/contents/hall.html`), "sha"),
    );
    await must("POST", "/user/agents", {
      name: AGENT,
      repositories: [repo],
      role: "write",
    });
    agent = true;
    computer = await playComputer(w, me, `${TAG}-desk`);
    const { team } = computer;

    step("asks the agent, which loses a rule and says that it's done");
    await must("PUT", `/users/${me}/${AGENT}/goal`, { sentence: ASKED });
    const token = await computer.start(AGENT);
    await tool(team, token, "commit_files", {
      repo,
      branch: "main",
      message: "Make the hall page shorter\n\nIt says the same in fewer lines.",
      edits: [
        {
          path: "hall.html",
          base: was,
          content: pageOf(RULES.filter((r) => r !== LOST)),
        },
      ],
    });
    const commit = String(
      field(await must("GET", `/repos/${repo}/commits/main`), "sha"),
    );
    await tool(team, token, "goal_done", { evidence: [] });
    await turn(team, token, AGENT, "over");

    step("its person reads the message");
    const see = page.locator('a[aria-label^="See its goal"]', {
      hasText: "See its goal",
    });
    const row = page.locator(".nt-row", {
      hasText: "hall page shorter",
      has: see,
    });
    for (let i = 0; i < 30; i++) {
      await page.goto(`${base}/notifications`);
      if ((await row.count()) > 0) break;
      await page.waitForTimeout(2_000);
    }
    check("one message says so", (await row.count()) === 1, await row.count());
    const sender = page.locator(".nt-sender > details", { has: row });
    if ((await sender.count()) > 0 && !(await row.isVisible()))
      await sender.locator("> summary").click();
    await row.waitFor();
    const told = flat(await row.innerText());
    check("it says that its goal is done", told.includes("goal is done"), told);
    const buttons = await row.getByRole("button").allInnerTexts();
    check(
      "it's put away there, not done",
      buttons.includes("Put away") && !buttons.includes("Done"),
      buttons,
    );
    await four("message", ".nt-row:has(a[aria-label^='See its goal'])");
    await row.locator(see).click();
    await page.waitForURL(/#goal$/);
    check(
      "it leads to the goal's own place on the agent's page",
      new URL(page.url()).pathname === `/agents/${me}/${AGENT}`,
      new URL(page.url()).pathname,
    );
    const top = await page.evaluate<number>(
      `document.querySelector("#goal")?.getBoundingClientRect().top ?? -1`,
    );
    check("and the goal is in sight there", top >= 0 && top < 844, top);

    step("the goal says what the agent did, and leads there");
    const line = page.locator("#goal .goal-call", {
      hasText: "how to check it",
    });
    await line.waitFor();
    const says = flat(await line.innerText());
    check(
      "after you asked, it pushed",
      /After you asked, it pushed to main .* See what it changed/.test(says),
      says,
    );
    console.log(`GOAL ${flat(await page.locator("#goal").innerText())}`);
    const lost = page.locator("#goal .gone-in");
    await lost.getByRole("link").waitFor();
    const over = flat(await lost.innerText());
    check(
      "and the line over Done says what's gone (githost#1142)",
      over.includes("1 sentence is gone") && over.includes(LOST),
      over,
    );
    await four("goal", "#goal");
    await line.getByRole("link", { name: "See what it changed" }).click();
    await page.waitForURL(/\/commit\//);
    check(
      "that leads to the commit",
      new URL(page.url()).pathname === `/${repo}/commit/${commit}`,
      new URL(page.url()).pathname,
    );

    step("finds the sentence that's gone");
    const asked = page.locator(".wt-top").first();
    await asked.waitFor();
    const gone = flat(await asked.innerText());
    check("the commit's own page says it too", gone.includes(LOST), gone);
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        const as = `${String(width)}-${colorScheme}`;
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.reload();
        await page.waitForTimeout(800);
        const found = page.locator("main").getByText(LOST).first();
        check(`${as}: the lost sentence is there`, await found.isVisible());
        // Just loaded, so nothing is scrolled.
        const down = Math.round((await found.boundingBox())?.y ?? -1);
        console.log(`${as}: it's ${String(down)} px down a window of 844`);
        await shot(`changed-${as}`, true);
      }
  } finally {
    step("takes away what it made");
    if (agent) {
      const gone = await api("POST", `/users/${me}/${AGENT}/retire`);
      check("its agent is retired", gone.status < 300, gone.status);
    }
    if (made) {
      const gone = await api("DELETE", `/repos/${repo}`);
      check("the repository is gone", gone.status < 300, gone.status);
    }
    await computer?.remove();
  }
}
