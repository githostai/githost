// Two starts wait for a computer that's off. One is called off from Home, and the other's issue is closed before the computer is
// back: Home and each agent's page say that it was called off before it began, and never that it stopped, left something undone or
// may still start (githost/githost#1156).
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
    for (const [name, goal] of [
      [CAKES, { text: "Give every cake on the cakes page a picture." }],
      [PRICES, { repo: `${me}/${SITE}`, number }],
    ] as const) {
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
    }
    const waits = await home(CAKES, "open a terminal there", 12);
    check(
      "Home says what to do on the computer, and that the agent is told when it was asked",
      waits.includes("open a terminal there and run githost-runner") &&
        waits.includes("is told when it was asked"),
      waits,
    );
    await four("waits");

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

    step("calls one off from Home");
    const off = page.getByRole("button", {
      name: new RegExp(`Call it off ?: ${CAKES}`),
    });
    await press(off.first());
    await page.waitForURL(/closed_at/);
    const pressed = await main();
    check(
      "it says so, and the first line no longer counts it",
      pressed.includes("You called it off") &&
        !/\b2 of your agents are waiting|Both of your agents are waiting/.test(
          pressed,
        ),
      pressed.slice(0, 400),
    );
    const wt = page.locator("section.wt");
    const row = (await wt.count()) === 0 ? "" : flat(await wt.innerText());
    check("nothing there says otherwise", !WRONG.test(row), row);
    await four("pressed");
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
