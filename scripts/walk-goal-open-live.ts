// An agent that stopped with its goal open, and may have done all of it and said so in its own words, on a deployed
// githost as a test account: its page and the Agents list say that it waits for whoever asked, with Done and Not yet right
// there, which go through though it never called the goal done (githost#1199). No model runs: the agents' own calls are
// made here.
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-goal-open-live.ts
//
// Everything it makes is named walk-open-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { hear, tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 8;

const TAG = `walk-open-${Date.now().toString(36).slice(-5)}`;
const SAID = `${TAG}-mender`;
const HALF = `${TAG}-halfway`;
const QUIET = `${TAG}-quiet`;
const GOAL = "The two pages that stopped opening are mended";
const WORDS =
  "Both pages are mended: the ferry times and the harbor map open again.";
const HALF_WORDS =
  "The ferry times open again. I haven't found why the harbor map is blank.";
const NEVER = /left off|isn't done|goal not done/i;

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, api, step, check, shot } = w;
  page.setDefaultTimeout(45_000);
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
  const main = async (): Promise<string> =>
    flat(await page.locator("main").innerText());
  const me = String(field(await must("GET", "/user"), "login"));
  const agents: string[] = [];
  let computer: PlayedComputer | undefined;
  let made = false;
  /** Opens the answer `what` on the page, writes `words` and sends it. */
  const answer = async (what: string, words: string): Promise<void> => {
    const form = page
      .locator("#goal details.gf-open", { hasText: what })
      .first();
    await form
      .locator("summary")
      .click()
      .catch(async (error: unknown) => {
        await shot("not-pressed");
        throw error;
      });
    await form.locator("textarea").fill(words);
    await form.locator("button[type=submit]").click();
    await page.waitForURL(/answered=/);
  };
  try {
    step(
      "three agents stop with their goals open: one says it's done, one that it's halfway, one nothing",
    );
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    for (const name of [SAID, HALF, QUIET]) {
      await must("POST", "/user/agents", {
        name,
        repositories: [`${me}/${TAG}`],
        role: "write",
        token: false,
      });
      agents.push(name);
      await must("PUT", `/users/${me}/${name}/goal`, { sentence: GOAL });
    }
    computer = await playComputer(w, me, `${TAG}-desk`, 8);
    const { team, start } = computer;
    for (const name of agents) {
      const token = await start(name);
      await hear(team, token);
      await turn(team, token, name, "working");
      if (name !== QUIET)
        await tool(team, token, "status", {
          text: name === SAID ? WORDS : HALF_WORDS,
        });
      const { goal } = await turn(team, token, name, "over");
      await tool(team, token, "turn_rest", {
        version: field(goal, "version"),
        as: "idle",
        on: [],
      });
      await hear(team, token);
    }
    await page.waitForTimeout(3_000);

    step("the page of the one that said it's done");
    await page.goto(`${base}/agents/${me}/${SAID}`);
    const open = await main();
    check(
      "it says that it waits for the reader, with what it said",
      open.includes("Waiting for you") &&
        open.includes("Stopped, and waits for you to check.") &&
        open.includes(WORDS),
      open.slice(0, 900),
    );
    check("nothing there says it isn't done", !NEVER.test(open));
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`it fits ${String(width)}, ${colorScheme}`, over <= 0, over);
        await shot(`page-${String(width)}-${colorScheme}`);
      }
    await page.emulateMedia({ colorScheme: "light" });

    step("the pages of the one that's halfway and the one that said nothing");
    for (const [name, picture] of [
      [HALF, "halfway"],
      [QUIET, "quiet"],
    ] as const) {
      await page.goto(`${base}/agents/${me}/${name}`);
      const text = await main();
      check(
        `${picture}: it waits for the reader, with what it said if it did`,
        text.includes("Stopped, and waits for you to check.") &&
          text.includes(HALF_WORDS) === (name === HALF),
        text.slice(0, 900),
      );
      await page.setViewportSize({ width: 390, height: 844 });
      await shot(`${picture}-390`);
      await page.setViewportSize({ width: 1440, height: 844 });
    }

    step("their rows on Agents");
    const row = page.locator(`[data-agent="${me}/${SAID}"]`).first();
    let listed = "";
    // The list hears of a rest once it has lasted 45 seconds.
    for (let i = 0; i < 20 && !listed.includes("goal still open"); i++) {
      if (i > 0) await page.waitForTimeout(5_000);
      await page.goto(`${base}/agents`);
      listed = flat(await row.innerText({ timeout: 10_000 }).catch(() => ""));
    }
    check(
      "the row waits for the reader, with Done and Not yet",
      ["Waiting for you", "Done…", "Not yet…"].every((x) =>
        listed.includes(x),
      ) && !NEVER.test(listed),
      listed,
    );
    await row.scrollIntoViewIfNeeded();
    await shot("rows");

    step("Home");
    await page.setViewportSize({ width: 390, height: 844 });
    // Home hears of a rest once it has lasted 45 seconds.
    let home = "";
    const all = (): boolean =>
      agents.every((name) => home.includes(`Answer ${name}`));
    for (let i = 0; i < 20 && !all(); i++) {
      if (i > 0) await page.waitForTimeout(5_000);
      await page.goto(`${base}/`);
      home = await main();
    }
    check(
      "it has all three under Waiting for you: what was asked, that each stopped with it open, and what it said",
      all() &&
        home.includes("Waiting for you") &&
        home.includes("It stopped with that still open") &&
        home.includes(GOAL) &&
        home.includes(WORDS) &&
        !NEVER.test(home),
      home.slice(0, 1_200),
    );
    await shot("home-390");
    await page.setViewportSize({ width: 1440, height: 844 });

    step("Not yet, to the one that said nothing");
    await page.goto(`${base}/agents/${me}/${QUIET}`);
    await answer("Not yet…", "The map is still blank on a phone.");
    const back = await main();
    check(
      "it went, and nothing waits for the reader",
      /You said not yet/.test(back) && !/waits for you/.test(back),
      back.slice(0, 700),
    );
    await shot("not-yet");

    step("Done, to the one that never called it done");
    await page.goto(`${base}/agents/${me}/${SAID}`);
    await answer("Done…", "Thank you.");
    const done = await main();
    check(
      "it's done, and nothing waits for the reader",
      /You (said|called)[^.]*done/i.test(done) && !/waits for you/.test(done),
      done.slice(0, 700),
    );
    await shot("done");
  } finally {
    step("takes away what it made");
    for (const name of agents) {
      const r = await api("POST", `/users/${me}/${name}/retire`);
      check(`${name} is retired`, r.status < 300, r.status);
    }
    if (made)
      check(
        "the repository is deleted",
        (await api("DELETE", `/repos/${me}/${TAG}`)).status < 300,
      );
    await computer?.remove();
  }
}
