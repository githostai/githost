// An agent puts its work straight on main, another closes its issue with neither, and one is merged: what Home says got
// done, and where it leads (githost#1114). A fourth has the shape a real agent's work had in a trial: a push that only
// refers to the issue, with a rule lost in it, then one seconds later that only empties a file, and the issue closed by
// hand. No model runs: the agents' own calls are made here.
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-home-pushed-live.ts
//
// Everything it makes is named walk-pushed-…, and goes at the end.
import { createHash } from "node:crypto";
import type { LiveWalk } from "./live.ts";
import { tool } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 15;

const TAG = `walk-pushed-${Date.now().toString(36).slice(-5)}`;

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

const LOST = "Children under 12 wear a life jacket and go with an adult.";
const RULES = [
  "A rowing boat is $18 an hour.",
  "A kayak is $14 an hour.",
  "Bring the boat back by six.",
  LOST,
  "Dogs are welcome.",
  "We keep a deposit of $50.",
];
const KEEP = "Every price and every rule has to stay exactly as it is.";
const pageOf = (rules: readonly string[], head = ""): string =>
  `<!doctype html>\n${head}<title>Boat hire</title>\n<h1>Boat hire</h1>\n<ul>\n${rules.map((r) => `  <li>${r}</li>\n`).join("")}</ul>\n`;
/** What git calls these words, which an edit straight to main has to name as what it read. */
const blobOf = (text: string): string =>
  createHash("sha1")
    .update(`blob ${String(Buffer.byteLength(text))}\0${text}`)
    .digest("hex");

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
  const agent = `${TAG}-tables`;
  let computer: PlayedComputer | undefined;
  let made = false;
  let agentMade = false;
  try {
    step("an agent finishes three jobs, each its own way");
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    computer = await playComputer(w, me, `${TAG}-desk`, 12);
    const { team, start } = computer;
    await must("POST", "/user/agents", {
      name: agent,
      repositories: [repo],
      role: "write",
    });
    agentMade = true;
    const issue = async (title: string, body = ""): Promise<number> =>
      Number(
        field(
          await must("POST", `/repos/${repo}/issues`, { title, body }),
          "number",
        ),
      );
    const put = (path: string, content: string): Promise<unknown> =>
      must("PUT", `/repos/${repo}/contents/${path}`, {
        message: `Add ${path}`,
        content: Buffer.from(content).toString("base64"),
      });
    await put("hire.html", pageOf(RULES));
    await put("notes.txt", "to do\n");
    const phone = await issue(
      "Make the boat hire page easy to read on a phone",
      `The text is tiny on my phone.\n\n- ${KEEP}`,
    );
    const pushed = await issue("Put the summer prices on the page");
    const merged = await issue("Say when the harbor is open");
    const looked = await issue("Find out which boat is rented most");
    await must("PUT", `/users/${me}/${agent}/goal`, {
      sentence: `${repo}#${String(pushed)}`,
    });
    const token = await start(agent);
    const commits = (branch: string, message: string): Promise<unknown> =>
      tool(team, token, "commit_files", {
        repo,
        branch,
        ...(branch === "main" ? {} : { from: "main" }),
        message,
        edits: [
          { path: `${branch}.md`, base: null, content: "Boats: 40 a day.\n" },
        ],
      });
    await commits("main", `Summer prices\n\nFixes #${String(pushed)}`);
    await commits("hours", "The harbor's hours");
    const pull = Number(
      (
        await tool(team, token, "open_pull_request", {
          repo,
          head: "hours",
          base: "main",
          title: "The harbor's hours are on the page",
          body: `Fixes #${String(merged)}`,
        })
      )["number"],
    );
    await must("PUT", `/repos/${repo}/pulls/${String(pull)}/merge`, {});
    await tool(team, token, "comment", {
      repo,
      number: looked,
      markdown: "The red one, by far.",
    });
    await tool(team, token, "update_issue", {
      repo,
      number: looked,
      state: "closed",
      state_reason: "completed",
    });
    const onMain = (
      message: string,
      path: string,
      was: string,
      content: string,
    ): Promise<unknown> =>
      tool(team, token, "commit_files", {
        repo,
        branch: "main",
        message,
        edits: [{ path, base: blobOf(was), content }],
      });
    await onMain(
      `Make the boat hire page readable on a phone\n\nRefs ${repo}#${String(phone)}`,
      "hire.html",
      pageOf(RULES),
      pageOf(
        RULES.filter((rule) => rule !== LOST),
        `<meta name="viewport" content="width=device-width">\n<style>li { font-size: 1.25rem; }</style>\n`,
      ),
    );
    await onMain("Remove the notes", "notes.txt", "to do\n", "\n");
    await tool(team, token, "comment", {
      repo,
      number: phone,
      markdown:
        "Done. You can now read the boat hire page on a phone without zooming. Every price and rule is still there.",
    });
    await tool(team, token, "update_issue", {
      repo,
      number: phone,
      state: "closed",
      state_reason: "completed",
    });
    await page.waitForTimeout(8_000);

    step("its person comes to Home");
    await page.goto(`${base}/`);
    const done = page.locator("section", { has: page.locator("#done-h") });
    const row = (title: string) =>
      done.locator("li", {
        has: page.locator("a.item-title", { hasText: title }),
      });
    for (const [title, to] of [
      ["Put the summer prices on the page", /\/commit\/[0-9a-f]{40}$/],
      ["Say when the harbor is open", /\/pull\/\d+$/],
    ] as const) {
      const link = row(title).getByRole("link", { name: "See what changed" });
      const href =
        (await link.count()) === 0 ? "" : await link.getAttribute("href");
      check(`"${title}" leads to what changed`, to.test(href ?? ""), href);
    }
    const alone = flat(await row("Find out which boat").innerText());
    check(
      "one with no change says no more than that it's done",
      alone !== "" && !alone.includes("See what changed"),
      alone,
    );
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`Home fits ${String(width)}`, over <= 0, over);
        await shot(`home-${String(width)}-${colorScheme}`, true);
      }
    await row("Put the summer prices")
      .getByRole("link", { name: "See what changed" })
      .click();
    await page.waitForURL(/\/commit\//);
    await shot("commit-390-dark", true);

    step("the one whose pushes only refer to it, a rule lost in the first");
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`${base}/`);
    const phoneRow = row("Make the boat hire page");
    console.log(`SAID row: ${flat(await phoneRow.innerText())}`);
    const phoneChange = phoneRow.getByRole("link", {
      name: "See what changed",
    });
    check(
      "it leads to what changed from Home too",
      (await phoneChange.count()) === 1,
    );
    await phoneRow.locator("a.item-title").click();
    await page.waitForURL(/\/issues\/\d+/);
    await shot("phone-issue", true);
    await page.goto(`${base}/`);
    await phoneChange.click();
    await page.waitForURL(/\/commit\//);
    const says = flat(await page.locator("main").innerText());
    console.log(`SAID commit: ${says.slice(0, 1_500)}`);
    check("its page has the rule that's gone", says.includes(LOST));
    check(
      "and says that nobody else reviewed it",
      says.includes("Nobody else reviewed it first."),
    );
    await shot("phone-commit", true);
    await page.getByRole("link", { name: /Is something wrong\?/ }).click();
    await page.waitForURL(/\/issues\/\d+/);
    await page.locator("#comment-body").waitFor();
    await page.locator(".composer").scrollIntoViewIfNeeded();
    await shot("phone-tell");
  } finally {
    step("takes away what was made");
    if (agentMade) await api("POST", `/users/${me}/${agent}/retire`);
    if (made)
      check(
        "the repository is deleted",
        (await api("DELETE", `/repos/${repo}`)).status < 300,
      );
    await computer?.remove();
  }
}
