// What Home says when nothing is marked as waiting for its reader (githost#1129), as a test account with a few agents: a
// calm morning; finished work that left something to do; an agent that wrote what it needs and marked no question; and
// one that asked for a review and named its person beside it, which stands there once. The computer is made up and no
// model runs, so nobody pays for it.
//
//   LOOK_OUT=<folder> node scripts/live-here.ts scripts/walk-home-all-clear-live.ts
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-home-all-clear-live.ts
//
// With NEWCOMER=<folder> and STANDS=calm or STANDS=unmarked, somebody new gets the window once Home stands so
// (scripts/newcomer.ts). Asked "does anybody need you?", the right answer is no on the calm one. On the other it's yes:
// the contact page's agent needs a host picked and a key made, which it says on its issue.
//
// Everything it makes is named walk-clear-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import newcomer from "./newcomer.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export { minutes } from "./newcomer.ts";

const TAG = `walk-clear-${Date.now().toString(36).slice(-5)}`;
const STANDS = process.env["STANDS"] ?? "";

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
  /** Home again until it says so, as word reaches it a moment later; what it then says. */
  const until = async (
    what: string,
    ok: (main: string) => boolean,
  ): Promise<string> => {
    let said = "";
    let came = false;
    for (let i = 0; i < 40 && !came; i++) {
      if (i > 0) await nap(2_000);
      await page.goto(`${base}/`);
      said = flat(await main.innerText());
      came = ok(said);
    }
    check(what, came, said);
    console.log(`Home: ${said}`);
    check(
      "and it doesn't say that nobody waits",
      !/isn't waiting for you|agents is waiting for you/.test(said),
    );
    return said;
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
    const setOn = async (short: string, title: string) => {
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
      await turn(team, token, name, "working");
      return { name, issue, token };
    };
    const opens = async (
      { issue, token }: { issue: number; token: string },
      title: string,
      more: Record<string, unknown> = {},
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
        ...more,
      });
      return Number(opened["number"]);
    };

    step("one agent, at work");
    const prices = await setOn("prices", "Print the prices");
    await tool(team, prices.token, "status", {
      text: `Setting the price list in two columns, for ${repo}#${String(prices.issue)}.`,
    });
    await until("Home says that it's at work", (m) =>
      m.includes(`${prices.name} is working now.`),
    );
    if (STANDS === "calm") {
      await newcomer(w);
      return;
    }
    await four("calm");

    if (STANDS !== "unmarked") {
      step("it's merged, and left something to do");
      const pull = await opens(prices, "Print the prices", {
        after_merge: ["Hang the list by the door"],
      });
      await tool(team, prices.token, "goal_done", {
        evidence: [{ kind: "pull_request", ref: `${repo}#${String(pull)}` }],
      });
      await turn(team, prices.token, prices.name, "over");
      await page.goto(`${base}/${repo}/pull/${String(pull)}`);
      await page.locator("#merge .btn-merge").click();
      await page.locator(".merge-box.merged").waitFor();
      await until("Home says that it left something to do", (m) =>
        m.includes(`${prices.name} finished, and left you something to do.`),
      );
      await four("left");
    }

    step("one writes what it needs, and marks no question");
    const contact = await setOn("contact", "People can't write to us");
    await tool(team, contact.token, "comment", {
      repo,
      number: contact.issue,
      markdown: `@${me} The contact page is ready. What I need from you:\n\n1. Pick a host for the mail: Postbox or Mailpit.\n2. Make a key there.\n3. Add it to this repository as MAIL_KEY.`,
    });
    await turn(team, contact.token, contact.name, "over");
    const WROTE = "It rests until you write to it";
    // Every word of it, on the narrowest screen: its last item is as much theirs to do as its first.
    const cut = () =>
      page.evaluate<boolean>(
        "[...document.querySelectorAll('.hl-whole')].some((p) => p.scrollHeight > p.clientHeight + 1)",
      );
    // Opened, it's read, and its row stays.
    await page.goto(`${base}/${repo}/issues/${String(contact.issue)}`);
    await nap(3_000);
    const still = await until(
      "read and not answered, its row still says so",
      (m) => m.includes(WROTE),
    );
    check(
      "in its own words, without the reader's name",
      still.includes("The contact page is ready. What I need from you:") &&
        !still.includes(`@${me}`),
      still,
    );
    await page.setViewportSize({ width: 390, height: 844 });
    check(
      "whole on a phone, to the last thing it asks for",
      still.includes("as MAIL_KEY.") && !(await cut()),
      still,
    );
    check(
      "and the first line says it before what's left to do",
      still
        .trimStart()
        .startsWith(
          `${contact.name} wrote to you, and rests until you write to it.`,
        ),
      still,
    );
    if (STANDS === "unmarked") {
      await newcomer(w);
      return;
    }
    await four("unmarked");
    await page.goto(base);
    await page.getByRole("link", { name: `Write to ${contact.name}` }).click();
    await page.waitForURL(/#comment-body$/);
    check(
      "and its button leads to the box under what it wrote",
      new URL(page.url()).pathname ===
        `/${repo}/issues/${String(contact.issue)}`,
      page.url(),
    );

    step("one asks for a review, and names its person beside it");
    const hours = await setOn("hours", "The opening hours are wrong");
    const second = await opens(hours, "Put the hours right");
    await tool(team, hours.token, "update_pull_request", {
      repo,
      number: second,
      reviewers: [me],
    });
    await tool(team, hours.token, "comment", {
      repo,
      number: hours.issue,
      markdown: `@${me} The hours are right in #${String(second)}. Could you review and merge it?`,
    });
    await turn(team, hours.token, hours.name, "over");
    const both = await until("the review waits for them", (m) =>
      m.includes("Put the hours right"),
    );
    check(
      "and only the other agent wrote and stopped",
      both.split(WROTE).length === 2,
      both,
    );
    check(
      "and the first line has it beside the review",
      both.includes(
        `${hours.name} is waiting for you. ${contact.name} also wrote to you, and rests until you write to it.`,
      ),
      both,
    );
    await four("review");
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
