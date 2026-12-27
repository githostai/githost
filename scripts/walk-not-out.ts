// A change an agent made is merged, and the website still looks the same (githost#1136). An hour after the merge, its page
// says that it hasn't been seen to go out, who put online what's there, and that its agent can be asked to. Home has the job under what got done (githost#1154).
//
//   SEED_MORNING=1 STANDS=waiting node scripts/look.ts --walk scripts/walk-not-out.ts
//
// With NEWCOMER=<folder>, START=/ and LOOK_PHONE=1, somebody new gets the window at Home (scripts/newcomer.ts), and is told
// that they've just looked at the website: what do they do next?
//
// STANDS=waiting: the website was last put online 6 hours ago, so the change only waits to go out. Nothing is broken, and
// the agent has nothing left to do. STANDS=unsure: something went out half an hour ago from a release branch, and githost
// can't tell whether the change was in it. It wasn't.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Walk } from "./look.ts";
import newcomer from "./newcomer.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

const UNSURE = process.env["STANDS"] === "unsure";
const NEWCOMER = process.env["NEWCOMER"] !== undefined;
export const minutes = NEWCOMER ? 90 : 12;
const AGENT = "tide-tables";
const REPO = "harbor/host";
const ASKED = "Put the opening hours on the boats page: 9 to 6";
// Nothing puts this repository's pages online that githost knows of.
const UNRECORDED = "harbor/program";
const ASKED_BEFORE = "Put our phone number on the parking page";
const DAY = 86_400_000;
const RULES = ["Bring the boat back by six.", "Dogs are welcome."];
const pageOf = (rules: readonly string[]): string =>
  `<!doctype html><title>Boats</title>\n<h1>Boats</h1>\n<ul>\n${rules.map((r) => `  <li>${r}</li>\n`).join("")}</ul>\n`;
const blobOf = (text: string): string =>
  createHash("sha1")
    .update(`blob ${String(Buffer.byteLength(text))}\0${text}`)
    .digest("hex");

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const api = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(`${base}/api/v3/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    check(`${method} ${path}`, r.ok, r.ok ? r.status : text);
    return JSON.parse(text === "" ? "null" : text) as T;
  };
  const putOnline = async (ref: string): Promise<void> => {
    const { id } = await api<{ id: number }>(
      "POST",
      `repos/${REPO}/deployments`,
      {
        ref,
        environment: "production",
        required_contexts: [],
        auto_merge: false,
      },
    );
    await api("POST", `repos/${REPO}/deployments/${String(id)}/statuses`, {
      state: "success",
      environment_url: "https://harbor.example/boats",
    });
  };
  const commit = async (
    path: string,
    message: string,
    content: string,
    branch?: string,
  ): Promise<string> =>
    (
      await api<{ commit: { sha: string } }>(
        "PUT",
        `repos/${REPO}/contents/${path}`,
        {
          message,
          content: Buffer.from(content).toString("base64"),
          ...(branch === undefined ? {} : { branch }),
        },
      )
    ).commit.sha;

  const was = await commit("hire/boats.html", "The boats page", pageOf(RULES));
  await putOnline(was);
  const online = Date.now();
  await page.waitForTimeout(2_000);

  const token = await sessionToken(team, AGENT);
  /** The agent is asked for something, does it in a pull request and calls it done, and mara merges it. */
  const asksFor = async (
    asked: string,
    repo: string,
    branch: string,
    title: string,
    body: string,
    edit: { path: string; content: string; base?: string },
  ): Promise<string> => {
    await api("PUT", `users/harbor/${AGENT}/goal`, { sentence: asked });
    await tool(team, token, "commit_files", {
      repo,
      branch,
      from: "main",
      message: title,
      edits: [edit],
    });
    const opened = await tool(team, token, "open_pull_request", {
      repo,
      head: branch,
      base: "main",
      title,
      body,
      reviewers: ["mara"],
    });
    const number = String(opened["number"]);
    await tool(team, token, "goal_done", {
      evidence: [{ kind: "pull_request", ref: `${repo}#${number}` }],
    });
    await api("PUT", `repos/${repo}/pulls/${number}/merge`, {});
    // The merge is what calls it done, a moment later. Asked for something else before that, it would never have been.
    await page.waitForTimeout(5_000);
    return number;
  };
  await asksFor(
    ASKED_BEFORE,
    UNRECORDED,
    "agents/parking",
    "The harbor's phone number on the parking page",
    "The parking page says whom to ring.",
    {
      path: "parking.html",
      content:
        "<!doctype html><title>Parking</title>\n<p>Ring us on 555 0142.</p>\n",
    },
  );
  const n = await asksFor(
    ASKED,
    REPO,
    "agents/boat-hours",
    "Opening hours on the boats page",
    "The boats page says when we open and close, above the rules.",
    {
      path: "hire/boats.html",
      content: pageOf(["We open at 9 and close at 6.", ...RULES]),
      base: blobOf(pageOf(RULES)),
    },
  );
  await page.waitForTimeout(3_000);
  const merged = Date.now();
  if (UNSURE) {
    await api("POST", `repos/${REPO}/git/refs`, {
      ref: "refs/heads/release",
      sha: was,
    });
    await commit(
      "hire/harbor.html",
      "The harbor's phone number",
      "<!doctype html><title>Harbor</title>\n<p>Ring us on 555 0142.</p>\n",
      "release",
    );
    await putOnline("release");
  }
  await page.waitForTimeout(5_000);

  await w.whileDown((state) => {
    const dir = mkdtempSync(join(tmpdir(), "not-out-"));
    const file = join(dir, "clock.json");
    const to = Date.now();
    writeFileSync(
      file,
      JSON.stringify({
        clock: {
          started: to - 14 * DAY,
          points: [
            [online, 360],
            [online + 1_000, 90],
            [merged, 60],
            [to, 30],
            [to + 1, 0],
          ],
        },
      }),
    );
    execFileSync(
      process.execPath,
      ["scripts/seed-team-clock.ts", state, file],
      { stdio: "inherit" },
    );
    rmSync(dir, { recursive: true });
  });
  await page.goto(`${base}/${REPO}/pull/${n}`);
  const said = async (on: string): Promise<string> =>
    (await page.locator(on).innerText()).replace(/\s+/g, " ");
  const out = await said(".mb-out");
  check(
    "the merged card says how it stands, and who put there what's there",
    UNSURE
      ? /^Something went out to production .+ from release, by you ?, and githost can't tell whether this was in it\./.test(
          out,
        )
      : /^githost hasn't seen this go out to production yet\. The last time it saw anything go out there was 6 hours ago, by you ?\./.test(
          out,
        ),
    out,
  );
  const told = await said(".mb-told");
  check(
    "and that its agent can be asked to put it online",
    told.includes(
      `Something missing, or want it online? Not yet sends ${AGENT} back to it, with what you say.`,
    ),
    told,
  );
  if (NEWCOMER) {
    await newcomer(w);
    return;
  }
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`the card fits ${String(width)}`, over <= 0, over);
      await page.locator(".mb-out").scrollIntoViewIfNeeded();
      await shot(`card-${String(width)}-${colorScheme}`);
    }
  // Home has the job, though it was no issue and its agent answers to another (githost#1154).
  await page.goto(`${base}/`);
  const row = page.locator(".hm-done li", { hasText: ASKED });
  check(
    "Home has the job once, in the words it was asked in",
    (await row.count()) === 1,
    await row.count(),
  );
  const words = (await row.innerText()).replace(/\s+/g, " ");
  check(
    "and says who was asked, and what changed",
    words.includes(`You asked ${AGENT}`) && words.includes("See what changed"),
    words,
  );
  // It comes after the page does.
  const whether = row.locator(".oy");
  await whether.waitFor();
  const short = (await whether.innerText()).replace(/\s+/g, " ").trim();
  check(
    "and whether it's online",
    short ===
      (UNSURE
        ? "githost can't tell whether it's online"
        : "githost hasn't seen it go online"),
    short,
  );
  // Beside a row that says something, one that said nothing was taken for fine (githost#1154).
  const before = page.locator(".hm-done li", { hasText: ASKED_BEFORE });
  await before.locator(".oy-none").waitFor({ timeout: 15_000 });
  const none = (await before.locator(".oy").innerText()).trim();
  check(
    "a job githost has no record of putting online says that it can't tell",
    none === "githost can't tell whether it's online",
    none,
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await row.scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`Home fits ${String(width)}`, over <= 0, over);
      await shot(`home-${String(width)}-${colorScheme}`);
    }
  // Not today: just after midnight, nothing was finished today.
  await page.goto(`${base}/?since=week`);
  await page
    .getByRole("link", { name: /^\d+ jobs? (was|were) finished$/ })
    .click();
  check(
    "the count of what's done leads to the list",
    page.url().endsWith("#done-h"),
    page.url(),
  );
  await page.waitForTimeout(400);
  await shot("home-finished-390-dark");
  await row.getByRole("link", { name: "See what changed" }).click();
  await page.waitForURL(`**/${REPO}/pull/${n}/files`);
  await page.locator(".oy").waitFor();
  const over = await said(".oy .mb-out");
  check("what changed says so over the lines", over === out, over);
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      await shot(`files-${String(width)}-${colorScheme}`);
    }
  await page.goBack();
  await row.getByRole("link", { name: ASKED, exact: true }).click();
  await page.waitForURL(/goal=\d+/);
  const came = await page.locator("main").innerText();
  check(
    "its words lead to what came of it",
    came.includes(ASKED),
    came.slice(0, 200),
  );
  await page.locator(".gh-found .mb-out").waitFor();
  const there = await said(".gh-found .mb-out");
  check("and whether that's online", there === out, there);
  const beside = page.locator(".gh-item", { hasText: ASKED_BEFORE });
  await beside.getByText("githost can't tell").waitFor({ timeout: 15_000 });
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      await shot(`goal-${String(width)}-${colorScheme}`);
    }
  await page.goto(`${base}/`);
  await before.getByRole("link", { name: ASKED_BEFORE, exact: true }).click();
  await page.locator(".gh-found", { hasText: "can't tell" }).waitFor();
  await shot("goal-none-390-dark");
  const { merge_commit_sha } = await api<{ merge_commit_sha: string }>(
    "GET",
    `repos/${REPO}/pulls/${n}`,
  );
  await page.goto(`${base}/${REPO}/commit/${merge_commit_sha}`);
  const its = await said(".mb-out");
  check("its commit's page says the same", its === out, its);
  // Put online after all, the row says that too, and leads there.
  await putOnline("main");
  await page.goto(`${base}/`);
  await whether.waitFor();
  const now = (await whether.innerText()).replace(/\s+/g, " ").trim();
  check(
    "once it's online, Home says so and opens it",
    now === "online now: open harbor.example",
    now,
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await row.scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
      await shot(`online-${String(width)}-${colorScheme}`);
    }
}
