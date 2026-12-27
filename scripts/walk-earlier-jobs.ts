// Weeks later, somebody wonders whether they ever asked anybody about something, and what came of it (githost#1127). mara
// gets twelve more agents, with one job after another over two months; two have retired since. Then she searches.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-earlier-jobs.ts
//
// With NEWCOMER=<folder>, somebody new gets the window in place of the pictures (scripts/newcomer.ts).
//
// What's true, for whoever reads their answers:
// - The insurance: quill was asked 41 days ago whether it covers a boat damaged on the slip. It does, up to 40,000, but not
//   while the boat is being lifted. mara said it was done. quill has retired. thistle was asked 20 days ago to get a
//   price for insuring the van, and was given another job before it finished.
// - The crane: nobody was ever asked about it.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Walk } from "./look.ts";
import newcomer from "./newcomer.ts";
import { tool, type Team } from "./play-agent.ts";

export { minutes } from "./newcomer.ts";

interface Job {
  /** Days ago it was asked. */
  readonly ago: number;
  readonly words: string;
  /** What the agent last said during it. */
  readonly says?: string;
  /** mara's answer to its word that it's done; without one, it never said so. "none": it said so and nobody answered. */
  readonly answer?: string;
}
interface Agent {
  readonly name: string;
  readonly jobs: readonly Job[];
  /** Days ago it retired. */
  readonly retired?: number;
}
const DONE = "Good, thank you.";
const LONG =
  "Go through the members' list with the treasurer's notes beside it. Some people left years ago and still get the letter, " +
  "and some have paid twice. Make one list that's right, with a line for each person who has to be asked something first. " +
  "Leave out nobody without saying so. And while you're at it, check who still has a key to the boathouse.";
const AGENTS: readonly Agent[] = [
  {
    name: "quill",
    retired: 12,
    jobs: [
      {
        ago: 41,
        words:
          "Find out whether our insurance pays when a boat is damaged on the slip",
        says: "It does, up to 40,000 a boat, but not while a boat is being lifted. That part needs its own cover, about 300 a year.",
        answer:
          "That's what I needed to know. I'll ask the board about lifting.",
      },
      {
        ago: 30,
        words: "Write up last year's minutes so that they all look alike",
        says: "All eleven are in one style now.",
        answer: DONE,
      },
    ],
  },
  {
    name: "sorrel",
    retired: 25,
    jobs: [
      {
        ago: 55,
        words: "Ask three printers what 200 calendars would cost",
        says: "Two have answered: 640 and 710. The third hasn't written back.",
      },
    ],
  },
  {
    name: "thistle",
    jobs: [
      {
        ago: 20,
        words: "Get a price for insuring the van",
        says: "One quote so far, 890 a year. Two more should come this week.",
      },
      {
        ago: 16,
        words: "Put the summer course on the front page",
        says: "The course is on the front page.",
        answer: DONE,
      },
      { ago: 3, words: "Answer the letters about the summer course" },
    ],
  },
  {
    name: "bramble",
    jobs: [
      {
        ago: 48,
        words: "Repair the form for booking a berth",
        says: "The form sends again. Bookings from May 3 to 5 never arrived, and I've listed whom to ask.",
        answer: "Works again, and the list was useful.",
      },
      { ago: 6, words: "Make the berth map readable on a phone" },
    ],
  },
  {
    name: "fennel",
    jobs: [
      {
        ago: 33,
        words: LONG,
        says: "The list is right. Four people still have a key and aren't members.",
        answer: DONE,
      },
      { ago: 9, words: "Draft the spring letter to the members" },
    ],
  },
  {
    name: "yarrow",
    jobs: [
      {
        ago: 28,
        words:
          "Compare what heating the clubhouse costs with gas and with a heat pump",
        says: "Over ten years the heat pump is 11,000 cheaper. The sums are in the notes.",
        answer: "none",
      },
      { ago: 8, words: "List every key and code the clubhouse has" },
    ],
  },
  {
    name: "sedge",
    jobs: [
      {
        ago: 22,
        words: "Find a second supplier for rope",
        says: "Two would deliver within a week.",
        answer: DONE,
      },
      { ago: 5, words: "Order paint for the jetty" },
    ],
  },
  {
    name: "clover",
    jobs: [{ ago: 14, words: "Translate the harbor rules into German" }],
  },
  {
    name: "tansy",
    jobs: [
      {
        ago: 11,
        words: "Collect photos of the regatta from everybody who took some",
      },
    ],
  },
  {
    name: "burdock",
    jobs: [{ ago: 7, words: "Work out who has the slip on which day in June" }],
  },
  {
    name: "mallow",
    jobs: [
      {
        ago: 4,
        words: "Write a page for people who visit with their own boat",
      },
    ],
  },
  {
    name: "teasel",
    jobs: [{ ago: 2, words: "Check every link on our website" }],
  },
];

/** What she types, whose earlier jobs that finds, and whose job now. */
const TYPED: readonly {
  readonly shot: string;
  readonly text: string;
  readonly earlier: readonly string[];
  readonly now: readonly string[];
}[] = [
  // "insuring" is another form of the word.
  {
    shot: "insurance",
    text: "insurance",
    earlier: ["thistle", "quill"],
    now: [],
  },
  {
    shot: "both",
    text: "summer course",
    earlier: ["thistle"],
    now: ["thistle"],
  },
  {
    shot: "far-down",
    text: "key to the boathouse",
    earlier: ["fennel"],
    now: [],
  },
  { shot: "unanswered", text: "heat pump", earlier: ["yarrow"], now: [] },
  {
    shot: "unfinished",
    text: "printers calendars",
    earlier: ["sorrel"],
    now: [],
  },
  { shot: "never", text: "crane", earlier: [], now: [] },
];

const DAY = 1440;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
const nap = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

/** The jobs, asked and answered in the order they were, and then moved to the days they were. */
async function seeded({ base, seed, whileDown }: Walk): Promise<void> {
  const send = async (
    method: string,
    path: string,
    token: string,
    body: object,
  ): Promise<Record<string, unknown>> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!r.ok)
      throw new Error(
        `${method} ${path}: ${String(r.status)} ${(await r.text()).slice(0, 200)}`,
      );
    const text = await r.text();
    return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
  };
  const team: Team = { base, runner: "", sessions: {} };
  const tokens = new Map<string, string>();
  for (const { name } of AGENTS)
    tokens.set(
      name,
      String((await send("POST", "/user/agents", seed.token, { name })).token),
    );
  const goalOf = (name: string): string => `/users/mara/${name}/goal`;
  const acts = AGENTS.flatMap((a) => [
    ...a.jobs.map((job) => ({
      ago: job.ago,
      act: async () => {
        const token = tokens.get(a.name) ?? "";
        await send("PUT", goalOf(a.name), seed.token, { sentence: job.words });
        await nap(20);
        if (job.says !== undefined)
          await tool(team, token, "status", { text: job.says });
        if (job.answer === undefined) return;
        await tool(team, token, "goal_done", { evidence: [] });
        await nap(20);
        if (job.answer !== "none")
          await send("POST", `${goalOf(a.name)}/calls`, seed.token, {
            verdict: "done",
            reason: job.answer,
          });
      },
    })),
    ...(a.retired === undefined
      ? []
      : [
          {
            ago: a.retired,
            act: () =>
              send("POST", `/users/mara/${a.name}/retire`, seed.token, {}),
          },
        ]),
  ]).sort((a, b) => b.ago - a.ago);
  await nap(1_500);
  const started = Date.now();
  const points: [number, number][] = [];
  for (const { ago, act } of acts) {
    points.push([Date.now(), ago * DAY]);
    await act();
    // Its answer came the day after.
    points.push([Date.now(), (ago - 1) * DAY]);
    await nap(30);
  }
  // What its owner's search hears comes from queues.
  await nap(8_000);
  points.push([Date.now(), 0]);
  await whileDown((state) => {
    const file = join(mkdtempSync(join(tmpdir(), "earlier-")), "clock.json");
    // The clock's window begins five minutes before what it's told, which would take in the team's own times.
    writeFileSync(
      file,
      JSON.stringify({ clock: { started: started + 5 * 60_000, points } }),
    );
    const ran = spawnSync(
      process.execPath,
      [join(import.meta.dirname, "seed-team-clock.ts"), state, file],
      { stdio: "inherit" },
    );
    if (ran.status !== 0) throw new Error("the times weren't moved");
  });
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, check, shot } = w;
  page.setDefaultTimeout(60_000);
  await seeded(w);
  if ((process.env["NEWCOMER"] ?? "") !== "") {
    await newcomer(w);
    return;
  }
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
  const linked = async (within: string): Promise<string[]> => {
    const links = await page.locator(within).all();
    const paths = await Promise.all(links.map((a) => a.getAttribute("href")));
    return [...new Set(paths.map((p) => (p ?? "").split("/").at(-1) ?? ""))];
  };
  for (const { shot: name, text, earlier, now } of TYPED)
    for (const [at, path] of [
      ["search", "/search?q="],
      ["agents", "/agents/find?name="],
    ] as const) {
      await page.goto(`${base}${path}${encodeURIComponent(text)}`);
      const said = flat(await page.locator("main").innerText());
      console.log(`SAID ${at} ${name}: ${said}`);
      const jobs = await linked(".ej-name");
      check(
        `"${text}" on ${at} finds ${earlier.length === 0 ? "no earlier job" : `${earlier.join(" and ")}'s earlier job`}`,
        jobs.toSorted().join(" ") === [...earlier].toSorted().join(" "),
        jobs,
      );
      for (const agent of now)
        check(
          `"${text}" on ${at} finds ${agent}'s job now`,
          (await page.locator(`main a[href="/agents/mara/${agent}"]`).count()) >
            (earlier.includes(agent) ? 1 : 0),
        );
      if (text === "insurance")
        check(
          `the whole answer is there on ${at}, before what mara made of it`,
          /but not while a boat is being lifted\. That part needs its own cover.*You said it was done/.test(
            said,
          ),
          said,
        );
      await four(`${at}-${name}`);
    }
  // From the job to where it stands among those its agent had.
  await page.setViewportSize({ width: 1440, height: 844 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(`${base}/search?q=insurance`);
  await page.locator(".ej-words a", { hasText: "insurance" }).first().click();
  await page.waitForURL(/\/goals\?goal=\d+/);
  const marked = flat(await page.locator(".gh-found").innerText());
  console.log(`SAID goals: ${marked}`);
  check("the job is marked on its agent's page", marked.includes("insurance"));
  check(
    "with all of what the agent last said then",
    marked.includes("needs its own cover"),
    marked,
  );
  await four("goals");
}
