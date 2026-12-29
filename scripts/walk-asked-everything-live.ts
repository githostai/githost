// "What you asked for", as a test account that has asked for much and retired some of it (githost#1169): every page of it
// to the end, each request once, and Home's words for the same request. Then a lead that rests while an agent it started
// works, which hasn't left off (githost#1130). With PUT_AWAY=<words>, the line on Home that has them is put away
// (githost#1173). The computer is made up and no model runs, so nobody pays for it.
//
//   LOOK_OUT=<folder> node scripts/live-here.ts scripts/walk-asked-everything-live.ts
//   LOOK_OUT=<folder> PUT_AWAY=<words> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-asked-everything-live.ts
//
// Everything it makes is named gorse…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { hear, tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 15;
// New each time: a deleted repository holds its name for a while.
const TAG = `gorse${Date.now().toString(36).slice(-4)}`;
const PUT_AWAY = process.env["PUT_AWAY"] ?? "";
const RESTS = "Stopped for now, while agents it started work";
const JOBS = {
  lead: "Get the harbor's site ready for summer",
  hand: "Shrink the photos on the front page",
  solo: "Find out who repairs the old crane",
} as const;
type Short = keyof typeof JOBS;
const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (t: string): string => t.replace(/\s+/g, " ").trim();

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
  const me = String(field(await must("GET", "/user"), "login"));
  const agents: string[] = [];
  let computer: PlayedComputer | undefined;
  let made = false;
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(500);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.emulateMedia({ colorScheme: "light" });
  };
  /** The requests a page lists: where each leads, whose it is, and all its line says. */
  const rows = (): Promise<{ key: string; line: string }[]> =>
    page.evaluate(`[...document.querySelectorAll("li.ar")].map((li) => ({
      key: [
        li.querySelector(".facts-line [title]")?.getAttribute("title"),
        li.querySelector(".ar-what a")?.getAttribute("href"),
        li.querySelector(".facts-line time")?.getAttribute("datetime"),
      ].join(" "),
      line: li.textContent.replace(/\\s+/g, " ").trim(),
    }))`);
  const rowOf = async (words: string): Promise<string> => {
    const row = page.locator("li.ar", { hasText: words }).first();
    return (await row.count()) === 0
      ? ""
      : flat(await row.locator(".ar-came").innerText());
  };
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    if (PUT_AWAY !== "") {
      step("puts away a line that nobody waits on");
      await page.goto(`${base}/`);
      const line = page.locator("section.wt .wt-row", { hasText: PUT_AWAY });
      check("Home has the line", (await line.count()) === 1, {
        lines: await line.count(),
        waiting: await page.locator("section.wt").allInnerTexts(),
      });
      if ((await line.count()) === 1) {
        await shot("away-before", true);
        await line.getByRole("button", { name: /^Put away/ }).click();
        await page.waitForLoadState("load");
        await page.waitForTimeout(1_500);
        check(
          "the line is gone, and the page says where it is",
          (await line.count()) === 0 &&
            flat(await page.locator("body").innerText()).includes(
              "in Notifications",
            ),
          flat(await page.locator("main").innerText()).slice(0, 500),
        );
        await shot("away-after", true);
        await page.waitForTimeout(10_000);
        await page.goto(`${base}/`);
        check(
          "and it's still gone when Home is opened again",
          (await line.count()) === 0,
        );
      }
    }

    step("reads every page of what was asked for");
    await page.goto(`${base}/agents`);
    const link = page.getByRole("link", { name: "What you asked for" }).first();
    check("Agents leads there", (await link.count()) > 0);
    await page.goto(`${base}/agents/asked`);
    await four("asked");
    const heads = async (): Promise<string[]> =>
      (await page.locator(".ask-h, .ask-aside > summary").allInnerTexts()).map(
        flat,
      );
    console.log(`its headings: ${JSON.stringify(await heads())}`);
    const seen = new Map<string, number>();
    const first = await rows();
    for (const list of ["Not done", "Done"]) {
      await page.goto(`${base}/agents/asked`);
      for (let n = 1; n <= 40; n++) {
        for (const r of await rows()) {
          // The first page has both lists, and is read once.
          if (n === 1 && list === "Done") break;
          seen.set(r.key, (seen.get(r.key) ?? 0) + 1);
        }
        const older = page
          .getByRole("navigation", { name: list, exact: true })
          .getByRole("link", { name: "Older" });
        if ((await older.count()) === 0) {
          console.log(`${list}: ${String(n)} pages`);
          break;
        }
        await older.click();
        await page.waitForLoadState("load");
      }
    }
    const twice = [...seen].filter(([, n]) => n > 1).map(([k]) => k);
    check(`each of ${String(seen.size)} requests once`, twice.length === 0, {
      twice,
    });
    await page.goto(`${base}/`);
    if ((await page.locator("details.yr").count()) > 0) {
      await page.evaluate("document.querySelector('details.yr').open = true");
      console.log(
        `Home: ${flat(await page.locator("details.yr summary").first().innerText())}`,
      );
      const came = (line: string): string => line.slice(0, 90);
      const there = new Map(first.map((r) => [r.key, r.line]));
      const both = (await rows()).filter((r) => there.has(r.key));
      const apart = both.filter(
        (r) => came(there.get(r.key) ?? "") !== came(r.line),
      );
      check(
        `Home says the same of the ${String(both.length)} it shares with the page`,
        apart.length === 0,
        apart.map((r) => ({ home: r.line, page: there.get(r.key) })),
      );
      await four("home-list");
    }

    step("a lead starts an agent and rests; another agent works alone");
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    const c = await playComputer(w, me, `${TAG}-desk`, 6);
    computer = c;
    const { team } = c;
    const works = async (short: Short, by?: string): Promise<string> => {
      const name = `${TAG}-${short}`;
      const def = {
        name,
        repositories: [`${me}/${TAG}`],
        role: "write",
      };
      if (by === undefined) await must("POST", "/user/agents", def);
      else {
        const r = await fetch(`${base}/api/v3/user/agents`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${by}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(def),
        });
        if (!r.ok) throw new Error(`the lead makes one: ${String(r.status)}`);
      }
      agents.push(name);
      await must("PUT", `/users/${me}/${name}/goal`, { sentence: JOBS[short] });
      const token = await c.start(name);
      await tool(team, token, "status", {
        text: `On it: ${JOBS[short].toLowerCase()}.`,
      });
      return token;
    };
    const lead = await works("lead");
    await works("hand", lead);
    const solo = await works("solo");
    // Each ends its turn with its goal not done and nothing it waits for, as githost's plugin says it.
    for (const [token, short] of [
      [lead, "lead"],
      [solo, "solo"],
    ] as const) {
      const { goal } = await turn(team, token, `${TAG}-${short}`, "over");
      await tool(team, token, "turn_rest", {
        version: field(goal, "version"),
        as: "idle",
        on: [],
      });
      await hear(team, token);
    }
    // A turn just over still reads as one for most of a minute.
    let now = "";
    for (let i = 0; i < 20 && now !== RESTS; i++) {
      await page.waitForTimeout(5_000);
      await page.goto(`${base}/agents/asked`);
      now = await rowOf(JOBS.lead);
    }
    check(
      "the lead has stopped for now, while its agent works",
      now === RESTS,
      {
        now,
      },
    );
    const alone = await rowOf(JOBS.solo);
    check("and one with nobody under it left off", /^Left off/.test(alone), {
      alone,
    });
    await four("rests");
    await page.goto(`${base}/`);
    await page.evaluate("document.querySelector('details.yr').open = true");
    const home = await rowOf(JOBS.lead);
    check("Home says the same of the lead", home === RESTS, { home });
    await four("rests-home");
    await page.goto(`${base}/agents`);
    const listed = flat(await page.locator("main").innerText());
    check(
      "the Agents page too, with nothing asked of its person",
      /It stopped for now [^.]{1,30}, while agents it started work\./.test(
        listed,
      ),
      listed.slice(0, 1200),
    );
    await four("rests-agents");

    step("the one alone is retired by its person: put aside");
    await must("POST", `/users/${me}/${TAG}-solo/retire`, {});
    let gone = "";
    for (let i = 0; i < 12 && !gone.includes("retired"); i++) {
      await page.waitForTimeout(3_000);
      await page.goto(`${base}/agents/asked`);
      await page.evaluate(
        "for (const d of document.querySelectorAll('.ask-aside')) d.open = true",
      );
      gone = await rowOf(JOBS.solo);
    }
    check("it's folded, as put aside", gone.includes("You retired the agent"), {
      gone,
      heads: await heads(),
    });
    await four("aside");
  } finally {
    step("takes away what was made");
    for (const name of agents) {
      const r = await api("POST", `/users/${me}/${name}/retire`);
      check(`${name} is retired`, r.status < 300 || r.status === 409, r.status);
    }
    if (made)
      check(
        "the repository is deleted",
        (await api("DELETE", `/repos/${me}/${TAG}`)).status === 204,
      );
    await computer?.remove();
  }
}
