// Last evening mara asked for nine things, two of one agent, and each has come to something else by the morning: what
// came of what she asked for? Where each stands on Home, and whether it says that it's hers (githost/githost#1130).
//
//   SEED_MORNING=1 SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-last-evening.ts
//
// With NEWCOMER=<folder>, START=/ and LOOK_PHONE=1, somebody new gets the window (scripts/newcomer.ts).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Walk } from "./look.ts";
import newcomer from "./newcomer.ts";
import { hear, sessionToken, tool, turn, type Team } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

const NEWCOMER = process.env["NEWCOMER"] !== undefined;
export const minutes = NEWCOMER ? 90 : 14;
const REPO = "harbor/host";
const DAY = 86_400_000;

/** What she asked, whom, and what came of it. An agent of harbor's answers to another agent; one of hers, to her. */
export const ASKED = [
  {
    of: "harbor/tide-tables",
    words: "Put the opening hours on the boats page: 9 to 6",
    now: "done, and she merged it",
  },
  {
    of: "mara/parking-page",
    words: "Put our phone number on the parking page",
    now: "says it's done",
  },
  {
    of: "mara/boat-pictures",
    words: "Give every boat a picture on the boats page",
    now: "still going",
  },
  {
    of: "harbor/notes-sweep",
    words: "List the boats that came back late this month",
    now: "still going, for another agent's",
  },
  {
    of: "harbor/floor-queue",
    words: "Mend every broken link on the site",
    now: "stopped short",
  },
  {
    of: "mara/winter-note",
    words: "Write the note to boat owners about winter storage",
    now: "asks her something",
  },
  {
    of: "mara/night-build",
    words: "Build the site tonight from main",
    now: "never started",
  },
] as const;
/** An eighth, asked of tide-tables before its hours: merged and put online, so one finished job is online and one isn't. */
const ONLINE = "Put our address on the page about finding us";
/** A ninth, asked of runner-hosted, whose own lead gave it another job before the night was over. Nobody told her. */
const REPLACED = "Count the boats that still need a lamp";
export const nameOf = (login: string): string => login.split("/")[1] ?? login;
const wordsOf = (name: string): string =>
  ASKED.find((a) => nameOf(a.of) === name)?.words ?? "";

type Api = (
  method: string,
  path: string,
  body?: unknown,
) => Promise<{ status: number; body: unknown }>;

/** The seven asked for, and the night after. Answers mara's own calls. */
export async function lastEvening(w: Walk): Promise<Api> {
  const { page, base, seed, check } = w;
  page.setDefaultTimeout(60_000);
  const api: Api = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    check(`${method} ${path}`, r.ok, r.ok ? r.status : text.slice(0, 400));
    return {
      status: r.status,
      body: text === "" ? undefined : (JSON.parse(text) as unknown),
    };
  };
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const ask = (login: string): Promise<unknown> =>
    api("PUT", `/users/${login}/goal`, { sentence: wordsOf(nameOf(login)) });
  /** Its work, as a pull request it gives as showing that it's done. */
  const makes = async (
    of: Team,
    token: string,
    branch: string,
    title: string,
    path: string,
    content: string,
  ): Promise<string> => {
    await tool(of, token, "commit_files", {
      repo: REPO,
      branch,
      from: "main",
      message: title,
      edits: [{ path, content }],
    });
    const opened = await tool(of, token, "open_pull_request", {
      repo: REPO,
      head: branch,
      base: "main",
      title,
      body: `${title}.`,
      reviewers: ["mara"],
    });
    const number = String(opened["number"]);
    await tool(of, token, "goal_done", {
      evidence: [{ kind: "pull_request", ref: `${REPO}#${number}` }],
    });
    return number;
  };

  // The evening. She's at Home first, so that visit is her last one.
  const evening = Date.now();
  await page.goto(`${base}/`);
  const computer = await playComputer({ base, api, check }, "mara", "desk");
  const tokens: Record<string, string> = {};
  for (const name of ["parking-page", "boat-pictures", "winter-note"]) {
    await api("POST", "/user/agents", {
      name,
      repositories: [REPO],
      role: "write",
    });
    await ask(`mara/${name}`);
    tokens[name] = await computer.start(name, null);
    await hear(computer.team, tokens[name] ?? "");
  }
  for (const name of ["tide-tables", "notes-sweep", "floor-queue"]) {
    if (name === "tide-tables")
      await api("PUT", "/users/harbor/tide-tables/goal", { sentence: ONLINE });
    else await ask(`harbor/${name}`);
    const token = await sessionToken(team, name);
    tokens[name] = token;
    await turn(team, token, name, "working");
    await hear(team, token);
  }
  const tokenOf = (name: string): string => tokens[name] ?? "";
  await api("PUT", "/users/harbor/runner-hosted/goal", { sentence: REPLACED });
  const counting = await sessionToken(team, "runner-hosted");
  await turn(team, counting, "runner-hosted", "working");
  await hear(team, counting);
  await tool(team, counting, "status", {
    text: "Counted 40 of the 62 boats. 11 of them need a lamp.",
  });
  await tool(team, await sessionToken(team, "runner-cloud"), "set_goal", {
    agent: "harbor/runner-hosted",
    goal: { text: "A hosted runner starts in under a minute" },
  });
  const address = await makes(
    team,
    tokenOf("tide-tables"),
    "agents/address",
    "The harbor's address on the page about finding us",
    "hire/find-us.html",
    "<!doctype html><title>Finding us</title>\n<p>We're at 4 Quay Street.</p>\n",
  );
  await api("PUT", `/repos/${REPO}/pulls/${address}/merge`, {});
  const deployed = await api("POST", `/repos/${REPO}/deployments`, {
    ref: "main",
    environment: "production",
    required_contexts: [],
    auto_merge: false,
  });
  const deployment: unknown = Reflect.get(Object(deployed.body), "id");
  await api(
    "POST",
    `/repos/${REPO}/deployments/${String(deployment)}/statuses`,
    { state: "success", environment_url: "https://harbor.example/find-us" },
  );
  // The merge calls it done a moment later: asked for something else before that, it would never have been.
  await page.waitForTimeout(5_000);
  await ask("harbor/tide-tables");
  const hours = await makes(
    team,
    tokenOf("tide-tables"),
    "agents/boat-hours",
    "Opening hours on the boats page",
    "hire/boats.html",
    "<!doctype html><title>Boats</title>\n<h1>Boats</h1>\n<p>We open at 9 and close at 6.</p>\n",
  );
  await api("PUT", `/repos/${REPO}/pulls/${hours}/merge`, {});
  await turn(team, tokenOf("tide-tables"), "tide-tables", "over");
  await page.waitForTimeout(3_000);
  const night = Date.now();

  // The night.
  await makes(
    computer.team,
    tokenOf("parking-page"),
    "agents/parking",
    "The harbor's phone number on the parking page",
    "hire/parking.html",
    "<!doctype html><title>Parking</title>\n<p>Ring us on 555 0142.</p>\n",
  );
  await turn(computer.team, tokenOf("parking-page"), "parking-page", "over");
  await tool(computer.team, tokenOf("winter-note"), "send", {
    to: "mara",
    text: "What does a place in the shed cost this winter? Last year's note says $40 a month, and I don't want to send out an old price.",
    asks: true,
  });
  await turn(computer.team, tokenOf("winter-note"), "winter-note", "over");
  await tool(team, tokenOf("floor-queue"), "status", {
    text: "Mended 14 of the 31 broken links. The other 17 go to a page that's gone.",
  });
  const { goal, waiting } = await turn(
    team,
    tokenOf("floor-queue"),
    "floor-queue",
    "over",
  );
  check(
    "floor-queue waits for nothing",
    Array.isArray(waiting) && waiting.length === 0,
    waiting,
  );
  const version: unknown =
    typeof goal === "object" && goal !== null
      ? Reflect.get(goal, "version")
      : undefined;
  await tool(team, tokenOf("floor-queue"), "turn_rest", {
    version,
    as: "idle",
    on: [],
  });
  await hear(team, tokenOf("floor-queue"));
  // Its row hears that a turn is over once that has lasted 45 seconds.
  await page.waitForTimeout(60_000);
  const morning = Date.now();
  await tool(computer.team, tokenOf("boat-pictures"), "status", {
    text: "Nine of the 14 boats have a picture now.",
  });
  await tool(team, tokenOf("notes-sweep"), "status", {
    text: "Read the first three weeks of the hire book. Six boats came back late so far.",
  });
  await page.waitForTimeout(3_000);

  computer.drop();
  await w.whileDown((state) => {
    const dir = mkdtempSync(join(tmpdir(), "last-evening-"));
    const file = join(dir, "clock.json");
    const to = Date.now();
    writeFileSync(
      file,
      JSON.stringify({
        clock: {
          started: to - 14 * DAY,
          points: [
            [evening, 660],
            [night, 600],
            [morning, 25],
            [to, 1],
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
  await computer.connect();
  return api;
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  const api = await lastEvening(w);
  if (NEWCOMER) {
    await newcomer(w);
    return;
  }

  /** Where each of the seven is on the page: under which heading, and what its row says. */
  const whereabouts = async (path: string): Promise<void> => {
    await page.goto(`${base}${path}`);
    await page.waitForTimeout(1_500);
    for (const a of ASKED) {
      const said = await page.evaluate<string[]>(`(() => {
        const flat = (t) => t.replace(/\\s+/g, " ").trim();
        const holds = (el) => el.innerText.includes(${JSON.stringify(nameOf(a.of))}) || el.innerText.includes(${JSON.stringify(a.words.slice(0, 30))});
        return [...document.querySelectorAll("main li, main .tr-calm")]
          .filter((el) => holds(el) && el.offsetParent !== null && ![...el.querySelectorAll("li")].some(holds))
          .map((el) => {
            const heading = el.closest("section")?.querySelector("h2")?.innerText ?? "";
            const text = flat(el.innerText);
            return "[" + flat(heading) + "] " + (/you asked/i.test(text) ? "HERS " : "") + (text.includes(${JSON.stringify(a.words.slice(0, 30))}) ? "NAMED " : "") + text.slice(0, 420);
          });
      })()`);
      if (path === "/")
        check(
          `Home says that she asked for this, and that it's ${a.now}`,
          said.some((t) => t.includes("] HERS NAMED ")),
          said,
        );
      console.log(
        `WHERE ${path} | ${a.now} | ${nameOf(a.of)} | ${said.length === 0 ? "NOWHERE" : said.join(" || ")}`,
      );
    }
    console.log(
      `LINE ${path} | ${(await page.locator("main h1").first().innerText()).replace(/\s+/g, " ")}`,
    );
  };
  await page.setViewportSize({ width: 390, height: 844 });
  await whereabouts("/");
  // How many there are, and what came of each, in one place.
  const all = page.locator(".yr");
  await page.goto(`${base}/`);
  const count = (await all.locator("summary").innerText()).replace(/\s+/g, " ");
  console.log(`COUNT | ${count}`);
  await all.locator("summary").click();
  const list = await all.locator("li").allInnerTexts();
  console.log(
    `DAYS | ${(await all.locator("h2").allInnerTexts()).join(" | ").replace(/\s+/g, " ")}`,
  );
  console.log(`LIST | ${list.join(" || ").replace(/\s+/g, " ")}`);
  for (const a of ASKED)
    check(
      `it's among all she asked for: ${a.now}`,
      list.filter((t) => t.includes(a.words)).length === 1,
      list,
    );
  check(
    "each is counted",
    count.startsWith(`You asked for ${String(list.length)} things`),
    count,
  );
  // What the last reader went to each agent's page for: the boats pictured so far, and the links left.
  const behind = await all
    .locator("li:has(.ar-going, .ar-stopped):not(:has(.ar-words))")
    .allInnerTexts();
  check(
    "each at work or left off says how far it came",
    ASKED.every((a) => !behind.some((t) => t.includes(a.words))),
    behind,
  );
  // Its link leads to a computer that says nothing of the build, so the row says what the computer has to do with it.
  check(
    "the build that waits for her computer says to start it",
    list.some(
      (t) =>
        t.includes("Build the site tonight") &&
        t.includes("Waiting for you to start mara-laptop"),
    ),
    list.filter((t) => t.includes("Build the site")),
  );
  check(
    "each time says that it's when she asked",
    list.every((t) => /\basked\s+\d/.test(t)),
    list.filter((t) => !/\basked\s+\d/.test(t)),
  );
  const dropped = list.filter((t) => t.includes(REPLACED));
  check(
    "what its agent was taken off is there too, and says so (githost#1130)",
    dropped.length === 1 &&
      dropped[0]?.includes("Not done: the agent was given another job") ===
        true &&
      dropped[0].includes("Counted 40 of the 62 boats."),
    dropped,
  );
  const own = list.filter((t) =>
    t.includes("Show people what their agents are doing"),
  );
  check(
    "what she took it off herself says so, and isn't told as gone wrong",
    own.length === 1 &&
      own[0]?.includes("You gave the agent another job") === true,
    own,
  );
  // Done says whether customers can see it: one is online, and the other was merged after that went out.
  const done = async (words: string): Promise<string> => {
    const row = all.locator("li").filter({ hasText: words });
    await row
      .getByText(/online/)
      .first()
      .waitFor()
      .catch(() => undefined);
    return (await row.innerText()).replace(/\s+/g, " ");
  };
  const [out, notOut] = [
    await done(ONLINE),
    await done(wordsOf("tide-tables")),
  ];
  console.log(`DONE | ${out} || ${notOut}`);
  check("the one that's online says so", /online/i.test(out), out);
  // The next thing to do is there, on the card that has the button to ask for it.
  const asks = all
    .locator("li", { has: page.locator('a[href$="#merge"]') })
    .first();
  check(
    "one that isn't leads to its pull request",
    (await asks.count()) === 1 && !(await asks.innerText()).includes(ONLINE),
    await all.locator('a[href$="#merge"]').count(),
  );
  check(
    "the one that isn't says that, in other words",
    /online/i.test(notOut) &&
      /online.*/i.exec(out)?.[0] !== /online.*/i.exec(notOut)?.[0],
    notOut,
  );
  // From one of them and back, it's as they left it.
  await all.locator("li a").first().click();
  await page.waitForLoadState();
  await page.goBack();
  await page.waitForTimeout(600);
  check(
    "it's still open for whoever comes back to it",
    await all.locator("li").first().isVisible(),
  );
  await all.locator("summary").click();
  await page.waitForTimeout(200);
  await page.reload();
  await page.waitForTimeout(600);
  check(
    "folded, it stays folded",
    !(await all.locator("li").first().isVisible()),
  );
  await whereabouts("/?since=today");
  await whereabouts("/agents");
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/`);
      await page.waitForTimeout(800);
      await shot(`home-${String(width)}-${colorScheme}`, true);
    }
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/`);
      if (!(await all.locator("li").first().isVisible()))
        await all.locator("summary").click();
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`the list fits ${String(width)}`, over <= 0, over);
      // Each row's words have the row's width: laid out for an icon it hasn't got, they stood three letters wide.
      const narrow = await page.evaluate<number>(
        "Math.min(...[...document.querySelectorAll('.yr li')].map((li) => li.firstElementChild.clientWidth / li.clientWidth))",
      );
      check(
        `the list's rows are as wide as it at ${String(width)}`,
        narrow > 0.8,
        narrow,
      );
      await shot(`all-${String(width)}-${colorScheme}`);
      // The finished ones, further down, with whether each is online.
      await done(ONLINE);
      await all
        .locator("li")
        .filter({ hasText: wordsOf("tide-tables") })
        .evaluate("(li) => li.scrollIntoView({ block: 'center' })");
      await page.waitForTimeout(300);
      await shot(`all-done-${String(width)}-${colorScheme}`, true);
    }
  // Everything she ever asked for is on a page of its own, and Home leads there (githost#1169).
  await page.goto(`${base}/`);
  if (!(await all.locator("li").first().isVisible()))
    await all.locator("summary").click();
  await all.getByRole("link", { name: "Everything you've asked for" }).click();
  await page.waitForURL("**/agents/asked");
  const theUndone = page.locator("section[aria-labelledby=undone-h] li.ar");
  const theDone = page.locator("section[aria-labelledby=done-h] li.ar");
  await page.evaluate(
    "document.querySelectorAll('.ask-aside').forEach((d) => { d.open = true; })",
  );
  const undone = await theUndone.allInnerTexts();
  const finished = await theDone.allInnerTexts();
  console.log(`UNDONE | ${undone.join(" || ").replace(/\s+/g, " ")}`);
  console.log(`DONE | ${finished.join(" || ").replace(/\s+/g, " ")}`);
  for (const a of ASKED) {
    const done = a.now.startsWith("done");
    check(
      `on the page of all she asked for once: ${a.now}`,
      [...undone, ...finished].filter((t) => t.includes(a.words)).length ===
        1 && (done ? finished : undone).some((t) => t.includes(a.words)),
      done ? finished : undone,
    );
  }
  /** What a row says came of it, and what its agent said: all but when it was asked, which each says its own way. */
  const saidOf = (rows: readonly string[], words: string): string | undefined =>
    rows
      .find((t) => t.includes(words))
      ?.split("\n")
      .filter((l) => l !== "" && !l.startsWith("asked "))
      .slice(1)
      .join(" | ");
  const readOnHome = (words: string): string | undefined => saidOf(list, words);
  const readHere = (words: string): string | undefined =>
    saidOf([...undone, ...finished], words);
  for (const a of ASKED)
    if (!a.now.startsWith("done"))
      check(
        `Home and the page say the same of it: ${a.now}`,
        readHere(a.words) === readOnHome(a.words),
        [readOnHome(a.words), readHere(a.words)],
      );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/agents/asked`);
      await page.waitForTimeout(800);
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`all she asked for fits ${String(width)}`, over <= 0, over);
      await shot(`asked-${String(width)}-${colorScheme}`, true);
      await theDone.first().scrollIntoViewIfNeeded();
      await shot(`asked-done-${String(width)}-${colorScheme}`);
    }
  await page.goto(`${base}/agents`);
  await page.waitForTimeout(800);
  await shot("agents-390-dark", true);
  // And much later: with more done since than a page holds, last evening's are a press further back.
  for (let n = 1; n <= 55; n++) {
    // Two writes each, and githost takes 80 a minute from one person.
    if (n % 30 === 1) await page.waitForTimeout(61_000);
    await api("PUT", "/users/harbor/tide-tables/goal", {
      sentence: `Paint the name on boat ${String(n)}`,
    });
    await api("POST", "/users/harbor/tide-tables/goal/calls", {
      verdict: "done",
      reason: "",
    });
  }
  await page.goto(`${base}/agents/asked`);
  check(
    "a page has fifty that are done, and all that isn't",
    (await theDone.count()) === 50 &&
      (await theUndone.count()) === undone.length,
    [await theDone.count(), await theUndone.count(), undone.length],
  );
  const older = page.getByRole("link", { name: "Older" });
  await older.scrollIntoViewIfNeeded();
  await shot("asked-older-390-dark");
  await older.click();
  await page.waitForURL("**/agents/asked?*");
  const further = await theDone.allInnerTexts();
  check(
    "the next has the rest, once, and ends there",
    further.length === 5 + finished.length &&
      finished.every((f) =>
        further.some((t) => t.split("\n")[0] === f.split("\n")[0]),
      ) &&
      (await older.count()) === 0,
    further,
  );
  await shot("asked-page-2-390-dark", true);
}
