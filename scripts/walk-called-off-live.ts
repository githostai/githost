// Starts that wait for a computer that's off. One is called off from Home while nothing else waits for the reader, then one of
// two, and the last one's issue is closed before the computer is back. The page they land on after pressing, Home later and each
// agent's page say that it was called off before it began, and never that it waits, stopped, left something undone or may still
// start (githost/githost#1156).
//
//   node scripts/live-here.ts scripts/walk-called-off-live.ts
//   GITHOST_WALK_TOKEN=… node scripts/live.ts --webkit --stand-in <login> scripts/walk-called-off-live.ts
//
// Everything it makes is named moth-…, and goes at the end. No model runs.
import type { Locator } from "playwright-core";
import type { LiveWalk } from "./live.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 25;
const RUN = Date.now().toString(36);
const CAKES = `moth-cakes-${RUN}`;
const PRICES = `moth-prices-${RUN}`;
const HOURS = `moth-hours-${RUN}`;
const SITE = `moth-site-${RUN}`;
/** What each of these said to somebody who had just called it off, or whose issue was closed. */
const WRONG =
  /Session ended|See what it said last|Hasn't started yet|once it's started|isn't ready for it|hasn't said that its goal|Left off|was over/;
const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (t: string): string => t.replace(/\s+/g, " ").trim();
/** A tap, as Safari's engine needs; a click where the window has no touch. */
const press = async (it: Locator): Promise<void> => {
  await it.tap().catch(async (e: unknown) => {
    if (!String(e).includes("does not support tap")) throw e;
    await it.click();
  });
};

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, api, step, check, shot } = w;
  page.setDefaultTimeout(45_000);
  const must = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await api(method, path, body);
    if (r.status >= 300) {
      check(`${method} ${path}`, false, r.status);
      throw new Error(`${method} ${path}: ${String(r.status)}`);
    }
    return r.body;
  };
  const main = async (): Promise<string> =>
    flat(await page.locator("main").innerText());
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["dark", "light"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}, ${colorScheme}`, over <= 0, over);
        await shot(`off-${name}-${String(width)}-${colorScheme}`, true);
      }
  };
  /** Home with its list of requests open, once it has `words`, and what it says of `agent` anywhere. */
  const home = async (
    agent: string,
    words: string,
    /** How long that may take, in minutes: a computer counts as offline only some minutes after it went. */
    within = 1,
  ): Promise<string> => {
    let said = "";
    const until = Date.now() + within * 60_000;
    while (said === "" || Date.now() < until) {
      await page.goto(`${base}/`);
      if ((await page.locator("details.yr").count()) > 0)
        await page.evaluate("document.querySelector('details.yr').open = true");
      const rows = page.locator("main li", { hasText: agent });
      said = flat((await rows.allInnerTexts()).join(" | "));
      if (said.includes(words)) break;
      await page.waitForTimeout(within > 1 ? 15_000 : 2_000);
    }
    return said;
  };
  const me = String(field(await must("GET", "/user"), "login"));
  const agents: string[] = [];
  let computer: PlayedComputer | undefined;
  let made = false;
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    step("asks two agents for something, with the computer off");
    await must("POST", "/user/repos", {
      name: SITE,
      private: true,
      auto_init: true,
    });
    made = true;
    const issue = await must("POST", `/repos/${me}/${SITE}/issues`, {
      title: "The prices page still has 2026's prices",
      body: "Put the new ones there.",
    });
    const number = Number(field(issue, "number"));
    computer = await playComputer(w, me, "moth-laptop");
    const { id } = computer;
    computer.drop();
    await page.waitForTimeout(3_000);
    const ask = async (name: string, goal: object): Promise<void> => {
      await must("POST", "/user/agents", {
        name,
        budget_usd: 5,
        repositories: [`${me}/${SITE}`],
        role: "write",
        token: false,
      });
      agents.push(name);
      await must("POST", `/users/${me}%2F${name}/sessions`, {
        runner: id,
        goal,
      });
    };
    /** Presses Call it off on Home, on a phone, and reads all the page says of `agent` where they land. */
    const callOff = async (agent: string, shots: string): Promise<void> => {
      await page.setViewportSize({ width: 390, height: 844 });
      const off = page.getByRole("button", {
        name: new RegExp(`Call it off ?: ${agent}`),
      });
      await press(off.first());
      await page.waitForURL(/closed_at/);
      const note = page.locator(".flash", { hasText: "You called it off" });
      await note.waitFor();
      await page.waitForTimeout(700);
      const box = await note.boundingBox();
      check(
        `${shots}: a phone lands on the note`,
        box !== null && box.y >= 0 && box.y + box.height <= 844,
        box,
      );
      await shot(`off-${shots}-lands-390`);
      const read = async (when: string): Promise<void> => {
        const rows = flat(
          (
            await page.locator("main li", { hasText: agent }).allInnerTexts()
          ).join(" | "),
        );
        check(
          `${shots}: ${when}, each place that names it says so`,
          rows.split(" | ").every((r) => r.includes("Called off before it")) &&
            !/Waiting|being worked on/.test(rows) &&
            !WRONG.test(rows),
          rows,
        );
        const top = (await main()).slice(0, 260);
        check(
          `${shots}: ${when}, the first lines don't count it as waiting, at work or stopped`,
          !/stopped just now|stopped \d+ (?:seconds|minutes?) ago|being worked on/.test(
            top,
          ),
          top,
        );
      };
      await read("at once");
      await four(shots);
      await page.waitForTimeout(15_000);
      await read("on the page left open");
    };
    await ask(CAKES, { text: "Give every cake on the cakes page a picture." });
    const waits = await home(CAKES, "open a terminal there", 12);
    check(
      "Home says what to do on the computer, and that the agent is told when it was asked",
      waits.includes("open a terminal there and run githost-runner") &&
        waits.includes("is told when it was asked"),
      waits,
    );
    await four("waits");

    step("calls off the only one that waits");
    await callOff(CAKES, "alone");

    step("asks two more, and opens the computer's page");
    await ask(HOURS, { text: "Put the new hours on the front page." });
    await ask(PRICES, { repo: `${me}/${SITE}`, number });
    const both = await home(HOURS, "open a terminal there", 3);
    check("Home says that it waits", both.includes("Waiting for you"), both);
    await press(page.getByRole("link", { name: "Open moth-laptop" }).first());
    await page.waitForURL(/settings\/runners\//);
    const laptop = await main();
    check(
      "the computer's page says how to start it, and how many wait",
      laptop.includes(
        "run githost-runner, in the project's folder if it's for one project. The 2 agents that wait for it start by themselves then.",
      ),
      laptop.slice(0, 700),
    );
    check(
      "and its sessions wait for it too",
      laptop.includes("2 waiting") &&
        laptop.includes("Waiting for this computer") &&
        !laptop.includes("Starting"),
      laptop.slice(
        laptop.indexOf("Sessions"),
        laptop.indexOf("Sessions") + 300,
      ),
    );
    await four("laptop");
    await page.goto(`${base}/`);

    step("calls one of the two off from Home");
    await home(HOURS, "open a terminal there", 3);
    await callOff(HOURS, "pressed");
    const cakes = await home(CAKES, "Called off before it began");
    check(
      "later, Home says the same wherever it names it",
      cakes.includes("Called off before it began") && !WRONG.test(cakes),
      cakes,
    );
    await four("home");
    await page.goto(`${base}/agents/${me}/${CAKES}`);
    const own = await main();
    check(
      "and so does its page",
      own.includes("Called off before it began") && !WRONG.test(own),
      own.slice(0, 900),
    );
    await four("page");

    step("closes the other's issue, and the computer comes back");
    await must("PATCH", `/repos/${me}/${SITE}/issues/${String(number)}`, {
      state: "closed",
    });
    await page.waitForTimeout(2_000);
    await computer.connect();
    const prices = await home(PRICES, "wasn't started");
    check(
      "Home says that it wasn't started, and why",
      prices.includes("wasn't started") && !WRONG.test(prices),
      prices,
    );
    await four("home-closed");
    await page.goto(`${base}/agents/${me}/${PRICES}`);
    const closed = await main();
    check(
      "and so does its page",
      closed.includes("its issue was closed while it waited") &&
        !WRONG.test(closed),
      closed.slice(0, 900),
    );
    await four("page-closed");
  } finally {
    step("takes away what was made");
    for (const name of agents) {
      const r = await api("POST", `/users/${me}/${name}/retire`);
      check(`${name} is retired`, r.status < 300, r.status);
    }
    if (made) {
      const r = await api("DELETE", `/repos/${me}/${SITE}`);
      check("the repository is deleted", r.status < 300, r.status);
    }
    await computer?.remove();
  }
}
