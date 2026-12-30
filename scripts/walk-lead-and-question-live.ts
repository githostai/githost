// Three things on a deployed githost, as a test account. No model runs: the agents' own calls are made here.
// - The Agents page and a lead's own page say that it stopped for now while agents it started work, though its helper's
//   turn is over and only a command the helper left is running (githost#1130).
// - The helper's page has room on a phone for what a lead with a long name asked it (githost#1130).
// - An agent's page has the whole question it asked, in plain words (githost#1160).
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-lead-and-question-live.ts
//
// Everything it makes is named walk-lead-…, and goes at the end.
import type { Locator } from "playwright-core";
import type { LiveWalk } from "./live.ts";
import { turnId } from "../packages/lib/test/turn-id.ts";
import { hear, tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 8;

const TAG = `walk-lead-${Date.now().toString(36).slice(-5)}`;
/** A long name, as real ones are. */
const LEAD = `${TAG}-summer-season-lead`;
const HELPER = `${TAG}-camp`;
const ALONE = `${TAG}-prices`;
const ASKER = `${TAG}-visit`;
const LEADS = "Both websites have the new season";
const HELPERS =
  "The camp page has the new season's weeks, their prices and the day parents can look around";
const ALONES = "The price list has every week of the summer";
const ASKERS = "The page says when parents can look around";
const QUESTION =
  "Please check one date before parents see it: the notes say \"Saturday, June 13\" for the visit, but June 13, 2027 is a Sunday. I've copied the notes as written. Tell me which date is right and I'll change the line.";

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
  /** The page as it stands, on a phone and a wide screen, light and dark, with `of` in view. */
  const four = async (name: string, of?: Locator): Promise<void> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}, ${colorScheme}`, over <= 0, over);
        await of?.scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };
  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${TAG}`;
  const agents: string[] = [];
  let computer: PlayedComputer | undefined;
  let made = false;
  try {
    step("a lead with a helper, and two agents with nobody under them");
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    const makes = { repositories: [repo], role: "write" };
    const lead = String(
      field(
        await must("POST", "/user/agents", { name: LEAD, ...makes }),
        "token",
      ),
    );
    agents.push(LEAD);
    const asLead = async (
      method: string,
      path: string,
      body: unknown,
    ): Promise<void> => {
      const r = await fetch(`${base}/api/v3${path}`, {
        method,
        headers: {
          authorization: `Bearer ${lead}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error(`the lead's ${path}: ${String(r.status)}`);
    };
    await asLead("POST", "/user/agents", { name: HELPER, ...makes });
    agents.push(HELPER);
    for (const name of [ALONE, ASKER]) {
      await must("POST", "/user/agents", { name, ...makes, token: false });
      agents.push(name);
    }
    const goal = (name: string): string => `/users/${me}/${name}/goal`;
    await must("PUT", goal(LEAD), { sentence: LEADS });
    await asLead("PUT", goal(HELPER), { sentence: HELPERS });
    await must("PUT", goal(ALONE), { sentence: ALONES });
    await must("PUT", goal(ASKER), { sentence: ASKERS });
    const issue = Number(
      field(
        await must("POST", `/repos/${repo}/issues`, {
          title: "When can parents look around?",
        }),
        "number",
      ),
    );
    computer = await playComputer(w, me, `${TAG}-desk`, 8);
    const { team, start } = computer;

    step(
      "the helper leaves a command running, the lead and the one alone stop short",
    );
    const helper = await start(HELPER);
    await hear(team, helper);
    await turn(team, helper, HELPER, "working");
    // Its turn is over and a command it started still runs, as githost's plugin reports a build left running.
    await tool(team, helper, "report_usage", {
      session: team.sessions[HELPER],
      turns: [
        {
          turn: turnId(HELPER, Date.now()),
          state: "idle",
          at: new Date().toISOString(),
          waits: "started",
          started: {
            count: 1,
            kind: "command",
            since: new Date().toISOString(),
          },
          usage: [],
        },
      ],
    });
    for (const [name, text] of [
      [LEAD, "The camp page is with my helper. The studio's page is on main."],
      [ALONE, "Six of the eight weeks have a price now."],
    ] as const) {
      const token = await start(name);
      await hear(team, token);
      await turn(team, token, name, "working");
      await tool(team, token, "status", { text });
      const { goal: its } = await turn(team, token, name, "over");
      await tool(team, token, "turn_rest", {
        version: field(its, "version"),
        as: "idle",
        on: [],
      });
      await hear(team, token);
    }

    step("another reports, and asks at the end of its comment");
    const asker = await start(ASKER);
    await hear(team, asker);
    await tool(team, asker, "comment", {
      repo,
      number: issue,
      markdown: `@${me} The camp page is pushed to \`main\`.\n\n${QUESTION.replace(/^[^:]+:/, "**$&**")}`,
      asks: true,
    });
    await page.waitForTimeout(3_000);

    step("the page of the agent that asked");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/agents/${me}/${ASKER}`);
    const asking = flat(await page.locator("main").innerText());
    check(
      "it has the whole question, in plain words",
      asking.includes(QUESTION),
      asking.slice(0, 900),
    );
    check("no Markdown is shown as typed", !asking.includes("**"));
    check("it says what it leaves out", asking.includes("1 more paragraph"));
    const more = await page
      .getByRole("link", { name: "1 more paragraph" })
      .first()
      .getAttribute("href");
    check(
      "and that leads to the comment",
      /#issuecomment-\d+$/.test(more ?? ""),
      more,
    );
    await shot("question-390");

    step("the helper's page, asked by a lead with a long name");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/agents/${me}/${HELPER}`);
    const helped = flat(await page.locator("main").innerText());
    check(
      "it says who asked, and for what",
      helped.includes(LEAD) && helped.includes("The camp page has"),
      helped.slice(0, 700),
    );
    await four("long-name", page.locator("#goal"));

    step("the lead's own page");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`${base}/agents/${me}/${LEAD}`);
    // With a time limit, which allInnerTexts() has none of: a page that hangs is said to, and what was made still goes.
    const above = flat(
      await page.locator(".ah-need").first().innerText({ timeout: 20_000 }),
    );
    check(
      "it says that agents it started are at work, not that it left off",
      above.includes("Agents it started are at work.") &&
        !above.includes("left off"),
      above,
    );
    await shot("lead-390");

    step("the Agents page, once it has heard that both rest");
    const row = page.locator(`[data-agent="${me}/${LEAD}"]`).first();
    const other = page.locator(`[data-agent="${me}/${ALONE}"]`).first();
    let list = "";
    let alone = "";
    // The list hears of a rest once it has lasted 45 seconds, and the two didn't begin theirs together.
    for (
      let i = 0;
      i < 20 &&
      !(
        list.includes("It stopped for now") && alone.includes("Waiting for you")
      );
      i++
    ) {
      if (i > 0) await page.waitForTimeout(5_000);
      await page.goto(`${base}/agents`);
      list = flat(await row.innerText({ timeout: 10_000 }).catch(() => ""));
      alone = flat(await other.innerText({ timeout: 10_000 }).catch(() => ""));
    }
    check(
      "the lead's row says it stopped for now while its agents work, and asks nothing",
      /It stopped for now [^.]{1,30}, while agents it started work\./.test(
        list,
      ) && !list.includes("when you write to it"),
      list,
    );
    check(
      "the row of one with nobody under it waits for the reader's Done or Not yet",
      alone.includes("Waiting for you") &&
        /Done….*Not yet…/.test(alone) &&
        alone.includes("with its goal still open"),
      alone,
    );
    await four("agents", row);
  } finally {
    step("takes away what was made");
    for (const name of agents.reverse()) {
      const r = await api("POST", `/users/${me}/${name}/retire`);
      check(`${name} is retired`, r.status < 300, r.status);
    }
    if (made)
      check(
        "the repository is deleted",
        (await api("DELETE", `/repos/${repo}`)).status < 300,
      );
    await computer?.remove();
  }
}
