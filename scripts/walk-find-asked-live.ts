// Somebody remembers what they asked for, and not which agent has it (githost#1126): whether Search and the box on Agents
// find the agent and the job by those words, while it waits, is under way and is done. No model runs: the agents' own
// calls are made here.
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-find-asked-live.ts
//
// Everything it makes is named walk-asked-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 15;

const TAG = `walk-asked-${Date.now().toString(36).slice(-5)}`;

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

interface Job {
  /** A name that says nothing of the job, as a team's do. */
  readonly name: string;
  readonly words: string;
  /** The job is an issue, and the words are its title. */
  readonly issue: boolean;
  /** Where it stands: it asks something, is at work, or is done. */
  readonly now: "waits" | "works" | "done";
  readonly says: string;
}
const JOBS: readonly Job[] = [
  {
    name: "ada",
    words: "Make our page about the hall shorter",
    issue: true,
    now: "waits",
    says: "May I leave out the part about the old roof?",
  },
  {
    name: "bo",
    words: "Say on the front page when the ferry goes in winter",
    issue: false,
    now: "works",
    says: "Reading the winter timetable.",
  },
  {
    name: "cleo",
    words: "Print the menu for the regatta dinner",
    issue: false,
    now: "done",
    says: "The menu is at the printer's, 80 copies.",
  },
  {
    name: "dag",
    words: "Find out what it costs to rent out the hall",
    issue: false,
    now: "done",
    says: "Three halls nearby take between 90 and 140 a day.",
  },
  {
    name: "eli",
    words: "Order rope and paint for the jetty",
    issue: true,
    now: "works",
    says: "Comparing two suppliers.",
  },
];
/** What's typed, and whose names it finds. */
const TYPED: readonly {
  readonly shot: string;
  readonly text: string;
  readonly finds: readonly string[];
}[] = [
  { shot: "hall", text: "the hall", finds: ["ada", "dag"] },
  { shot: "ferry", text: "ferry in winter", finds: ["bo"] },
  { shot: "menu", text: "printing the menu", finds: ["cleo"] },
  { shot: "rope", text: "rope", finds: ["eli"] },
  { shot: "some", text: "ferry prices", finds: ["bo"] },
  { shot: "none", text: "lighthouse", finds: [] },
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
  const begin = async (
    { team, start }: PlayedComputer,
    job: Job,
  ): Promise<void> => {
    const name = `${TAG}-${job.name}`;
    const number = Number(
      field(
        await must("POST", `/repos/${repo}/issues`, {
          title: job.issue ? job.words : `Notes of ${job.name}`,
        }),
        "number",
      ),
    );
    await must("POST", "/user/agents", {
      name,
      repositories: [repo],
      role: "write",
    });
    agents.push(name);
    await must("PUT", `/users/${me}/${name}/goal`, {
      sentence: job.issue ? `${repo}#${String(number)}` : job.words,
    });
    const token = await start(name);
    await tool(team, token, "status", { text: job.says });
    if (job.now === "works") return;
    if (job.now === "done")
      await tool(team, token, "goal_done", { evidence: [] });
    else
      await tool(team, token, "comment", {
        repo,
        number,
        markdown: `@${me} ${job.says}`,
        asks: true,
      });
    await turn(team, token, name, "over");
  };
  const four = async (name: string): Promise<void> => {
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
    step("five agents, each asked for something");
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    computer = await playComputer(w, me, `${TAG}-desk`, 8);
    for (const job of JOBS) await begin(computer, job);
    await page.waitForTimeout(8_000);

    for (const { shot: name, text, finds } of TYPED)
      for (const [at, path] of [
        ["search", "/search?q="],
        ["agents", "/agents/find?name="],
      ] as const) {
        step(`"${text}" on ${at}`);
        await page.goto(`${base}${path}${encodeURIComponent(text)}`);
        const html = await page.content();
        const found = JOBS.filter((j) =>
          html.includes(`/agents/${me}/${TAG}-${j.name}"`),
        );
        check(
          `"${text}" on ${at} finds ${finds.length === 0 ? "nobody" : finds.join(" and ")}`,
          found.map((j) => j.name).join(" ") === finds.join(" "),
          found.map((j) => j.name),
        );
        const says = flat(await page.locator("main").innerText());
        console.log(`SAID ${at} ${name}: ${says}`);
        check(
          `"${text}" on ${at} says which wait for a yes`,
          (says.match(/waits for you to agree/g) ?? []).length ===
            found.filter((j) => j.now === "done").length,
        );
        check(
          `"${text}" on ${at} says what each was asked for`,
          found.every((j) => says.includes(j.words)),
        );
        check(
          `"${text}" on ${at} has the badge on each that says it's done`,
          (says.match(/Waiting for you/g) ?? []).length >=
            found.filter((j) => j.now === "done").length,
        );
        await four(`${at}-${name}`);
      }

    step("from the box on Agents");
    await page.setViewportSize({ width: 1440, height: 844 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`${base}/agents`);
    await four("agents");
    await page.getByLabel("Find an agent by name").first().fill("the hall");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/agents\/find\?name=/);
    await page.getByRole("link", { name: /page about the hall/ }).click();
    await page.waitForURL(/\/issues\/\d+/);
    check("the job's words lead to its issue", page.url().includes(TAG));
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
