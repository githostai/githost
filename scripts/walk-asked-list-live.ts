// What somebody asked their agents for stays on Home's list however many they lead (githost#1130), and a question they
// answered or closed is over, while another agent's on the same issue still waits (githost#1160). On the way: a question in
// an edited comment (githost#976), an agent that only wrote to another (githost#1161), and search for a job that was
// given up (githost#1127). No model runs: the agents' own calls are made here.
//
//   GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-asked-list-live.ts
//   node scripts/live-here.ts scripts/walk-asked-list-live.ts
//
// Everything it makes is named yard…, and goes at the end. It counts what the account asked for, so nobody else's walk
// should be on that account meanwhile.
import type { LiveWalk } from "./live.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 30;
// New each time: a deleted repository holds its name for a while.
const TAG = `yard${Date.now().toString(36).slice(-4)}`;
const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (t: string): string => t.replace(/\s+/g, " ").trim();
const JOBS: Record<string, string> = {
  ada: "Make our page about the hall shorter",
  bo: "Say on the front page when the ferry goes in winter",
  cleo: "Find out what it costs to rent out the hall",
  dag: "Order rope and paint for the jetty",
  eli: "List the boats that need paint before Easter",
  finn: "Move the photos to the new gallery",
  gus: "Count the life jackets in the shed",
  hana: "Write the invitation for the volunteers' evening",
};
const NINTH = "Count the boats that still need a lamp";
const WHOLE = [
  "The hall's page has three parts, and the old roof is the longest.",
  "May I leave out the part about the old roof?",
  "If not, I'll shorten the other two and leave that one as it is.",
];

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
  const repo = `${me}/${TAG}-site`;
  const agents: string[] = [];
  let computer: PlayedComputer | undefined;
  let made = false;
  const home = async (): Promise<{ lead: string; all: string }> => {
    await page.goto(`${base}/`);
    const yr = page.locator("details.yr");
    if ((await yr.count()) === 0)
      return { lead: "", all: flat(await page.locator("main").innerText()) };
    await page.evaluate("document.querySelector('details.yr').open = true");
    return {
      lead: flat(await yr.locator("summary").innerText()),
      all: flat(await yr.innerText()),
    };
  };
  const count = (lead: string): number =>
    Number(/You asked for (\d+)/.exec(lead)?.[1] ?? 0);
  const waiting = async (): Promise<string> => {
    await page.goto(`${base}/`);
    const s = page.locator("section.wt");
    return (await s.count()) === 0 ? "" : flat(await s.innerText());
  };
  const until = async (
    what: string,
    met: () => Promise<boolean>,
    saw?: () => Promise<unknown>,
  ): Promise<void> => {
    const from = Date.now();
    for (let i = 0; i < 15; i++) {
      if (await met())
        return check(
          what,
          true,
          `${String(Math.round((Date.now() - from) / 1000))} s`,
        );
      await page.waitForTimeout(3_000);
    }
    check(what, false, saw === undefined ? undefined : await saw());
  };
  const four = async (
    name: string,
    before?: () => Promise<void>,
  ): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await before?.();
        await page.waitForTimeout(500);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.setViewportSize({ width: 1440, height: 844 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const open = async (): Promise<void> => {
    await page.evaluate("document.querySelector('details.yr').open = true");
  };
  const issue = async (title: string): Promise<number> =>
    Number(
      field(await must("POST", `/repos/${repo}/issues`, { title }), "number"),
    );
  const hire = async (name: string, words: string): Promise<void> => {
    await must("POST", "/user/agents", {
      name: `${TAG}-${name}`,
      repositories: [repo],
      role: "write",
    });
    agents.push(`${TAG}-${name}`);
    await must("PUT", `/users/${me}/${TAG}-${name}/goal`, { sentence: words });
  };
  try {
    step("Home as it is");
    const was = await home();
    const n0 = count(was.lead);

    step("eight agents, each asked for something");
    await must("POST", "/user/repos", {
      name: `${TAG}-site`,
      private: true,
      auto_init: true,
    });
    made = true;
    const c = await playComputer(w, me, `${TAG}-desk`, 12);
    computer = c;
    const { team } = c;
    const tokens: Record<string, string> = {};
    for (const [name, words] of Object.entries(JOBS)) {
      await hire(name, words);
      tokens[name] = await c.start(`${TAG}-${name}`);
      await tool(team, tokens[name] ?? "", "status", {
        text: `On it: ${words.toLowerCase()}.`,
      });
    }
    const say = (
      name: string,
      t: string,
      args: object,
    ): Promise<Record<string, unknown>> =>
      tool(team, tokens[name] ?? "", t, args);
    const rest = (name: string): Promise<unknown> =>
      turn(team, tokens[name] ?? "", `${TAG}-${name}`, "over");
    let now = await home();
    await until(
      "Home lists all eight, though she leads more than six",
      async () => {
        now = await home();
        return Object.values(JOBS).every((j) => now.all.includes(j));
      },
      async () => now,
    );
    check("and counts eight more", count(now.lead) === n0 + 8, {
      was: was.lead,
      now: now.lead,
    });

    step("a ninth starts, with Home read all along");
    await hire("ivo", NINTH);
    const counts: number[] = [];
    let lost: string[] = [];
    const starting = c.start(`${TAG}-ivo`);
    for (let i = 0; i < 8; i++) {
      now = await home();
      counts.push(count(now.lead));
      lost = [
        ...lost,
        ...Object.values(JOBS).filter((j) => !now.all.includes(j)),
      ];
    }
    tokens["ivo"] = await starting;
    now = await home();
    check(
      "none of the eight leaves the list, and the ninth is on it",
      lost.length === 0 && now.all.includes(NINTH),
      { counts, lost, lead: now.lead },
    );

    step("ada asks in three paragraphs, on an issue");
    const hall = await issue("The page about the hall");
    const askHall = (words: string) => ({
      repo,
      number: hall,
      markdown: `@${me} ${words}`,
      asks: true,
    });
    await say("ada", "comment", askHall(WHOLE.join("\n\n")));
    await rest("ada");
    let wt = "";
    await until(
      "Home shows ada's question whole",
      async () => {
        wt = await waiting();
        return WHOLE.every((p) => wt.includes(p));
      },
      async () => wt,
    );

    step("dag asks in the second paragraph, then edits the comment (#976)");
    const rope = await issue("Rope for the jetty");
    const ROPE = "Is 40 meters enough, or should I order 60?";
    const said = await say("dag", "comment", {
      repo,
      number: rope,
      markdown: `@${me} I have two offers for the rope.\n\n${ROPE}`,
      asks: true,
    });
    await rest("dag");
    await until(
      "Home has dag's question",
      async () => (await waiting()).includes(ROPE),
      waiting,
    );
    await say("dag", "edit_comment", {
      repo,
      comment: Number(said["id"]),
      markdown: `@${me} I have two offers for the rope, both from the same shop.\n\n${ROPE}\n\nThe paint is ordered.`,
    });
    await page.waitForTimeout(10_000);
    await until(
      "edited, its question is still there",
      async () => (await waiting()).includes(ROPE),
      waiting,
    );

    step("she answers ada, and bo asks on the same issue (#1160)");
    await must("POST", `/repos/${repo}/issues/${String(hall)}/comments`, {
      body: "Yes, leave the roof out.",
    });
    await until(
      "ada's question has left Home",
      async () => !(await waiting()).includes("old roof"),
      waiting,
    );
    await say(
      "bo",
      "comment",
      askHall("Does the hall's page also need the winter ferry?"),
    );
    await rest("bo");
    await until(
      "bo's is there",
      async () => (await waiting()).includes("winter ferry?"),
      waiting,
    );
    wt = await waiting();
    check(
      "and ada's hasn't come back",
      !wt.includes("old roof") && !wt.includes(`${TAG}-ada`),
      wt,
    );

    step("cleo asks there too, and she closes only cleo's");
    await say(
      "cleo",
      "comment",
      askHall("May I say on the page that the hall costs 140 a day?"),
    );
    await rest("cleo");
    await until(
      "both wait",
      async () => {
        wt = await waiting();
        return wt.includes("winter ferry?") && wt.includes("140 a day?");
      },
      async () => wt,
    );
    await open();
    const listed = flat(await page.locator("details.yr").innerText());
    check(
      "the list says she answered ada, and not that ada waits for her",
      new RegExp(`${JOBS["ada"] ?? ""} You answered`).test(listed),
      listed.slice(0, 900),
    );
    await four("home-questions", async () => {
      await page.goto(`${base}/`);
    });
    await page.goto(`${base}/`);
    const row = page.locator(".wt-row", { hasText: "140 a day?" });
    await row.locator(".wt-act button, .wt-act summary").first().click();
    await page.waitForTimeout(1_500);
    await shot("closing", true);
    await until(
      "cleo's is gone, and bo's still waits",
      async () => {
        wt = await waiting();
        return !wt.includes("140 a day?") && wt.includes("winter ferry?");
      },
      async () => wt,
    );

    await open();
    const closed = flat(await page.locator("details.yr").innerText());
    check(
      "the list says that she closed cleo's",
      new RegExp(`${JOBS["cleo"] ?? ""} You closed its question`).test(closed),
      closed.slice(0, 900),
    );

    step("eli tells finn something, and rests (#1161)");
    await say("eli", "send", {
      to: `${me}/${TAG}-finn`,
      text: "The photos of the boats are in the shed's folder.",
    });
    await rest("eli");
    await until(
      "eli's page says whom it wrote to",
      async () => {
        await page.goto(`${base}/agents/${me}/${TAG}-eli`);
        return flat(await page.locator("main").innerText()).includes(
          "Wrote to ",
        );
      },
      async () => flat(await page.locator("main").innerText()).slice(0, 600),
    );
    const its = flat(await page.locator("main").innerText());
    check(
      "and not that it waits for finn",
      !/Waiting for (an answer|yard)/.test(its),
      /.{0,60}Wrote to .{0,140}/.exec(its)?.[0],
    );
    await four("wrote-to");

    step("gus is done, and hana gets another job from her; then search");
    await say("gus", "goal_done", { evidence: [] });
    await rest("gus");
    await must("PUT", `/users/${me}/${TAG}-hana/goal`, {
      sentence: "Put up the posters for the regatta",
    });
    await until(
      "Home says gus's waits for her check, and has both of hana's",
      async () => {
        now = await home();
        return (
          now.all.includes(JOBS["hana"] ?? "") &&
          now.all.includes("Put up the posters for the regatta") &&
          now.all.includes(JOBS["gus"] ?? "")
        );
      },
      async () => now,
    );
    await four("list", async () => {
      await page.goto(`${base}/`);
      await open();
    });
    await until("search finds the job hana was taken off", async () => {
      await page.goto(`${base}/search?type=agents&q=volunteers`);
      return flat(await page.locator("main").innerText()).includes(
        JOBS["hana"] ?? "",
      );
    });
    await shot("search-earlier", true);

    step("she retires ivo herself, its job not done (githost#1165)");
    await must("POST", `/users/${me}/${TAG}-ivo/retire`, {});
    await until(
      "Home says that she did that, and not that it went wrong",
      async () => {
        now = await home();
        const row = flat(
          await page
            .locator("details.yr li", { hasText: NINTH })
            .first()
            .innerText(),
        );
        return row.includes("You retired the agent");
      },
      async () => now,
    );
    check(
      "and counts it among what she put aside",
      /you put aside \d+/.test(now.lead),
      now.lead,
    );
    await four("retired", async () => {
      await page.goto(`${base}/`);
      await open();
    });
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
