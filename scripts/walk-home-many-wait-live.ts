// Many agents wait for somebody who remembers what they asked for, and not which agent has it (githost#1124): whether
// Home says, for each, what it was asked for. No model runs: the agents' own calls are made here.
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-home-many-wait-live.ts
//
// Everything it makes is named walk-many-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 25;

const TAG = `walk-many-${Date.now().toString(36).slice(-5)}`;

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Each by a name that says nothing of its job, as a team's do; `asks` for one that stopped to ask. */
const JOBS: readonly {
  readonly name: string;
  readonly title: string;
  readonly asks?: string;
}[] = [
  { name: "ada", title: "Put the summer rates on the page" },
  { name: "bo", title: "Answer the letter from the harbor office" },
  { name: "cleo", title: "Print the menu for the regatta" },
  {
    name: "dag",
    title: "Choose a color for the new buoys",
    asks: "Should the new buoys be red or yellow? The office takes either.",
  },
  { name: "eli", title: "Say when the harbor is shut in January" },
  { name: "finn", title: "Find out which boat is rented most" },
  {
    name: "gus",
    title: "Move the photos to the new gallery",
    asks: "May I delete the old gallery once every photo is moved?",
  },
  { name: "hal", title: "Our page about the hall is too long to read" },
  { name: "ida", title: "Add the winter opening hours to the front door sign" },
];
/** As many again as fold the last lines away. */
const MORE = [
  "Mend the fog bell",
  "Count the life jackets",
  "Write to the sailing school",
  "Order rope for the jetty",
  "List the boats that need paint",
  "Check the first-aid box",
  "Paint the lines in the car park",
  "Renew the harbor's insurance",
  "Mow the grass by the slipway",
  "Label the keys in the office",
  "Fix the light on the pier",
  "Write down how to start the pump",
];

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
  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${TAG}`;
  const agents: string[] = [];
  let computer: PlayedComputer | undefined;
  let made = false;
  const waits = async (
    { team, start }: PlayedComputer,
    { name: short, title, asks }: (typeof JOBS)[number],
  ): Promise<void> => {
    const name = `${TAG}-${short}`;
    const issue = Number(
      field(await must("POST", `/repos/${repo}/issues`, { title }), "number"),
    );
    await must("POST", "/user/agents", {
      name,
      repositories: [repo],
      role: "write",
    });
    agents.push(name);
    await must("PUT", `/users/${me}/${name}/goal`, {
      sentence: `${repo}#${String(issue)}`,
    });
    const token = await start(name);
    if (asks === undefined)
      await tool(team, token, "goal_done", { evidence: [] });
    else
      await tool(team, token, "comment", {
        repo,
        number: issue,
        markdown: `@${me} ${asks}`,
        asks: true,
      });
    await turn(team, token, name, "over");
  };
  const look = async (
    name: string,
    titles: readonly string[],
  ): Promise<void> => {
    await page.waitForTimeout(8_000);
    await page.goto(`${base}/`);
    const says = flat(await page.locator("main").innerText());
    console.log(`SAID ${name}: ${says}`);
    const text = flat((await page.locator("main").textContent()) ?? "");
    // At most twenty are named (Needs.MAX_NAMED), whoever has waited longest first.
    const missing = titles.slice(0, 20).filter((t) => !text.includes(t));
    check(`${name}: Home says what each was asked for`, missing.length === 0, {
      missing,
    });
    check(
      `${name}: the first line counts them all`,
      says.startsWith(`${String(titles.length)} of your agents are waiting`),
      says.slice(0, 60),
    );
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
  };
  try {
    step("nine agents wait");
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    computer = await playComputer(w, me, `${TAG}-desk`, 24);
    for (const job of JOBS) await waits(computer, job);
    await look(
      "nine",
      JOBS.map((j) => j.title),
    );
    await page.emulateMedia({ colorScheme: "light" });
    await page.getByRole("link", { name: /about the hall/ }).click();
    await page.waitForURL(/\/agents\/.*#goal$/);
    check("the hall's leads to its agent", page.url().includes(`${TAG}-hal`));
    await shot("hall", true);

    step("twenty-one do");
    // Each makes an issue, an agent and a goal: a fast machine runs into the account's limit on requests, and couldn't
    // take away what it made either.
    for (const [i, title] of MORE.entries()) {
      await waits(computer, { name: `more-${String(i)}`, title });
      await page.waitForTimeout(6_000);
    }
    await look("many", [...JOBS.map((j) => j.title), ...MORE]);
    const more = page.locator(".wt-rest > summary");
    if ((await more.count()) > 0) {
      await more.click();
      await shot("many-open", true);
    }
  } finally {
    step("takes away what was made");
    for (const name of agents) {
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
