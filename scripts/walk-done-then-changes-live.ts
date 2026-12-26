// An agent says that its goal is done with its pull request open, and its person asks for changes there (githost#1081):
// what Home, the agent's page and the pull request say of whose turn it is, before and after, and once the agent has read
// it. The computer is made up and no model runs, so this shows the words and never what a real agent does next.
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-done-then-changes-live.ts
//
// Everything it makes is named walk-back-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 15;

const TAG = `walk-back-${Date.now().toString(36).slice(-5)}`;
const RATES = `${TAG}-rates`;
const TITLE = "The boat rates are on the page";

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
const nap = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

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
  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${TAG}`;
  let computer: PlayedComputer | undefined;
  let made = false;
  let agent = false;
  try {
    step("an agent says it's done, with its pull request open");
    // Making this account's token leaves it a notice.
    await must("PUT", "/notifications", {});
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    computer = await playComputer(w, me, `${TAG}-desk`);
    const { team, start } = computer;
    const issue = Number(
      field(
        await must("POST", `/repos/${repo}/issues`, {
          title: "Put the boat rates on the page",
        }),
        "number",
      ),
    );
    await must("POST", "/user/agents", {
      name: RATES,
      repositories: [repo],
      role: "write",
    });
    agent = true;
    await must("PUT", `/users/${me}/${RATES}/goal`, {
      sentence: `${repo}#${String(issue)}`,
    });
    const token = await start(RATES);
    await tool(team, token, "commit_files", {
      repo,
      branch: "rates",
      from: "main",
      message: TITLE,
      edits: [
        { path: "rates.md", base: null, content: "Rowing boat: 10 euros.\n" },
      ],
    });
    const pull = Number(
      (
        await tool(team, token, "open_pull_request", {
          repo,
          head: "rates",
          base: "main",
          title: TITLE,
          body: `Closes #${String(issue)}.`,
          reviewers: [me],
        })
      )["number"],
    );
    await tool(team, token, "status", {
      text: `The boat rates are ready to look at in ${repo}#${String(pull)}.`,
    });
    await tool(team, token, "goal_done", {
      evidence: [{ kind: "pull_request", ref: `${repo}#${String(pull)}` }],
    });
    await turn(team, token, RATES, "over");
    await nap(5_000);

    const all = async (when: string): Promise<void> => {
      for (const [where, path] of [
        ["home", "/"],
        ["agent", `/agents/${me}/${RATES}`],
        ["pull", `/${repo}/pull/${String(pull)}`],
      ] as const) {
        await page.goto(`${base}${path}`);
        await nap(1_500);
        console.log(
          `${when}, ${where}: ${flat(await page.locator("main").innerText()).slice(0, 1_800)}`,
        );
        await four(`${when}-${where}`);
      }
    };
    await all("done");

    step("its person asks for changes");
    await must("POST", `/repos/${repo}/pulls/${String(pull)}/reviews`, {
      event: "REQUEST_CHANGES",
      body: "The rowing boat is 12 euros, not 10.",
    });
    await nap(5_000);
    await all("asked");

    step("the agent has read it, and is at work");
    for (let i = 0; i < 6; i++) {
      const said = await tool(team, token, "take_delivery", {
        wait: 5,
        questions: true,
      });
      const id = field(said["delivery"], "id");
      if (id === undefined) break;
      console.log(
        `it hears: ${JSON.stringify(said["delivery"]).slice(0, 700)}`,
      );
      await tool(team, token, "ack_delivery", { id });
    }
    await turn(team, token, RATES, "working");
    await nap(4_000);
    await all("read");
  } finally {
    step("takes away what was made");
    if (agent) {
      const r = await api("POST", `/users/${me}/${RATES}/retire`);
      check("the agent is retired", r.status < 300, r.status);
    }
    if (made)
      check(
        "the repository is deleted",
        (await api("DELETE", `/repos/${repo}`)).status < 300,
      );
    await computer?.remove();
  }
}
