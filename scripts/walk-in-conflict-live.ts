// An approved change that another merge put in conflict, whose agent heard of it and went to rest without mending it, on a
// deployed githost as a test account: Home shows it to the person, who asks for the rebase with one press on its page, and it
// goes once the agent has brought it up to date (githost#1197, githost#1200). No model runs: the agents' own calls are made here.
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-in-conflict-live.ts
//
// Home shows such a change five minutes after it came into conflict. Everything it makes is named walk-conflict-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { hear, tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 15;

const TAG = `walk-conflict-${Date.now().toString(36).slice(-5)}`;
const HAND = `${TAG}-hand`;
const LEAD = `${TAG}-lead`;
const TITLE = "Set the summer hours";
const MINUTE = 60_000;
/** Home names the change under its agent too, as what it opened, so its title alone doesn't say that it waits. */
const WAITS =
  /another change went in first, and this one doesn.t fit any more/i;

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
const nap = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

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
  const repo = `${me}/${TAG}`;
  const agents: string[] = [];
  let computer: PlayedComputer | undefined;
  let made = false;
  const home = async (): Promise<string> => {
    await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
    return flat(await page.locator("main").innerText());
  };
  /** Opens Home until it has the change, or hasn't. */
  const until = async (there: boolean, most: number): Promise<string> => {
    const end = Date.now() + most;
    let said = await home();
    while (WAITS.test(said) !== there && Date.now() < end) {
      await nap(10_000);
      said = await home();
    }
    return said;
  };
  try {
    step("one agent makes a change and another approves it");
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    for (const name of [HAND, LEAD]) {
      await must("POST", "/user/agents", {
        name,
        repositories: [repo],
        role: "write",
        token: false,
      });
      agents.push(name);
    }
    computer = await playComputer(w, me, `${TAG}-desk`, 4);
    const { team, start } = computer;
    const hand = await start(HAND);
    const lead = await start(LEAD);
    const commit = (branch: string, content: string): Promise<unknown> =>
      tool(team, hand, "commit_files", {
        repo,
        branch,
        from: "main",
        message: TITLE,
        edits: [{ path: "HOURS.md", content }],
      });
    await commit("hours", "Open 7 to 8, June to August.\n");
    const number = Number(
      (
        await tool(team, hand, "open_pull_request", {
          repo,
          head: "hours",
          base: "main",
          title: TITLE,
          body: "What was asked for.",
        })
      )["number"],
    );
    const pull = `/repos/${repo}/pulls/${String(number)}`;
    const read = await must("GET", pull);
    await tool(team, lead, "review_pull_request", {
      repo,
      number,
      event: "APPROVE",
      commit_id: String(field(field(read, "head"), "sha")),
      base: "main",
      body: "Looks right to me.",
    });

    step(
      "another change goes in first, and its agent rests without mending it",
    );
    await must("PUT", `/repos/${repo}/contents/HOURS.md`, {
      message: "Winter hours",
      content: Buffer.from("Open 8 to 4.\n").toString("base64"),
    });
    const since = Date.now();
    // An agent hears of the role it was given about half a minute after, and would be woken by that: it takes it first.
    await nap(45_000);
    for (const [name, token] of [
      [HAND, hand],
      [LEAD, lead],
    ] as const) {
      await hear(team, token);
      await turn(team, token, name, "over");
      await computer.sleep(name);
    }

    step("Home has it");
    const said = await until(true, 9 * MINUTE);
    const after = Math.round((Date.now() - since) / 1000);
    check(
      "it's there, and says that it doesn't fit any more",
      said.includes(TITLE) && WAITS.test(said),
      { after, said: said.slice(0, 900) },
    );
    check(
      "and Home doesn't say that nothing waits",
      !/Nothing.s waiting for you/.test(said),
    );
    console.log(`after ${String(after)} s, Home: ${said.slice(0, 700)}`);
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await nap(400);
        await shot(`home-${String(width)}-${colorScheme}`);
      }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "light" });

    step("she asks for the rebase from its page");
    await page
      .locator("main")
      .getByRole("link", { name: new RegExp(TITLE) })
      .first()
      .click();
    await page.waitForURL(`**/pull/${String(number)}**`);
    const ask = page.getByRole("button", { name: /^Ask .* to rebase$/ });
    await ask.scrollIntoViewIfNeeded();
    await shot("pull-390");
    const wakes = (): number =>
      computer?.told(HAND).filter((kind) => kind === "wake").length ?? 0;
    const before = wakes();
    await ask.click();
    await page.getByText(/You asked .* to rebase/).waitFor();
    await shot("asked-390");
    for (let i = 0; i < 90 && wakes() === before; i++) await nap(1_000);
    check("its agent, asleep, is woken for it", wakes() > before, {
      before,
      told: computer.told(HAND),
    });
    const asked = await until(false, MINUTE);
    check(
      "asked for, it's the agent's again and leaves Home",
      !WAITS.test(asked),
      asked.slice(0, 700),
    );

    step("the agent brings it up to date");
    await turn(team, hand, HAND, "working");
    await hear(team, hand);
    // As a rebase does: the branch goes to a commit of its own on what main is now.
    await commit("hours-again", "Open 7 to 8, June to August, else 8 to 4.\n");
    const again = await must("GET", `/repos/${repo}/branches/hours-again`);
    await must("PATCH", `/repos/${repo}/git/refs/heads/hours`, {
      sha: String(field(field(again, "commit"), "sha")),
      force: true,
    });
    await turn(team, hand, HAND, "over");
    let fits: unknown;
    for (let i = 0; i < 20 && fits !== true; i++) {
      await nap(3_000);
      fits = field(await must("GET", pull), "mergeable");
    }
    check("it fits again", fits === true, fits);
    await page.goto(`${base}/${repo}/pull/${String(number)}`);
    check(
      "and its page asks for no rebase any more",
      (await ask.count()) === 0,
    );
    await shot("mended-390");
  } finally {
    step("takes away what it made");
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
