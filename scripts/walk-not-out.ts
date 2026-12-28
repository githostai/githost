// A change an agent made is merged, and the website still looks the same (githost#1136). An hour after the merge, its page
// says that it hasn't been seen to go out, who put online what's there, and that its agent can be asked to. Home has the job under what got done (githost#1154).
//
//   SEED_MORNING=1 STANDS=waiting node scripts/look.ts --walk scripts/walk-not-out.ts
//
// With NEWCOMER=<folder>, START=/ and LOOK_PHONE=1, somebody new gets the window at Home (scripts/newcomer.ts), and is told
// that they've just looked at the website: what do they do next?
//
// STANDS=waiting: the website was last put online 6 hours ago, by a workflow somebody starts, so the change only waits to
// go out, with two others. Nothing is broken, and the agent has nothing left to do: a button asks it to put it online. The
// workflow runs here, so in another sandbox, as an agent's session is, add GITHOST_RUNNER_ALLOW_UNISOLATED=1. STANDS=unsure: something went out half an hour ago from a release branch, and githost
// can't tell whether the change was in it. It wasn't.
//
// With STANDS=waiting, SHOWS=comment: its agent gave its comment on the pull request too as showing that it's done, as four
// of nine real ones did, so the merge doesn't answer it. SHOWS=nothing: it gave nothing, and she presses Done on its page.
// Either way the button is there: it was for two of the nine (githost#1136).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Walk } from "./look.ts";
import newcomer from "./newcomer.ts";
import { sessionToken, tool, turn, type Team } from "./play-agent.ts";

const UNSURE = process.env["STANDS"] === "unsure";
const NEWCOMER = process.env["NEWCOMER"] !== undefined;
const SHOWS = process.env["SHOWS"] ?? "pull";
export const minutes = NEWCOMER ? 90 : 12;
const AGENT = "tide-tables";
const REPO = "harbor/host";
const ASKED = "Put the opening hours on the boats page: 9 to 6";
// Nothing puts this repository's pages online that githost knows of.
const UNRECORDED = "harbor/program";
const ASKED_BEFORE = "Put our phone number on the parking page";
const DAY = 86_400_000;
const TITLE = "Opening hours on the boats page";
const DEPLOY = `name: Put the site online
on: workflow_dispatch
jobs:
  site:
    runs-on: ubuntu-latest
    environment:
      name: production
      url: https://harbor.example/boats
    steps:
      - run: echo online
`;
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
  /** Its workflow, started by hand, as somebody does here each time. */
  const putOnlineByHand = async (): Promise<void> => {
    const started = await fetch(
      `${base}/api/v3/repos/${REPO}/actions/workflows/deploy.yml/dispatches`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${seed.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ref: "main" }),
      },
    );
    check("the workflow starts", started.ok, started.status);
    for (let i = 0; i < 60; i++) {
      await page.waitForTimeout(2_000);
      const [newest] = await api<{ id: number }[]>(
        "GET",
        `repos/${REPO}/deployments?environment=production`,
      );
      if (newest === undefined) continue;
      const [last] = await api<{ state: string }[]>(
        "GET",
        `repos/${REPO}/deployments/${String(newest.id)}/statuses`,
      );
      if (last?.state === "success") return;
    }
    throw new Error("the workflow didn't put the site online");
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

  if (!UNSURE)
    await commit(
      ".github/workflows/deploy.yml",
      "Put the site online by hand",
      DEPLOY,
    );
  const was = await commit("hire/boats.html", "The boats page", pageOf(RULES));
  if (UNSURE) await putOnline(was);
  else await putOnlineByHand();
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
    const shown = [{ kind: "pull_request", ref: `${repo}#${number}` }];
    if (SHOWS === "comment" && asked === ASKED) {
      const { url } = await tool(team, token, "comment", {
        repo,
        number: Number(number),
        markdown: "The boats page says when we open and close.",
      });
      shown.push({ kind: "comment", ref: String(url) });
    }
    await tool(team, token, "goal_done", {
      evidence: SHOWS === "nothing" && asked === ASKED ? [] : shown,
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
    TITLE,
    "The boats page says when we open and close, above the rules.",
    {
      path: "hire/boats.html",
      content: pageOf(["We open at 9 and close at 6.", ...RULES]),
      base: blobOf(pageOf(RULES)),
    },
  );
  if (!UNSURE) {
    await commit("hire/map.html", "The map shows the north gate", "<p>Map</p>");
    await api("POST", `repos/${REPO}/git/refs`, {
      ref: "refs/heads/lamps",
      sha: was,
    });
    await commit("hire/lamps.html", "wip", "<p>Lamps</p>", "lamps");
    const { number } = await api<{ number: number }>(
      "POST",
      `repos/${REPO}/pulls`,
      { title: "Lamps are lent for free", head: "lamps", base: "main" },
    );
    await api("PUT", `repos/${REPO}/pulls/${String(number)}/merge`, {});
  }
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
      : /^githost hasn't seen this go out to production yet\. The last time it saw anything go out there was 6 hours ago, by a workflow, and this wasn't in it\./.test(
          out,
        ),
    out,
  );
  const asking = page.locator(".ao");
  /** Asked from the card, its agent is back at the job, with the words it was sent. */
  const fromTheCard = async (): Promise<void> => {
    await asking.locator("summary").first().click();
    await asking.locator("textarea").fill("Please put the hours online today.");
    await page
      .getByRole("button", { name: `Ask ${AGENT}`, exact: true })
      .click();
    await page.waitForURL(/\/agents\/harbor\/tide-tables/);
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        await shot(`asked-${String(width)}-${colorScheme}`);
      }
    const { goal, last_call: call } = await api<{
      goal: { state: string } | null;
      last_call: { reason: string } | null;
    }>("GET", `users/harbor%2F${AGENT}/goal`);
    const sent = call?.reason ?? "";
    check(
      "its agent is back at it, with the reader's words and githost's",
      goal?.state === "working" &&
        sent.includes("Please put the hours online today.") &&
        sent.includes("gh workflow run deploy.yml"),
      { state: goal?.state, sent },
    );
    await page.goto(`${base}/${REPO}/pull/${n}`);
    check(
      "and the card doesn't offer to ask again",
      (await asking.count()) === 0,
      await said("#merge"),
    );
    const since = await said("#merge");
    check(
      "it says that she asked, and when",
      since.includes(`You asked ${AGENT} to put it online`),
      since,
    );
    await page.locator("#merge").scrollIntoViewIfNeeded();
    await shot("asked-card-390-dark");
    // A real agent asked something back within seconds, and the card left its person waiting for it. It stays open here.
    const waits = page.locator(".mb-told strong");
    const becomes = async (name: string, words: string): Promise<void> => {
      await waits.getByText(words, { exact: true }).waitFor();
      const line = await said(".mb-told");
      check(
        `the open card says it by itself: ${words}`,
        line.startsWith(`You asked ${AGENT} to put it online`) &&
          line.endsWith(`, and ${words}. Answer it`),
        line,
      );
      for (const width of [1440, 390])
        for (const colorScheme of ["light", "dark"] as const) {
          await page.setViewportSize({ width, height: 844 });
          await page.emulateMedia({ colorScheme });
          await page.waitForTimeout(400);
          await page.locator("#merge").scrollIntoViewIfNeeded();
          await shot(`${name}-${String(width)}-${colorScheme}`);
        }
    };
    await turn(team, token, AGENT, "working");
    await tool(team, token, "comment", {
      repo: REPO,
      number: Number(n),
      asks: true,
      markdown:
        "@mara “Lamps are lent for free” goes online with the hours. Shall I put both online?",
    });
    await turn(team, token, AGENT, "over");
    await becomes("question", `${AGENT} has a question for you`);
    await api("POST", `repos/${REPO}/issues/${n}/comments`, {
      body: "Yes, both.",
    });
    await waits.waitFor({ state: "detached" });
    check("and once she has answered, no more", true, await said(".mb-told"));
    const reported = await fetch(`${base}/api/runner/report`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${team.runner}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessions: [
          {
            session: team.sessions[AGENT],
            agent: `harbor/${AGENT}`,
            state: "running",
            asking: { for: "permission prompt", since: Date.now() },
          },
        ],
        folders: [],
      }),
    });
    check("its computer says what it asks", reported.ok, reported.status);
    await becomes("permission", `${AGENT} asks for your permission`);
    await page.locator(".mb-told").getByText("Answer it").click();
    await page.waitForURL(/\/agents\/harbor\/tide-tables/);
    await page.waitForTimeout(400);
    await shot("permission-there-390-dark");
  };
  if (UNSURE) await page.locator(".ao-not").waitFor();
  else await asking.waitFor();
  const told = await said(".mb-told");
  if (SHOWS !== "pull") {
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
          await page.locator("#merge").scrollIntoViewIfNeeded();
          await shot(`${SHOWS}-${name}-${String(width)}-${colorScheme}`);
        }
    };
    const offers = `Ask ${AGENT} to put it online…`;
    const asks = `${AGENT} says its goal is done, and asks you whether it is. Answer it`;
    check(
      "still asking, or with nothing to show, it can be asked to put it online",
      told.startsWith(asks) && told.includes(offers),
      told,
    );
    await four("card");
    if (SHOWS === "nothing") {
      await page.locator(".mb-told").getByText("Answer it").click();
      await page.locator("#goal summary", { hasText: /^Done…/ }).click();
      await page
        .locator("#goal")
        .getByRole("button", { name: "Done", exact: true })
        .click();
      await page.waitForTimeout(3_000);
      await page.goto(`${base}/${REPO}/pull/${n}`);
      await asking.waitFor();
      const after = await said(".mb-told");
      check(
        "after Done on its page, that stays",
        after.startsWith(`You called ${AGENT}'s goal done: “${ASKED}”`) &&
          after.includes(offers),
        after,
      );
      await four("done");
    }
    await fromTheCard();
    return;
  }
  check(
    "and that its agent can be asked to put it online",
    told.includes(
      UNSURE
        ? "Need it online? Press Not yet and say so."
        : `Ask ${AGENT} to put it online…`,
    ) &&
      told.includes(
        `Something still missing? Not yet sends ${AGENT} back to it, with what you say.`,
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
      await page.locator(".mb-told").scrollIntoViewIfNeeded();
      await shot(`card-${String(width)}-${colorScheme}`);
    }
  if (!UNSURE) {
    await asking.locator("summary").first().click();
    const opened = await said(".ao");
    check(
      "it says what else goes online with it, one line for each change",
      opened.includes(
        "2 other changes go online with it: Lamps are lent for free The map shows the north gate",
      ),
      opened,
    );
    const along: string[] = [];
    for (const link of await asking.locator("ul a").all())
      along.push((await link.getAttribute("href")) ?? "");
    check(
      "each leads to what it changed: a pull request, or a commit",
      /\/pull\/\d+$/.test(along[0] ?? "") &&
        /\/commit\/[0-9a-f]{40}$/.test(along[1] ?? ""),
      along,
    );
    const words = await asking.locator("textarea").inputValue();
    check(
      "and asks in words the reader can change",
      words ===
        `“${TITLE}” (#${n}) is merged. Please put it online, with “Lamps are lent for free” and “The map shows the north gate”.`,
      words,
    );
    // Somebody else writes there meanwhile: the open page takes that in, and leaves alone what's being written.
    await asking.locator("textarea").fill(`${words} Today, please.`);
    await tool(team, token, "comment", {
      repo: REPO,
      number: Number(n),
      markdown: "The hours are on the boats page too.",
    });
    await page.getByText("The hours are on the boats page too.").waitFor();
    check(
      "the open page takes in a comment, and keeps what's being written",
      (await asking.locator("textarea").inputValue()) ===
        `${words} Today, please.`,
      await said(".mb-told"),
    );
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`what it's asked fits ${String(width)}`, over <= 0, over);
        await asking.scrollIntoViewIfNeeded();
        await shot(`asks-${String(width)}-${colorScheme}`);
      }
    await asking.locator(".ao-besides summary").click();
    const besides = await said(".ao-text");
    check(
      "what githost adds is there to read, with the workflow and the address",
      besides.includes("gh workflow run deploy.yml --ref main") &&
        besides.includes("The site is https://harbor.example/boats."),
      besides,
    );
    await asking.locator(".ao-besides").scrollIntoViewIfNeeded();
    await shot("asks-besides-390-dark");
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
        : "githost hasn't seen it go online: see its pull request"),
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
  // Asked from the card, its agent is back at the job, with the words it was sent.
  if (!UNSURE) {
    const came = page.waitForResponse((r) =>
      r.url().includes("/_server-islands/AskOnline"),
    );
    await page.goto(`${base}/${REPO}/pull/${n}`);
    const spent = Number(
      (await (await came).allHeaders())["x-githost-web-subrequests"],
    );
    check("reading what to ask costs what it declares", spent <= 8, spent);
    await fromTheCard();
    return;
  }
  // Put online after all, the row says that too, and leads there.
  await putOnline("main");
  await page.goto(`${base}/`);
  await whether.waitFor();
  const now = (await whether.innerText()).replace(/\s+/g, " ").trim();
  check(
    "once it's online, Home says so and opens it",
    now === "it went online: open harbor.example",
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
