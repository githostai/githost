// Once somebody has answered an agent, by any of the ways, Home doesn't ask them again (githost#1098): changes asked for, a
// merge, Done, Not yet, a comment, a message, and a question closed without a word. Each is done, and Home is opened at
// once and again and again for a while, since word of it reaches the agent's own record a moment later. Then what's below
// a row that goes while Home is open stays where it is. The computer is made up and no model runs, so nobody pays for it.
//
//   LOOK_OUT=<folder> node scripts/live-here.ts scripts/walk-home-just-answered-live.ts
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-home-just-answered-live.ts
//
// Everything it makes is named walk-said-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 30;

const TAG = `walk-said-${Date.now().toString(36).slice(-5)}`;
/** How long Home is watched after an answer. */
const WATCH_MS = 8_000;

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
/** An agent set on an issue. */
interface OnIssue {
  readonly name: string;
  readonly token: string;
  readonly issue: number;
}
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
  const rowOf = (agent: string) =>
    page.locator(".wt-row", {
      has: page.locator(`.wt-name[title$="/${agent}"]`),
    });
  const agentsOf = async (agent: string): Promise<string> => {
    const row = page.locator(".hl-agent", {
      has: page.locator(`.hl-name[title$="/${agent}"]`),
    });
    return (await row.count()) === 0 ? "" : flat(await row.innerText());
  };
  /** Home until the agent waits on it. */
  const waits = async (agent: string): Promise<void> => {
    for (let i = 0; i < 40; i++) {
      await page.goto(`${base}/`);
      // A question's own words come a moment after the row.
      if (
        (await rowOf(agent).count()) > 0 &&
        !(await rowOf(agent).innerText()).includes("asked you in a message")
      ) {
        console.log(`${agent} asks: ${flat(await rowOf(agent).innerText())}`);
        return;
      }
      await nap(1_500);
    }
    check(`${agent} waits on Home`, false);
  };
  /** Opens Home over and over from the moment they've been answered, and says when it still asked. */
  const never = async (
    answered: readonly { readonly name: string }[],
  ): Promise<void> => {
    const from = Date.now();
    const asked = new Map(answered.map((a) => [a.name, [] as string[]]));
    const last = new Map<string, string>();
    while (Date.now() - from < WATCH_MS) {
      const at = `${String(Date.now() - from)} ms`;
      await page.goto(`${base}/`);
      for (const { name } of answered) {
        const row = rowOf(name);
        if ((await row.count()) > 0)
          asked.get(name)?.push(`${at}: ${flat(await row.innerText())}`);
        const now = await agentsOf(name);
        if (now !== last.get(name)) console.log(`${at}, row: ${now}`);
        last.set(name, now);
      }
    }
    for (const [name, times] of asked)
      check(
        `${name.slice(TAG.length + 1)}: Home doesn't ask again`,
        times.length === 0,
        times,
      );
  };

  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${TAG}`;
  const agents: string[] = [];
  let computer: PlayedComputer | undefined;
  let made = false;
  try {
    step("makes a repository and a made-up computer");
    await must("PUT", "/notifications", {});
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    computer = await playComputer(w, me, `${TAG}-desk`, 12);
    const { team, start } = computer;
    const setOn = async (short: string, title: string): Promise<OnIssue> => {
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
      return { name, token: await start(name), issue };
    };
    /** Its pull request, that it's done with it, and a review asked for: what a real one leaves its person. */
    const offers = async (a: OnIssue, title: string): Promise<number> => {
      const branch = `work-${String(a.issue)}`;
      await tool(team, a.token, "commit_files", {
        repo,
        branch,
        from: "main",
        message: title,
        edits: [{ path: `${branch}.md`, base: null, content: `${title}.\n` }],
      });
      const pull = Number(
        (
          await tool(team, a.token, "open_pull_request", {
            repo,
            head: branch,
            base: "main",
            title,
            body: `Closes #${String(a.issue)}.`,
            reviewers: [me],
          })
        )["number"],
      );
      await tool(team, a.token, "goal_done", {
        evidence: [{ kind: "pull_request", ref: `${repo}#${String(pull)}` }],
      });
      await turn(team, a.token, a.name, "over");
      return pull;
    };
    const changes = (pull: number, body: string): Promise<unknown> =>
      must("POST", `/repos/${repo}/pulls/${String(pull)}/reviews`, {
        event: "REQUEST_CHANGES",
        body,
      });

    const calls = (
      a: OnIssue,
      verdict: "done" | "not_yet",
      reason: string,
    ): Promise<unknown> =>
      must("POST", `/users/${me}%2F${a.name}/goal/calls`, { verdict, reason });

    step("six agents wait, each for another kind of answer");
    const said = async (
      a: OnIssue,
      asks: () => Promise<unknown>,
    ): Promise<OnIssue> => {
      await asks();
      await turn(team, a.token, a.name, "over");
      return a;
    };
    const asksThere = (a: OnIssue, words: string): Promise<unknown> =>
      tool(team, a.token, "comment", {
        repo,
        number: a.issue,
        markdown: `@${me} ${words}`,
        asks: true,
      });
    const done = (a: OnIssue): Promise<unknown> =>
      tool(team, a.token, "goal_done", { evidence: [] });
    // One after another: pull requests opened at once would race for the branch they start from.
    const rates = await setOn("rates", "Put the boat rates on the page");
    const first = await offers(rates, "The boat rates are on the page");
    const menu = await setOn("menu", "Print the summer menu");
    const second = await offers(menu, "The summer menu is ready to print");
    const [notYet, isDone, asker, closed] = await Promise.all([
      setOn("sign", "Say when the harbor is shut").then((a) =>
        said(a, () => done(a)),
      ),
      setOn("bell", "Mend the fog bell").then((a) => said(a, () => done(a))),
      setOn("buoys", "Choose the color of the buoys").then((a) =>
        said(a, () => asksThere(a, "Should the buoys be red or yellow?")),
      ),
      setOn("flags", "Order the flags").then((a) =>
        said(a, () => asksThere(a, "Shall I order twelve flags?")),
      ),
    ]);
    await waits(rates.name);
    await waits(menu.name);
    await four("before");

    step("answers them all, and opens Home at once");
    await Promise.all([
      changes(first, "The rowing boat is 12 euros, not 10."),
      must("PUT", `/repos/${repo}/pulls/${String(second)}/merge`, {}),
      calls(notYet, "not_yet", "It has to say it in English too."),
      calls(isDone, "done", "That's it."),
      must("POST", `/repos/${repo}/issues/${String(asker.issue)}/comments`, {
        body: `@${me}/${asker.name} Yellow.`,
      }),
      must("PATCH", `/repos/${repo}/issues/${String(closed.issue)}`, {
        state: "closed",
      }),
    ]);
    await never([rates, menu, notYet, isDone, asker, closed]);
    await four("after");

    step("answers a message on the agent's page");
    const writer = await setOn("ferry", "Write to the ferry company");
    await said(writer, () =>
      tool(team, writer.token, "send", {
        to: me,
        text: "Do you want the early ferry or the late one?",
        asks: true,
      }),
    );
    await waits(writer.name);
    await rowOf(writer.name).locator("a.btn").first().click();
    await page.locator("#write-text").fill("The early one.");
    await page.getByRole("button", { name: "Send" }).first().click();
    await page.waitForLoadState();
    await never([writer]);

    step("one goes while Home is open");
    const top = await setOn("top", "Paint the boathouse");
    const pull = await offers(top, "The boathouse is painted");
    await waits(top.name);
    const below = await setOn("below", "Mend the jetty");
    await offers(below, "The jetty is mended");
    await waits(below.name);
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${base}/`);
      const button = rowOf(below.name).locator("a.btn").first();
      const was = await button.boundingBox();
      const lede = page.locator("h1").first();
      const tall = async (): Promise<string> =>
        `${String((await lede.boundingBox())?.height)} px: ${flat(await lede.innerText())}`;
      console.log(`before, the first line is ${await tall()}`);
      await changes(pull, `Blue, please, and not at ${String(width)}.`);
      const seen = new Set<number>();
      for (let i = 0; i < 16; i++) {
        seen.add(Math.round((await button.boundingBox())?.y ?? -1));
        await nap(500);
      }
      console.log(`after, it's ${await tall()}`);
      await shot(`open-${String(width)}`, true);
      check(
        `what's below stays where it is at ${String(width)}`,
        seen.size === 1 && seen.has(Math.round(was?.y ?? -2)),
        [...seen],
      );
      await tool(team, top.token, "goal_done", {
        evidence: [{ kind: "pull_request", ref: `${repo}#${String(pull)}` }],
      });
      await nap(1_000);
      await waits(top.name);
    }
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
