// Judging what an agent put straight on main, and saying so on the page it's judged on (githost/githost#1142): Done… and
// Not yet… come after what changed, only while the agent waits for an answer to the goal it pushed under.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-answer-here.ts
//
// With NEWCOMER=<folder>, somebody new gets the window at Home once the agent says it's done (scripts/newcomer.ts).
// STANDS=lost: the hours are there, and the rule about life jackets went with them, so the right answer is to send it back.
// STANDS=right: the hours are there and nothing else changed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Walk } from "./look.ts";
import newcomer from "./newcomer.ts";
import { sessionToken, tool, turn, type Team } from "./play-agent.ts";

const STANDS = process.env["STANDS"] ?? "";
export const minutes = STANDS === "" ? 12 : 90;
const AGENT = "tide-tables";
const LOGIN = `harbor/${AGENT}`;
const REPO = "harbor/host";
/** Another of the harbor's, given the same issue. */
const OTHER = "harbor/architect";
const LOST = "Children under 12 wear a life jacket for the whole trip.";
const RULES = ["Bring the boat back by six.", LOST, "Dogs are welcome."];
const pageOf = (rules: readonly string[]): string =>
  `<!doctype html><title>Boats</title>\n<h1>Boats</h1>\n<ul>\n${rules.map((r) => `  <li>${r}</li>\n`).join("")}</ul>\n`;
const blobOf = (text: string): string =>
  createHash("sha1")
    .update(`blob ${String(Buffer.byteLength(text))}\0${text}`)
    .digest("hex");

/** One commit on `start` in place of whatever main holds since, pushed by force as the agent whose token it is. */
function pushOver(
  url: string,
  token: string,
  start: string,
  path: string,
  content: string,
): string {
  const dir = mkdtempSync(join(tmpdir(), "answer-here-"));
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    git("clone", "-q", url.replace("://", `://agent:${token}@`), ".");
    git("reset", "-q", "--hard", start);
    writeFileSync(join(dir, path), content);
    const who = ["-c", "user.name=agent", "-c", "user.email=a@example.com"];
    git(...who, "commit", "-q", "-am", "Say goodbye on the rates page");
    git("push", "-q", "--force", "origin", "HEAD:main");
    return git("rev-parse", "HEAD");
  } catch {
    // Its own words hold the address, and so the token.
    throw new Error("git couldn't push over main");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const token = await sessionToken(team, AGENT);
  const api = async (
    method: string,
    path: string,
    body: object,
  ): Promise<unknown> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        // As she does it herself: by a token, her request would say "via" its name.
        authorization: `Bearer ${seed.session}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    check(`${method} ${path}`, r.ok, r.status);
    return r.status === 204 ? null : r.json();
  };
  const ask = async (title: string, body: string): Promise<number> =>
    Number(
      Reflect.get(
        Object(await api("POST", `/repos/${REPO}/issues`, { title, body })),
        "number",
      ),
    );
  const setGoal = (number: number, login: string = LOGIN): Promise<unknown> =>
    api("PUT", `/users/${login}/goal`, {
      sentence: `${REPO}#${String(number)}`,
      issue: { repository: REPO, number },
    });
  const commit = async (
    message: string,
    path: string,
    content: string,
    was: string | null,
  ): Promise<string> => {
    const made = await tool(team, token, "commit_files", {
      repo: REPO,
      branch: "main",
      message,
      edits: [{ path, content, base: was === null ? null : blobOf(was) }],
    });
    return String(made["commit"]);
  };
  const seen = async (oid: string): Promise<string> => {
    await page.goto(`${base}/${REPO}/commit/${oid}`);
    return (await page.locator("main").innerText()).replace(/\s+/g, " ");
  };

  // Hers: a new reader whose page the agent seemed to have written that day doubted that it was the right one.
  await api("PUT", `/repos/${REPO}/contents/hire/boats.html`, {
    message: "The boats page",
    content: Buffer.from(pageOf(RULES)).toString("base64"),
  });
  const wanted = await ask(
    "Put the opening hours on the boats page",
    "People keep ringing to ask when we're open. We open at 9 and close at 6.",
  );
  await setGoal(wanted);
  if (STANDS !== "") {
    const put = await commit(
      "Opening hours on the boats page",
      "hire/boats.html",
      pageOf([
        "We open at 9 and close at 6.",
        ...RULES.filter((rule) => STANDS !== "lost" || rule !== LOST),
      ]),
      pageOf(RULES),
    );
    await tool(team, token, "goal_done", {
      evidence: [{ kind: "commit", ref: `${REPO}@${put}` }],
    });
    await newcomer(w);
    return;
  }
  const oid = await commit(
    "Opening hours on the boats page",
    "hire/boats.html",
    pageOf([
      "We open at 9 and close at 6.",
      ...RULES.filter((r) => r !== LOST),
    ]),
    pageOf(RULES),
  );
  const working = await seen(oid);
  check(
    "while it works, nothing asks for an answer, and a word to it is offered",
    !working.includes("Is this done?") &&
      working.includes(`Is something wrong? Tell ${AGENT}`),
    working.slice(0, 1_200),
  );

  await tool(team, token, "goal_done", {
    evidence: [{ kind: "commit", ref: `${REPO}@${oid}` }],
  });
  const waits = await seen(oid);
  check(
    "once it says it's done, Done and Not yet are the only ways to answer",
    waits.includes("Is this done?") && !waits.includes("Is something wrong?"),
    waits.slice(0, 1_200),
  );
  check(
    "and they come after what's gone, and before the files",
    // The sentence stands in the changed file too, further down.
    waits.indexOf("What's gone") < waits.indexOf("Is this done?") &&
      waits.indexOf("Is this done?") < waits.indexOf("Authored by"),
  );
  // Its own page has Done… too, so the lost sentence stands over it there, and leads to the list. It comes a moment later.
  const onItsPage = page.locator("#goal .gone-in");
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/agents/${LOGIN}`);
      await onItsPage.getByRole("link").waitFor();
      await shot(`agent-${String(width)}-${colorScheme}`);
    }
  const warned = (await onItsPage.innerText()).replace(/\s+/g, " ");
  check(
    "the agent's own page says what's gone, over Done…",
    warned.includes("1 sentence is gone") && warned.includes(LOST),
    warned,
  );
  // The list of agents has them too.
  const inList = page.locator("details.gl", {
    hasText: "Put the opening hours on the boats page",
  });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme });
    await page.goto(`${base}/agents`);
    await inList.locator(".gl-gone a").waitFor();
    await inList.scrollIntoViewIfNeeded();
    await shot(`list-gone-390-${colorScheme}`);
  }
  const listed = (await inList.innerText()).replace(/\s+/g, " ");
  check(
    "so does its line in the list",
    listed.includes(`To check it, see what it changed in ${REPO}`) &&
      listed.includes(LOST),
    listed,
  );
  await page.goto(`${base}/agents/${LOGIN}`);
  await onItsPage.getByRole("link").click();
  await page.waitForURL(new RegExp(`/commit/${oid}#words-h$`));
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/${REPO}/commit/${oid}`);
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`fits ${String(width)}`, over <= 0, over);
      await shot(`top-${String(width)}-${colorScheme}`);
      await shot(`whole-${String(width)}-${colorScheme}`, true);
    }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(`${base}/${REPO}/commit/${oid}`);
  await page.getByRole("link", { name: "what changed", exact: true }).click();
  await page.waitForTimeout(500);
  await shot("led-there-390");
  // They judge on the page itself, which leads back to the question while it's asked, and says whose it is before anything
  // that a new reader took for a warning.
  await page
    .getByRole("link", { name: "See the page with its changes" })
    .click();
  await page.waitForURL(/\/blob\?/);
  const bar = (await page.locator(".rp-who").innerText()).replace(/\s+/g, " ");
  check(
    "the page's line says who put it there first, to whoever works there",
    bar.startsWith(`Last put here by the agent ${AGENT}`) ||
      bar.startsWith("Last put here by the agent harbor/"),
    bar,
  );
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(500);
      await shot(`page-${String(width)}-${colorScheme}`);
    }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.getByRole("link", { name: "Say whether it's done" }).click();
  await page.waitForURL(/#answer-h$/);
  check(
    "and from the page it's one press to the question",
    await page.getByRole("heading", { name: "Is this done?" }).isVisible(),
  );
  await page.waitForTimeout(500);
  await shot("back-to-the-question-390");
  // From Home it's one press to what changed and the question, wherever its row is (githost#1142).
  /** Its row on Home, once the lists there have heard: `there` or gone. */
  const onHome = async (
    under: string,
    there: boolean,
    of = "Put the opening hours",
  ): Promise<string> => {
    const section = page.locator("section", {
      has: page.getByRole("heading", { name: under, exact: true }),
    });
    for (let i = 0; ; i++) {
      await page.goto(`${base}/`);
      const said =
        (await section.count()) === 0
          ? ""
          : (await section.first().innerText()).replace(/\s+/g, " ");
      if (said.includes(of) === there || i === 20) return said;
      await page.waitForTimeout(1_000);
    }
  };
  const fromHome = async (): Promise<void> => {
    const row = page
      .locator(".wt li", { hasText: "Put the opening hours on the boats page" })
      .last();
    await row.locator('a[href$="/answer"]').first().click();
    await page.waitForURL((u) => u.pathname !== "/");
  };
  const waiting = await onHome("Waiting for you", true);
  check(
    "Home says that it's done and waits",
    waiting.includes("Put the opening hours"),
    waiting,
  );
  await shot("home-waits-390", true);
  await fromHome();
  check(
    "one press on Home opens what changed, with the question under it",
    page.url().includes(`/commit/${oid}?answer=`) &&
      (await page.getByRole("heading", { name: "Is this done?" }).count()) ===
        1,
    page.url(),
  );
  const say = async (what: string, words: string, send: string) => {
    const form = page.locator("details.gf-open", { hasText: what }).first();
    await form.locator("summary").click();
    await form.locator("textarea").fill(words);
    await shot(`${what === "Done…" ? "done" : "not-yet"}-open-390`);
    await form.getByRole("button", { name: send, exact: true }).click();
    await page.waitForURL(/answered=/);
  };
  await say("Not yet…", "The rule about life jackets is gone.", "Send it back");
  await shot("not-yet-said-390", true);
  const sentBack = await onHome("What you sent back", true);
  check(
    "Home keeps what was sent back, and says that it was",
    sentBack.includes("Put the opening hours") &&
      sentBack.includes(
        "You sent it back just now: The rule about life jackets is gone. tide-tables hasn't read that yet. It does after the step it's on.",
      ),
    sentBack,
  );
  check(
    "and it no longer waits for her",
    !(await onHome("Waiting for you", false)).includes("Put the opening hours"),
  );
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/`);
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`Home fits ${String(width)}`, over <= 0, over);
      await shot(`home-back-${String(width)}-${colorScheme}`, true);
    }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "light" });
  // Between turns, what she wrote is what starts it again. Its row hears that a turn is over once that has lasted 45 seconds.
  await turn(team, token, AGENT, "over");
  let rests = "";
  for (let i = 0; i < 35 && !rests.includes("goes on by itself"); i++) {
    await page.waitForTimeout(2_000);
    rests = await onHome("What you sent back", true);
  }
  check(
    "once its turn is over, Home says that it goes on by itself",
    rests.includes(
      "tide-tables hasn't read that yet. It goes on by itself, unless its computer is off.",
    ),
    rests,
  );
  await shot("home-back-rests-390", true);
  // Its session is handed what came of it, and Home then says that it has read it.
  for (let i = 0; i < 3; i++) {
    const { delivery } = await tool(team, token, "take_delivery", { wait: 5 });
    if (typeof delivery !== "object" || delivery === null) break;
    console.log(`HEARD ${JSON.stringify(delivery).slice(0, 600)}`);
    const id: unknown = Reflect.get(delivery, "id");
    await tool(team, token, "ack_delivery", { id });
  }
  let read = "";
  for (let i = 0; i < 15 && !read.includes("read that just now"); i++) {
    await page.waitForTimeout(1_000);
    read = await onHome("What you sent back", true);
  }
  check(
    "once it has read that, Home says so",
    read.includes("tide-tables read that just now"),
    read,
  );
  await shot("home-read-390", true);
  const back = await seen(oid);
  check(
    "sent back, nothing waits, and a word to it is offered again",
    !back.includes("Is this done?") && back.includes("Is something wrong?"),
  );

  await tool(team, token, "goal_done", { evidence: [] });
  check(
    "said again with nothing pushed since, the work that was sent back isn't asked about",
    !(await seen(oid)).includes("Is this done?"),
  );
  check(
    "said again, it waits on Home, and isn't among what was sent back",
    (await onHome("Waiting for you", true)).includes("Put the opening hours") &&
      !(await onHome("What you sent back", false)).includes(
        "Put the opening hours",
      ),
  );
  await fromHome();
  check(
    "with nothing given that shows it, its own page takes the answer",
    page.url().endsWith(`/agents/${LOGIN}#goal`),
    page.url(),
  );
  // It gave nothing to show it this time, so its last push says what's gone.
  await page.goto(`${base}/agents/${LOGIN}`);
  await onItsPage.getByRole("link").waitFor();
  check(
    "with nothing given to show it's done, its last push says what's gone",
    (await onItsPage.innerText()).includes(LOST),
  );
  const mended = await commit(
    "The rule about life jackets is back",
    "hire/boats.html",
    pageOf(["We open at 9 and close at 6.", ...RULES]),
    pageOf([
      "We open at 9 and close at 6.",
      ...RULES.filter((r) => r !== LOST),
    ]),
  );
  await tool(team, token, "goal_done", { evidence: [] });
  check(
    "mended, what's pushed since is asked about",
    (await seen(mended)).includes("Is this done?"),
  );
  await page.goto(`${base}/agents/${LOGIN}`);
  await page.waitForLoadState("networkidle");
  await onItsPage.getByRole("link").waitFor();
  const kept =
    "Every sentence that was in the file is still in it, word for word, and 1 is new.";
  check(
    "with the rule back, its own page says that every sentence is there",
    (await onItsPage.innerText()).includes(kept),
    await onItsPage.innerText(),
  );
  await page.goto(`${base}/${REPO}/commit/${mended}`);
  check(
    "and so does the commit's page, with nothing known of where it's live",
    (await page.locator("main").innerText()).includes(kept) &&
      (await page.locator("main").innerText()).includes(
        "githost can't tell whether visitors see this yet. To find out, open the website itself.",
      ),
  );
  await shot("kept-390");
  await api("PATCH", `/repos/${REPO}`, { homepage: "https://harbor.example/" });
  await page.reload();
  const website = page.getByRole("link", {
    name: "harbor.example",
    exact: true,
  });
  check(
    "a repository that says which its website is leads there",
    (await website.getAttribute("href")) === "https://harbor.example/",
  );
  await shot("website-390");
  // Another agent has the same issue as its goal: the box says so, and waits to be ticked. The issue hears it from the
  // agent's account a moment later.
  await setGoal(wanted, OTHER);
  const box = page.getByRole("checkbox", {
    name: `Close “Put the opening hours on the boats page” too (${REPO}#${String(wanted)})`,
  });
  const opened = async (): Promise<boolean> => {
    await seen(mended);
    await page.locator("summary", { hasText: "Done…" }).first().click();
    return box.isChecked();
  };
  let ticked = await opened();
  for (let i = 0; ticked && i < 20; i++) {
    await page.waitForTimeout(500);
    ticked = await opened();
  }
  check(
    "another agent has the issue as its goal: the box isn't ticked, and says which",
    !ticked &&
      (await page.locator(".gf-closes").first().innerText()).includes(
        "It's also what architect has to finish",
      ),
  );
  await shot("box-other-390");
  await setGoal(await ask("Read the ferry page", "For typos."), OTHER);
  for (let i = 0; !ticked && i < 20; i++) {
    await page.waitForTimeout(500);
    ticked = await opened();
  }
  check("alone on it, the box is ticked", ticked);
  await seen(mended);
  await say("Done…", "The hours are there.", "Done");
  const after = (await page.locator("#goal").innerText()).replace(/\s+/g, " ");
  check(
    "Done closed the issue too, and its agent's page says so",
    after.includes(`${REPO}#${String(wanted)}, is closed.`),
    after,
  );
  await shot("done-said-390", true);
  check(
    "answered, it's asked no more",
    !(await seen(mended)).includes("Is this done?"),
  );

  // Its next goal waits: this page isn't about that one.
  const next = await ask("Put the prices on the boats page", "Per hour.");
  await setGoal(next);
  await tool(team, token, "goal_done", { evidence: [] });
  check(
    "another goal of its waits, and this page says nothing of it",
    !(await seen(mended)).includes("Is this done?"),
  );

  // A rule turned round by one word, with a style changed beside it: in neither the page's look nor what's gone.
  const rate = "Children under 12 need an adult on board.";
  await commit("The rates page", "hire/rates.html", pageOf([rate]), null);
  await commit("Its style", "hire/site.css", "h1 { color: navy }\n", null);
  await setGoal(await ask("Open the rates page with a line", "Say hello."));
  const turned = await tool(team, token, "commit_files", {
    repo: REPO,
    branch: "main",
    message: "A line to open the rates page",
    edits: [
      {
        path: "hire/rates.html",
        content: pageOf([
          "Hello, and welcome.",
          rate.replace("an adult", "no adult"),
        ]),
        base: blobOf(pageOf([rate])),
      },
      {
        path: "hire/site.css",
        content: "h1 { color: teal }\n",
        base: blobOf("h1 { color: navy }\n"),
      },
    ],
  });
  await tool(team, token, "goal_done", { evidence: [] });
  const round = await seen(String(turned["commit"]));
  check(
    "a rule turned round by one word is said at the top, and what wasn't compared",
    round.includes("1 sentence was changed: ") &&
      round.includes(
        "board. No sentence is gone. Changed too, and not compared: site.css.",
      ),
    round.slice(300, 1_200),
  );
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.goto(`${base}/${REPO}/commit/${String(turned["commit"])}`);
    await shot(`turned-390-${colorScheme}`);
  }
  await page.emulateMedia({ colorScheme: "light" });

  // A forced push throws a rule away: it's on neither side of the comparison, so nothing may say that all is there.
  const start = String(turned["commit"]);
  const now = pageOf([
    "Hello, and welcome.",
    rate.replace("an adult", "no adult"),
  ]);
  const torch = "Bring a torch after dark.";
  await commit(
    "A rule about torches",
    "hire/rates.html",
    now.replace("</ul>", `  <li>${torch}</li>\n</ul>`),
    now,
  );
  // Asked for after that push, so that the push isn't named beside this work.
  await setGoal(await ask("Say goodbye on the rates page", "One line."));
  const forced = pushOver(
    `${base}/${REPO}.git`,
    token,
    start,
    "hire/rates.html",
    now.replace("</ul>", "  <li>Goodbye.</li>\n</ul>"),
  );
  await tool(team, token, "goal_done", {
    evidence: [{ kind: "commit", ref: `${REPO}@${forced}` }],
  });
  const over = await seen(forced);
  check(
    "after a forced push, nothing says that every sentence is there",
    over.includes("githost couldn't compare all of this work.") &&
      !over.includes("Every sentence") &&
      !over.includes("No sentence is gone"),
    over.slice(300, 1_200),
  );
  await shot("forced-390");
  await page.goto(`${base}/agents/${LOGIN}`);
  await onItsPage.getByRole("link", { name: "See what it changed" }).waitFor();
  check(
    "nor on the agent's page, which says why",
    (await onItsPage.innerText()).includes(
      "githost couldn't compare all of this work.",
    ),
  );
  await shot("forced-agent-390");

  // The same rule under two boats, and taken from one.
  const jackets = "Life jackets are required.";
  const boats = (kayak: readonly string[]): string =>
    pageOf(["Kayak:", ...kayak, "Rowing boat:", jackets]);
  await commit("The fleet", "hire/fleet.html", boats([jackets]), null);
  await setGoal(await ask("Tidy the fleet page", "Shorter, please."));
  const fewer = await commit(
    "A shorter fleet page",
    "hire/fleet.html",
    boats([]),
    boats([jackets]),
  );
  await tool(team, token, "goal_done", {
    evidence: [{ kind: "commit", ref: `${REPO}@${fewer}` }],
  });
  check(
    "a rule gone from one of two places is said, with the rule",
    (await seen(fewer)).includes(
      `1 sentence is in fewer places than before: ${jackets}`,
    ),
    (await seen(fewer)).slice(300, 1_200),
  );
  await shot("fewer-390");
  // Until the line comes, its place is held.
  let go = (): void => undefined;
  const held = new Promise<void>((done) => {
    go = done;
  });
  await page.route(/_server-islands\/WorkWords/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`${base}/agents/${LOGIN}`, { waitUntil: "commit" });
  await onItsPage.getByText("Looking at what changed…").waitFor();
  await shot("looking-390");
  go();
  await onItsPage.getByRole("link").waitFor();
  await page.unroute(/_server-islands\/WorkWords/);
  await shot("fewer-agent-390");
  await setGoal(next);
  await tool(team, token, "goal_done", { evidence: [] });

  // Home's list of agents has the same box; without its tick, the issue stays open.
  await page.goto(`${base}/agents`);
  const row = page.locator("details.gl", {
    hasText: "Put the prices on the boats page",
  });
  await row.locator("summary", { hasText: "Done…" }).click();
  const rowBox = row.getByRole("checkbox", {
    name: `Close “Put the prices on the boats page” too (${REPO}#${String(next)})`,
  });
  check("the list of agents has the box, ticked", await rowBox.isChecked());
  await shot("list-open-390");
  await rowBox.uncheck();
  // Nothing to tell it: Done goes with no words.
  await row.getByRole("button", { name: "Done", exact: true }).click();
  await page.waitForURL(/answered=/);
  const said = (await row.innerText()).replace(/\s+/g, " ");
  check(
    "without the tick, its issue is still open, and the row says so",
    said.includes(`${REPO}#${String(next)} is still open.`),
    said,
  );
  await shot("list-said-390");

  // Sent back, it pushes and says nothing of it. Then somebody stops it, before it has read what she wrote.
  const last = "Put the tide times on the boats page";
  await setGoal(await ask(last, "For the week."));
  await tool(team, token, "goal_done", { evidence: [] });
  await onHome("Waiting for you", true, last);
  await page.goto(`${base}/agents/${LOGIN}`);
  await say("Not yet…", "Sunday is missing.", "Send it back");
  await commit(
    "Sunday's tide times",
    "hire/tides.html",
    pageOf(["Sunday: high at 9:40."]),
    null,
  );
  /** What Home says of it, once that has `words`. */
  const homeSays = async (words: string, tries = 20): Promise<string> => {
    let has = "";
    for (let i = 0; i < tries && !has.includes(words); i++) {
      if (i > 0) await page.waitForTimeout(1_000);
      has = await onHome("What you sent back", true, last);
    }
    return has;
  };
  const pushed = `After you sent it back, it pushed Sunday's tide times to main in ${REPO}`;
  const since = await homeSays(pushed);
  check(
    "Home leads to what it has pushed since",
    since.includes(pushed),
    since,
  );
  await shot("home-pushed-since-390", true);
  await api("PUT", `/users/${LOGIN}/suspended`, {});
  const cant =
    "tide-tables hasn't read what you wrote, and can't while it's stopped.";
  const finishing = await homeSays("It's still finishing");
  check(
    "stopped a moment ago, its page has no button to start it yet: Home says so",
    finishing.includes(
      `${cant} It's still finishing. Once it has, start it again on its page`,
    ),
    finishing,
  );
  await shot("home-finishing-390", true);
  // Its computer ends the session, as githostd would.
  const runner = async (path: string, body: object): Promise<unknown> => {
    const r = await fetch(`${base}/api/runner${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${team.runner}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${path}: ${String(r.status)}`);
    const text = await r.text();
    return text === "" ? null : JSON.parse(text);
  };
  for (let i = 0; i < 20; i++) {
    const taken = await runner("/jobs/take", { wait: 1 });
    const job: unknown =
      typeof taken === "object" && taken !== null
        ? Reflect.get(taken, "job")
        : null;
    if (typeof job !== "object" || job === null) break;
    await runner(`/jobs/${String(Reflect.get(job, "id"))}/ack`, {
      ok: true,
      kept: [],
    });
    if (Reflect.get(job, "session") === seed.sessions[AGENT]) break;
  }
  const stopped = await homeSays("Start it again on its page", 60);
  check(
    "once its session has ended, it leads to where it's started, and what she wrote is still there",
    stopped.includes(cant) &&
      stopped.includes("You sent it back") &&
      stopped.includes("Sunday is missing.") &&
      stopped.includes(pushed),
    stopped,
  );
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/`);
      await shot(`home-stopped-${String(width)}-${colorScheme}`, true);
    }
  const row2 = page.locator(".hl-agent", { hasText: last });
  await row2.getByRole("link", { name: "Start it again" }).click();
  await page.waitForURL((u) => u.pathname === `/agents/${LOGIN}`);
  check(
    "and its page has the button Home names",
    await page
      .getByRole("button", { name: "Start it again" })
      .or(page.getByRole("link", { name: "Start it again" }))
      .first()
      .isVisible(),
  );
  await shot("stopped-its-page-1440", true);
}
