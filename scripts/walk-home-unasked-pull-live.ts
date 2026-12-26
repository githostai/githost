// Agents open pull requests and stop, and most ask nobody to look (githost#1113): what Home puts in front of their
// person, and what it leaves out: a draft, work still going on, and what a lead's own agent opened. The computer is made
// up and no model runs, so this shows the words and never what a real agent does next.
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-home-unasked-pull-live.ts
//
// Everything it makes is named walk-look-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 20;

const TAG = `walk-look-${Date.now().toString(36).slice(-5)}`;

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
const nap = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

interface Working {
  readonly name: string;
  readonly token: string;
  readonly issue: number;
}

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
  /** What waits for the reader of this agent's, on Home as it's open; "" for nothing. */
  const waiting = async (agent: string): Promise<string> => {
    const row = page.locator(".wt-row", {
      has: page.locator(`.wt-name[title$="/${agent}"]`),
    });
    return (await row.count()) === 0 ? "" : flat(await row.first().innerText());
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
    /** An agent at work on an issue of its own; `by` made it, or the reader did. */
    const works = async (
      short: string,
      title: string,
      by?: Working,
    ): Promise<Working> => {
      const name = `${TAG}-${short}`;
      const issue = Number(
        field(await must("POST", `/repos/${repo}/issues`, { title }), "number"),
      );
      const def = { name, repositories: [repo], role: "write" };
      if (by === undefined) await must("POST", "/user/agents", def);
      else {
        const r = await fetch(`${base}/api/v3/user/agents`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${by.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(def),
        });
        if (!r.ok) throw new Error(`${by.name} makes ${name}: ${r.status}`);
      }
      agents.push(name);
      await must("PUT", `/users/${me}/${name}/goal`, {
        sentence: `${repo}#${String(issue)}`,
      });
      return { name, token: await start(name), issue };
    };
    const opens = async (
      a: Working,
      title: string,
      more: { readonly reviewers?: string[]; readonly draft?: true } = {},
    ): Promise<number> => {
      const branch = `work-${String(a.issue)}`;
      await tool(team, a.token, "commit_files", {
        repo,
        branch,
        from: "main",
        message: title,
        edits: [{ path: `${branch}.md`, base: null, content: `${title}.\n` }],
      });
      return Number(
        (
          await tool(team, a.token, "open_pull_request", {
            repo,
            head: branch,
            base: "main",
            title,
            // As the real one did: a merge doesn't close the issue.
            body: `Refs #${String(a.issue)}.`,
            ...more,
          })
        )["number"],
      );
    };
    const over = (a: Working): Promise<unknown> =>
      turn(team, a.token, a.name, "over");

    step("each opens a pull request, and all but one stop");
    // What a real one did (githost#1094): it names nobody, watches its own pull request, and stops.
    const courses = await works("courses", "Put the fall courses on the page");
    const coursesPull = await opens(
      courses,
      "The fall courses are on the page",
    );
    await tool(team, courses.token, "comment", {
      repo,
      number: courses.issue,
      markdown: `The courses are ready in #${String(coursesPull)}.`,
    });
    await tool(team, courses.token, "watch", {
      repo,
      pull_request: coursesPull,
      id: "merged",
      why: "go on once it's merged",
    });
    await over(courses);
    const prices = await works("prices", "Say what a boat costs for a day");
    await opens(prices, "What a boat costs for a day is on the page");
    await over(prices);
    const asked = await works("asked", "Say when the harbor is open");
    const askedPull = await opens(asked, "The harbor's hours are on the page", {
      reviewers: [me],
    });
    await over(asked);
    const unsure = await works("unsure", "Add a map of the harbor");
    await opens(unsure, "A map of the harbor is on the page");
    await tool(team, unsure.token, "comment", {
      repo,
      number: unsure.issue,
      markdown: `@${me} Should the map show the parking lot?`,
      asks: true,
    });
    await over(unsure);
    const draft = await works("draft", "Rewrite the rules for guests");
    await opens(draft, "The rules for guests, half done", { draft: true });
    await over(draft);
    const lead = await works("lead", "Get the site ready for summer");
    const hand = await works("hand", "Shrink the photos", lead);
    await opens(hand, "The photos are half the size");
    await over(hand);
    await over(lead);
    const busy = await works("busy", "Check every link");
    await opens(busy, "Three links are mended");

    // A turn just over still reads as one for most of a minute.
    await nap(60_000);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/`);
    await nap(1_500);
    console.log(`Home: ${flat(await page.locator("main").innerText())}`);
    await four("home");
    for (const [a, title] of [
      [courses, "The fall courses are on the page"],
      [prices, "What a boat costs for a day is on the page"],
      [asked, "The harbor's hours are on the page"],
      [unsure, "A map of the harbor is on the page"],
    ] as const) {
      const row = await waiting(a.name);
      check(
        `${a.name}: its pull request waits for its person`,
        row.includes(title),
        row,
      );
    }
    for (const a of [draft, hand, lead, busy]) {
      const row = await waiting(a.name);
      check(`${a.name}: nothing waits`, row === "", row);
    }

    step("a site host's agent leaves its preview link on two of them");
    const host = await works("host", "Keep the previews");
    for (const n of [coursesPull, askedPull])
      await tool(team, host.token, "comment", {
        repo,
        number: n,
        markdown: "Preview: https://preview.example.com",
      });
    await nap(5_000);
    await page.goto(`${base}/`);
    for (const a of [courses, asked]) {
      const kept = await waiting(a.name);
      check(`${a.name}: a preview link takes nothing away`, kept !== "", kept);
    }

    step("its person answers the question, and that agent stops again");
    await must(
      "POST",
      `/repos/${repo}/issues/${String(unsure.issue)}/comments`,
      {
        body: `@${me}/${unsure.name} Yes, show it.`,
      },
    );
    await turn(team, unsure.token, unsure.name, "working");
    await nap(3_000);
    await page.goto(`${base}/`);
    const working = await waiting(unsure.name);
    check(`${unsure.name}: at work, nothing waits`, working === "", working);
    await over(unsure);
    await nap(60_000);
    await page.goto(`${base}/`);
    const left = await waiting(unsure.name);
    check(
      `${unsure.name}: answered, its pull request still waits`,
      left.includes("A map of the harbor is on the page") &&
        !left.includes("parking lot"),
      left,
    );
    await four("answered");

    step("its person merges one");
    await must("PUT", `/repos/${repo}/pulls/${String(coursesPull)}/merge`, {});
    await nap(5_000);
    await page.goto(`${base}/`);
    const row = await waiting(courses.name);
    check(`${courses.name}: merged, it waits no more`, row === "", row);
    await four("merged");
  } finally {
    step("takes away what was made");
    for (const name of agents.toReversed()) {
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
