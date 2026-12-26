// Whose turn it is, on Home (githost#1067, githost#1084, githost#1094), as a test account: agents that rest on what their
// person wrote, in a comment and in a message; one whose issue was closed by a merge it waited for, with its goal still
// open; and one whose merged job is done. The computer is made up and no model runs, so nobody pays for it.
//
//   LOOK_OUT=<folder> node scripts/live-here.ts scripts/walk-home-whose-turn-live.ts
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-home-whose-turn-live.ts
//
// Everything it makes is named walk-turn-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 20;

const TAG = `walk-turn-${Date.now().toString(36).slice(-5)}`;
const CONTACT = `${TAG}-contact`;
const HOURS = `${TAG}-hours`;
const PRICES = `${TAG}-prices`;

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
  const main = page.locator("main");
  const words = async (): Promise<string> => flat(await main.innerText());
  const line = async (): Promise<string> =>
    flat(await main.locator("h1").first().innerText());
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
        if (width === 390)
          await shot(`${name}-first-screen-${colorScheme}`, false);
      }
  };
  /** Home again until it says so, as word reaches it a moment later. */
  const until = async (
    what: string,
    ok: (main: string) => boolean,
  ): Promise<void> => {
    let said = "";
    let came = false;
    for (let i = 0; i < 40 && !came; i++) {
      if (i > 0) await nap(2_000);
      await page.goto(`${base}/`);
      said = await words();
      came = ok(said);
    }
    check(what, came, said);
    console.log(`line: ${await line()}`);
    console.log(`Home: ${said}`);
  };

  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${TAG}`;
  const agents: string[] = [];
  let computer: PlayedComputer | undefined;
  let made = false;
  try {
    step("makes a repository and a made-up computer");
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

    /** An agent set on an issue of theirs, in its first turn. */
    const setOn = async (
      name: string,
      title: string,
    ): Promise<{ readonly token: string; readonly issue: number }> => {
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
      return { token: await start(name), issue };
    };
    /** Its turn ends with its goal not done, and nothing it waits for. */
    const stops = async (name: string, token: string): Promise<void> => {
      const goal = field(
        await must("GET", `/users/${me}%2F${name}/goal`),
        "goal",
      );
      await turn(team, token, name, "over");
      await tool(team, token, "turn_rest", {
        version: field(goal, "version"),
        as: "idle",
      });
      await nap(3_000);
    };
    /** Opens a pull request that closes its issue. */
    const opens = async (
      token: string,
      issue: number,
      title: string,
      left: readonly string[] = [],
    ): Promise<number> => {
      const branch = `work-${String(issue)}`;
      await tool(team, token, "commit_files", {
        repo,
        branch,
        from: "main",
        message: title,
        edits: [{ path: `${branch}.md`, base: null, content: `${title}.\n` }],
      });
      const opened = await tool(team, token, "open_pull_request", {
        repo,
        head: branch,
        base: "main",
        title,
        body: `Closes #${String(issue)}.`,
        ...(left.length === 0 ? {} : { after_merge: left }),
      });
      return Number(opened["number"]);
    };
    const merges = async (pull: number): Promise<void> => {
      await page.goto(`${base}/${repo}/pull/${String(pull)}`);
      await page.locator("#merge .btn-merge").click();
      await page.locator(".merge-box.merged").waitFor();
    };

    step("an agent's issue is closed by the merge it waited for");
    const hours = await setOn(HOURS, "The opening hours are wrong");
    const pull = await opens(hours.token, hours.issue, "Put the hours right");
    await tool(team, hours.token, "status", {
      text: `The hours are right in ${repo}#${String(pull)}. Waiting for you to merge it.`,
    });
    await stops(HOURS, hours.token);
    await until(
      "it waits for whoever may merge it",
      (m) =>
        m.includes("Put the hours right in ") &&
        m.includes("asked nobody to look"),
    );
    await four("before-the-merge");
    await merges(pull);
    await until("nothing's wrong once it's merged", (m) =>
      m.includes("hasn't said that its goal is done"),
    );
    const over = await words();
    check(
      "and nothing says that it waits for the merge",
      !/ended its turn/i.test(over) && !over.includes("Waiting for you to"),
      over,
    );
    await four("after-the-merge");

    step("an agent stops at “tomorrow”, written on its issue");
    const contact = await setOn(CONTACT, "The contact form doesn't send");
    await tool(team, contact.token, "comment", {
      repo,
      number: contact.issue,
      markdown: "It sends now. Try it, and tell me what it should say then.",
    });
    await must(
      "POST",
      `/repos/${repo}/issues/${String(contact.issue)}/comments`,
      {
        body: `@${me}/${CONTACT} Thanks! I'll try it **tomorrow** and tell you what it should say.`,
      },
    );
    await nap(4_000);
    await turn(team, contact.token, CONTACT, "working");
    await stops(CONTACT, contact.token);
    const TURN = "rests until you write to it again.";
    await until("the first line says whose turn it is", (m) =>
      m.includes(TURN),
    );
    check(
      "and the row quotes what they wrote",
      (await words()).includes(
        "ago: Thanks! I'll try it tomorrow and tell you what it should say.",
      ),
      await words(),
    );
    await four("tomorrow");

    step("one is done, and another stops at a message");
    const prices = await setOn(PRICES, "Print the prices");
    const second = await opens(prices.token, prices.issue, "Print the prices", [
      "Hang the list by the door",
    ]);
    await tool(team, prices.token, "goal_done", {
      evidence: [{ kind: "pull_request", ref: `${repo}#${String(second)}` }],
    });
    await turn(team, prices.token, PRICES, "over");
    await merges(second);
    await until("the merged one is done", (m) => m.includes("so this is done"));
    const done = await words();
    const row = done.slice(done.indexOf("You merged"));
    check(
      "and its row doesn't say how long it has waited or rested since",
      !/^You merged[^“]*?(Waiting|Resting) for/.test(row),
      row,
    );
    await page.goto(`${base}/agents/${me}/${HOURS}`);
    await page.locator("#write-text").fill("Not tonight, I'm at the harbor.");
    await page.getByRole("button", { name: "Send" }).click();
    await nap(4_000);
    await turn(team, hours.token, HOURS, "working");
    await stops(HOURS, hours.token);
    await until("two rest on their word", (m) =>
      m.includes("rest until you write to them again."),
    );
    check(
      "and the message is quoted",
      (await words()).includes("Not tonight, I'm at the harbor."),
      await words(),
    );
    const first = await line();
    check(
      "what a merge left is said, and never that nobody waits",
      first.indexOf("left you something to do") > 0 &&
        !first.includes("is waiting for you"),
      first,
    );
    await four("two");
    const job = main.locator(".hl-goal a").first();
    console.log(`job: ${flat(await job.innerText())}`);
    await job.click();
    await page.waitForURL(/\/issues\/\d+$/);
    check("a job's title opens its issue", true);
  } finally {
    step("takes away what was made");
    for (const name of agents) {
      const r = await api("POST", `/users/${me}/${name}/retire`);
      if (r.status >= 300) check(`${name} is retired`, false, r.status);
    }
    if (made)
      check(
        "the repository is deleted",
        (await api("DELETE", `/repos/${repo}`)).status < 300,
      );
    await computer?.remove();
  }
}
