// The page of an agent you asked for something, on a deployed githost, as a test account (githost/githost#1130): what you
// asked for and what came of it, in the words of Home's list, with two jobs asked of one agent, and with a job that
// another agent put another in place of. Then the goals it has had, "Ask for this again…" to a new agent, and the form that
// changes its goal. No model runs: the agents' own calls are made here.
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-own-page-live.ts
//
// Everything it makes is named walk-own-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { hear, tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 20;

const TAG = `walk-own-${Date.now().toString(36).slice(-5)}`;
const SUMS = `${TAG}-sums`;
/** A long name, as real ones are: a phone has to fit it beside what it asked for. */
const LEAD = `${TAG}-harbor-lead`;
const BOATS = `${TAG}-boats`;
const AGAIN = `${TAG}-again`;
const FIRST = "Add up what the boats took in July";
const SECOND = "Say which boat took the most in August";
const REPLACED = "List every boat that came back late in August";
const OTHER = "Count the life jackets in the shed";
const QUESTION = "Shall I count the ferry as a boat?";
const FOUND = "Six boats came back late so far.";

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
  const main = async (): Promise<string> =>
    flat(await page.locator("main").innerText());
  /** A page in the four ways it's looked at; the words given stand on its first screen, in that order. */
  const four = async (
    name: string,
    path: string,
    first: readonly string[],
  ): Promise<string> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.goto(`${base}${path}`);
        await page.waitForTimeout(1_200);
        const at = `${name} at ${String(width)}, ${colorScheme}`;
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const tops: number[] = [];
        for (const words of first) {
          const seen = page
            .locator("main")
            .getByText(words)
            .filter({ visible: true });
          const box =
            (await seen.count()) === 0
              ? null
              : await seen.first().boundingBox();
          tops.push(box === null ? Infinity : Math.round(box.y));
        }
        check(
          `on the first screen, in order: ${at}`,
          tops.every((y, i) => y > 0 && y < 844 && y >= (tops[i - 1] ?? 0)),
          tops,
        );
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`it fits: ${at}`, over <= 0, over);
      }
    const said = await main();
    console.log(`SAID ${name}: ${said.slice(0, 900)}`);
    return said;
  };
  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${TAG}`;
  const agents: string[] = [];
  let computer: PlayedComputer | undefined;
  let made = false;
  try {
    step("two agents, and one that leads the second");
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    const makes = { repositories: [repo], role: "write" };
    await must("POST", "/user/agents", { name: SUMS, ...makes });
    agents.push(SUMS);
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
    await asLead("POST", "/user/agents", { name: BOATS, ...makes });
    agents.push(BOATS);
    computer = await playComputer(w, me, `${TAG}-desk`, 8);
    const { team, start } = computer;

    step("before its first job");
    const fresh = await four("fresh", `/agents/${me}/${SUMS}`, []);
    check(
      "it says that a message isn't on Home's list, and what is",
      fresh.includes("Messages aren't on Home's list of what you asked for."),
      fresh.slice(0, 900),
    );

    step("one job done, and a second asked of the same agent");
    const sumsGoal = `/users/${me}/${SUMS}/goal`;
    await must("PUT", sumsGoal, { sentence: FIRST });
    const sums = await start(SUMS);
    await tool(team, sums, "status", {
      text: "They took 1,240 euros in July.",
    });
    await tool(team, sums, "goal_done", { evidence: [] });
    await must("POST", `${sumsGoal}/calls`, { verdict: "done", reason: "" });
    await must("PUT", sumsGoal, { sentence: SECOND });
    await page.waitForTimeout(4_000);
    const two = await four("two-jobs", `/agents/${me}/${SUMS}`, [
      SECOND,
      "You also asked it for",
      FIRST,
    ]);
    check(
      "the first job is there as done",
      two.includes(`${FIRST} Done`),
      two.slice(0, 700),
    );
    // At work on something else, it hasn't read this: nobody is on it, whatever the agent's own state says.
    check(
      "unread, the second isn't said to be worked on",
      two.includes(`${SECOND} Hasn't begun on it`),
      two.slice(0, 700),
    );
    check(
      "what it said about the first isn't said of the second",
      !/Status They took 1,240/.test(two),
    );

    step("the same two on Home, before the agent reads the second and after");
    /** Home's list, with the row of `words`, in the four ways it's looked at. */
    const onHome = async (name: string, words: string): Promise<string> => {
      let row = "";
      for (const width of [390, 1440])
        for (const colorScheme of ["light", "dark"] as const) {
          await page.setViewportSize({ width, height: 844 });
          await page.emulateMedia({ colorScheme });
          await page.goto(`${base}/`);
          if ((await page.locator(".yr[open]").count()) === 0)
            await page.locator(".yr > summary").click();
          await page.waitForTimeout(1_200);
          await shot(`${name}-${String(width)}-${colorScheme}`);
          const rows = (await page.locator(".yr li").allInnerTexts()).map(flat);
          row = rows.find((r) => r.startsWith(words)) ?? "";
        }
      return row;
    };
    const before = await onHome("home-unread", SECOND);
    check(
      "on Home, unread, it hasn't begun",
      before.startsWith(`${SECOND} Hasn't begun on it`),
      before,
    );
    const line = flat(await page.locator(".yr > summary").innerText());
    check(
      "the line above the list counts it so too",
      line.includes("hasn't begun") || line.includes("haven't begun"),
      line,
    );
    // Its card further down: what it said of the first job, right under the second, read as the answer (githost#1130).
    const homeNow = await main();
    const quiet = homeNow.indexOf(
      `${SUMS} hasn't said anything since you asked`,
    );
    check(
      "its card on Home has nothing it said before that",
      quiet > 0 &&
        !homeNow.slice(quiet - 200, quiet + 200).includes("They took 1,240"),
      homeNow.slice(Math.max(0, quiet - 200), quiet + 200),
    );
    await hear(team, sums);
    await page.waitForTimeout(4_000);
    const after = await onHome("home-read", SECOND);
    check(
      "on Home, once it has read it, it's being worked on",
      after.startsWith(`${SECOND} Still being worked on`),
      after,
    );
    const read = await four("two-jobs-read", `/agents/${me}/${SUMS}`, [SECOND]);
    check(
      "and on the agent's own page",
      read.includes(`${SECOND} Still being worked on`),
      read.slice(0, 700),
    );

    step("it reports in a comment, and asks at its end (githost#1160)");
    const issue = await must("POST", `/repos/${repo}/issues`, {
      title: "Which boats count for August",
    });
    const number = Number(field(issue, "number"));
    await tool(team, sums, "comment", {
      repo,
      number,
      markdown: `${"The August pages are in, and they match the harbor's own. ".repeat(9)}\n\n@${me} ${QUESTION}`,
      asks: true,
    });
    await page.waitForTimeout(4_000);
    const asking = await four("asks-last", `/agents/${me}/${SUMS}`, [QUESTION]);
    check(
      "its page quotes the question",
      asking.includes(`It has a question for you on ${repo}#${String(number)}`),
      asking.slice(0, 700),
    );
    check(
      "and its status is said to be older, not that it has said nothing",
      asking.includes("No new status since you asked") &&
        !asking.includes("hasn't said anything"),
      asking.slice(0, 900),
    );
    const link = await page
      .getByRole("link", { name: `${repo}#${String(number)}` })
      .first()
      .getAttribute("href");
    check(
      "and links that comment",
      /#issuecomment-\d+$/.test(link ?? ""),
      link,
    );
    await page.goto(`${base}/`);
    check("Home has it too", (await main()).includes(QUESTION));
    await shot("asks-last-home", true);
    await must("POST", `/repos/${repo}/issues/${String(number)}/comments`, {
      body: "Yes, please.",
    });

    step("somebody else gives the second agent another job");
    const boatsGoal = `/users/${me}/${BOATS}/goal`;
    await must("PUT", boatsGoal, { sentence: REPLACED });
    const boats = await start(BOATS);
    await tool(team, boats, "status", { text: FOUND });
    await turn(team, boats, BOATS, "over");
    await page.waitForTimeout(1_500);
    await asLead("PUT", boatsGoal, { sentence: OTHER });
    await page.waitForTimeout(4_000);
    const replaced = await four("replaced", `/agents/${me}/${BOATS}`, [
      REPLACED,
      "Ask for this again",
    ]);
    check(
      "it says who gave it the other job, and which",
      new RegExp(`${LEAD} gave it the other job .*${OTHER}`).test(replaced),
      replaced.slice(0, 700),
    );

    step("the same words on Home");
    await page.goto(`${base}/`);
    if ((await page.locator(".yr[open]").count()) === 0)
      await page.locator(".yr > summary").click();
    const rows = (await page.locator(".yr li").allInnerTexts()).map(flat);
    console.log(`HOME: ${rows.join(" || ")}`);
    check(
      "Home has all three, by the words they were asked in",
      [FIRST, SECOND, REPLACED].every((t) => rows.some((r) => r.includes(t))),
      rows,
    );
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await shot(`home-${String(width)}`, true);
    }

    step("the goals it has had");
    await page.goto(`${base}/agents/${me}/${BOATS}`);
    await page.getByRole("link", { name: /^What .* said then$/ }).click();
    await page.locator(".gh-found").waitFor();
    const at = new URL(page.url());
    const goals = await four(
      "goals",
      `${at.pathname}${at.search}${at.hash}`,
      [],
    );
    check(
      "it says who gave the agent another job, and which",
      new RegExp(`${LEAD} gave ${BOATS} another job .*${OTHER}`).test(goals),
      goals.slice(0, 900),
    );
    check(
      "it offers to ask again on the one asked for alone",
      (await page.getByRole("link", { name: "Ask for this again" }).count()) ===
        1,
    );

    step("changing a goal says whose job that takes away");
    const theirs = await four("change", `/agents/${me}/${BOATS}?goal=1`, []);
    check(
      "the lead's, by its name",
      theirs.includes(`gave ${BOATS} this job. Give it another`),
    );
    const own = await four("change-own", `/agents/${me}/${SUMS}?goal=1`, []);
    check("one's own", own.includes(`You gave ${SUMS} this job.`));

    step("asked again, of a new agent");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`${base}/agents/${me}/${BOATS}`);
    await page.getByRole("link", { name: "Ask for this again" }).click();
    await page.locator("#agent-login").waitFor();
    check(
      "the address has none of the words",
      !decodeURIComponent(page.url()).includes("boat that"),
    );
    const form = new URL(page.url());
    await four("again-form", `${form.pathname}${form.search}`, []);
    await page.locator("#agent-login").fill(AGAIN);
    await page.getByRole("button", { name: "Create agent" }).click();
    const box = page.locator("#start-message");
    await box.waitFor();
    agents.push(AGAIN);
    await page.waitForTimeout(1_200);
    const kept = await box.inputValue();
    check(
      "the words are in the box, and what the first agent found",
      kept.startsWith(REPLACED) && kept.includes(FOUND),
      kept,
    );
    const next = new URL(page.url());
    await four("again-start", `${next.pathname}${next.search}`, []);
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
