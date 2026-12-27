// What Home says of a thing its reader has merged and can use (githost#1085), and of more finished than its list shows
// (githost#1086), as a test account. Its agent is played and no model runs, so nobody pays for it.
//
//   LOOK_OUT=<folder> node scripts/live-here.ts scripts/walk-home-ready-live.ts
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-home-ready-live.ts
//
// Everything it makes is named walk-ready-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { tool, type Team } from "./play-agent.ts";

export const minutes = 15;

const TAG = `walk-ready-${Date.now().toString(36).slice(-5)}`;
const AGENT = `${TAG}-shop`;
const OFFERED = "A page with the price list";
/** One more than the list shows, beside the one that's offered. */
const MORE = [
  "Show the phone number",
  "List the boats",
  "Say when the shop opens",
  "Add a map",
  "Spell the harbor's name right",
  "Show the price of a day",
];

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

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
      }
  };
  /** Home again until it has the words, as word reaches it a moment later. */
  const until = async (what: string, has: string): Promise<void> => {
    let said = "";
    for (let i = 0; i < 40 && !said.includes(has); i++) {
      if (i > 0) await page.waitForTimeout(2_000);
      await page.goto(`${base}/?since=today`);
      said = await words();
    }
    check(what, said.includes(has), said);
  };

  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${TAG}`;
  const playing: Team = { base, runner: "", sessions: {} };
  let made = false;
  let agent = false;
  try {
    step("makes a repository and an agent");
    // Making this account's token leaves it a notice.
    await must("PUT", "/notifications", {});
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    const token = String(
      field(
        await must("POST", "/user/agents", {
          name: AGENT,
          repositories: [repo],
          role: "write",
        }),
        "token",
      ),
    );
    agent = true;

    /** The agent does an issue of theirs, says `offer` on it, and they merge it on its page. */
    const merged = async (title: string, offer?: string): Promise<void> => {
      const issue = Number(
        field(await must("POST", `/repos/${repo}/issues`, { title }), "number"),
      );
      const file = `page-${String(issue)}`;
      await tool(playing, token, "commit_files", {
        repo,
        branch: file,
        from: "main",
        message: title,
        edits: [{ path: `${file}.md`, base: null, content: `${title}.\n` }],
      });
      const opened = await tool(playing, token, "open_pull_request", {
        repo,
        head: file,
        base: "main",
        title,
        body: `Closes #${String(issue)}.`,
      });
      if (offer !== undefined)
        await tool(playing, token, "comment", {
          repo,
          number: issue,
          markdown: offer,
        });
      await page.goto(`${base}/${repo}/pull/${String(opened["number"])}`);
      await page.locator("#merge .btn-merge").click();
      await page.locator(".merge-box.merged").waitFor();
    };

    step("merges a thing they can use");
    await merged(
      OFFERED,
      "You can now [read the price list](https://www.tides.example/prices) on one page.",
    );
    await until("it's on Home, to use", "You can now read the price list");
    const one = await words();
    console.log(`line, with what they merged: ${await line()}`);
    check(
      "it's called Ready to use, and nothing says to try it",
      one.includes("Ready to use") && !/ready to try/i.test(one),
      one,
    );
    check(
      "the first line doesn't tell them of what they merged",
      !(await line()).includes("ready to use"),
      await line(),
    );
    check(
      "it's there once, and not under Done too",
      !one.includes("Done today"),
      one,
    );
    await four("one");

    step("merges more than the list shows");
    const finished = [OFFERED];
    for (const title of MORE) {
      await merged(title);
      finished.push(title);
      await until(`${title} is on Home`, title);
      const said = await words();
      const list = said.split("Done today")[1] ?? "";
      const listed = finished.filter((t) => list.includes(t)).length;
      const n = finished.length;
      const others = n - 1;
      check(
        `it counts ${String(n)}, and lists ${others > 5 ? "five beside the one to use, and says how many are left" : "as many beside the one to use"}`,
        said.includes(`${String(n)} issues were finished`) &&
          !list.includes(OFFERED) &&
          listed === Math.min(others, 5) &&
          list.includes(`And ${String(others - 5)} more: all closed in`) ===
            others > 5,
        said,
      );
    }
    await four("seven");
    check(
      "a pull request by its issue's title says it once",
      /Closed issue #\d+/.test(await words()) &&
        !(await words()).includes(`Closed ${String(MORE.at(-1))}`),
      await words(),
    );

    step("closes one with no pull request");
    const found = "The price list has last year's prices";
    const closed = Number(
      field(
        await must("POST", `/repos/${repo}/issues`, { title: found }),
        "number",
      ),
    );
    await tool(playing, token, "comment", {
      repo,
      number: closed,
      markdown:
        "These are this year's: I checked each against the shop's list.",
    });
    await tool(playing, token, "update_issue", {
      repo,
      number: closed,
      state: "closed",
    });
    await until(
      "it's on Home, as an issue that's closed",
      `Finished: ${found}`,
    );
    await four("closed");
    await page.goto(`${base}/`);
    console.log(`Latest: ${await words()}`);
  } finally {
    step("takes away what it made");
    if (agent) {
      const gone = await api("POST", `/users/${me}/${AGENT}/retire`);
      check("its agent is retired", gone.status < 300, gone.status);
    }
    if (made) {
      const gone = await api("DELETE", `/repos/${repo}`);
      check("the repository is gone", gone.status < 300, gone.status);
    }
  }
}
