// Home's first line on a quiet morning (githost#1084): nothing waits for jo and nothing has gone wrong, but what she merged
// left her something to do. Somebody who reads only that line hears so, and not alone that nobody is waiting.
//
//   SEED_ACCESS=1 node scripts/look.ts --walk scripts/walk-home-quiet-morning.ts
import type { Walk } from "./look.ts";
import { joinComputer } from "../tests/runner/join.ts";
import { sessionToken, tool, turn, type Team } from "./play-agent.ts";

export const as = "jo";
export const minutes = 15;
const REPO = "jo/spring-concert";
const LINE = "choir finished, and left you something to do.";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = { base, runner: "", sessions: {} };
  const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
  const line = async (): Promise<string> =>
    flat(await page.locator("main h1").first().innerText());

  await page.goto(`${base}/new`);
  await page.locator("#repo-name").fill("spring-concert");
  await page.getByRole("button", { name: "Create repository" }).click();
  await page.waitForURL(/\/jo\/spring-concert/);
  await page.goto(`${base}/settings/agents?new=1&repo=${REPO}`);
  await page.locator("#agent-login").fill("choir");
  await page.locator('button[value="create"]').click();
  await page.waitForURL((url) => url.searchParams.get("made") === "1");
  const row = page.locator('section[aria-labelledby="agents-h"]');
  await page.goto(`${base}/`);
  const unstarted = flat(await page.locator("main").innerText());
  check(
    "one that hasn't started leads to what it needs, and isn't asked about again",
    unstarted.includes("It hasn't started, and may need something from you.") &&
      unstarted.includes("See what it needs") &&
      !unstarted.includes("Say what it should do"),
    unstarted,
  );
  await shot("unstarted");
  await row.getByRole("link", { name: "See what it needs" }).click();
  check(
    "its page says what, at its top",
    /has nothing to do yet|needs/.test(
      flat(await page.locator(".profile-flash").first().innerText()),
    ),
  );
  await shot("what-it-needs");

  /** A token that may do whatever its form offers: the agent's plays it at work, and jo's sets its goal. */
  const tokenAt = async (path: string): Promise<string> => {
    await page.goto(`${base}${path}`);
    await page.locator('input[name="name"]').first().fill("walk");
    const full = page.locator('input[name="access"][value="full"]');
    if ((await full.count()) > 0) await full.check();
    else
      for (const select of await page.locator('select[id^="perm-"]').all())
        if ((await select.locator('option[value="write"]').count()) > 0)
          await select.selectOption("write");
    await page.locator('button[value="create"]').click();
    return await page.locator("#new-token").inputValue();
  };
  const token = await tokenAt("/settings/tokens?for=jo%2Fchoir&new=1");
  const hers = await tokenAt("/settings/tokens?new=1");
  const setGoal = async (sentence: string): Promise<void> => {
    const set = await fetch(`${base}/api/v3/users/jo/choir/goal`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${hers}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sentence }),
    });
    check(`jo sets its goal: ${sentence}`, set.ok, await set.text());
  };
  await setGoal("Neighbors can reserve a seat");
  // Told, and with no Claude to run on: Home doesn't ask for what was said, and the agent's page has what's missing (githost#388).
  await page.goto(`${base}/`);
  const told = flat(await row.innerText());
  check(
    "told what to do, it isn't asked for again",
    told.includes("See what it needs") &&
      !told.includes("Say what it should do"),
    told,
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      await shot(`told-${String(width)}-${colorScheme}`);
    }
  await row.getByRole("link", { name: "See what it needs" }).click();
  await page.locator(".profile-flash").first().waitFor();
  const missing = flat(
    await page.locator(".profile-flash").first().innerText(),
  );
  check(
    "its page says that it needs a way to use Claude",
    missing.includes("Claude") && !missing.includes("has nothing to do yet"),
    missing,
  );
  await shot("told-needs");
  const commit = (branch: string, path: string, content: string) =>
    tool(team, token, "commit_files", {
      repo: REPO,
      branch,
      ...(branch === "main" ? {} : { from: "main" }),
      message: `Add ${path}`,
      edits: [{ path, base: null, content }],
    });
  await commit("main", "README.md", "# Spring concert\n");
  await commit("seats", "seats.md", "120 seats.\n");
  const opened = await tool(team, token, "open_pull_request", {
    repo: REPO,
    head: "seats",
    base: "main",
    title: "A page where neighbors reserve seats",
    body: "120 seats, and names stay private.",
    after_merge: ["Print the seat list for the door"],
  });
  const n = String(opened["number"]);
  await tool(team, token, "goal_done", {
    evidence: [{ kind: "pull_request", ref: `${REPO}#${n}` }],
  });
  await page.goto(`${base}/${REPO}/pull/${n}`);
  await page.locator("#merge .btn-merge").click();
  await page.locator(".merge-box.merged").waitFor();

  let says = "";
  for (let i = 0; i < 40 && !says.includes(LINE); i++) {
    await page.goto(`${base}/`);
    says = await line();
    if (!says.includes(LINE)) await page.waitForTimeout(1_500);
  }
  check(
    "nobody waits for her, and the line says what's left",
    says.includes(LINE),
    flat(await page.locator("main").innerText()),
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`it fits ${String(width)}`, over <= 0, over);
      await shot(`quiet-${String(width)}-${colorScheme}`);
    }

  // It asks her, and she answers: right after, Home says that her answer is in, and never that it "isn't working now"
  // (githost#1089).
  await setGoal("The hall's door has a poster");
  const issue = await tool(team, token, "open_issue", {
    repo: REPO,
    title: "A poster for the door",
    markdown: "The hall's door has room for one.",
  });
  const about = Number(issue["number"]);
  // In a session on her own computer, as a lead asks: it ends its turn, and rests on her answer.
  const cookie = (await page.context().cookies(base)).find(
    (c) => c.name === "githost_session",
  );
  const joined = await joinComputer(base, {
    session: cookie?.value ?? "",
    name: "cedar",
    capacity: 2,
  });
  const runner = async (path: string, body: object): Promise<string> => {
    const r = await fetch(`${base}/api/runner${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${joined.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return r.text();
  };
  await runner("/report", {
    sessions: [],
    folders: [],
    disk_free: 182_400_000_000,
    budgets: true,
  });
  const started = await fetch(`${base}/api/v3/users/jo%2Fchoir/sessions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${hers}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ runner: joined.id, message: "See to the poster." }),
  });
  const its = await started.text();
  const session = /"id":"([0-9a-f]{20})"/.exec(its)?.[1] ?? "";
  let job: string | undefined;
  for (let i = 0; i < 60 && job === undefined; i++) {
    const took: unknown = JSON.parse(await runner("/jobs/take", { wait: 0 }));
    const it: unknown =
      typeof took === "object" && took !== null
        ? Reflect.get(took, "job")
        : null;
    if (typeof it === "object" && it !== null)
      job = String(Reflect.get(it, "id"));
    if (job === undefined) await page.waitForTimeout(500);
  }
  check(
    "choir starts on her computer",
    session !== "" && job !== undefined,
    its,
  );
  await runner(`/jobs/${job ?? ""}/ack`, {
    ok: true,
    native_id: crypto.randomUUID(),
    workdir: "/srv/githostd/agents/choir",
  });
  const up: Team = {
    base,
    runner: joined.token,
    sessions: { choir: session },
  };
  const live = await sessionToken(up, "choir");
  await turn(up, live, "choir", "working");
  await tool(up, live, "comment", {
    session,
    repo: REPO,
    number: about,
    markdown: "@jo Shall the poster have the prices?",
    asks: true,
  });
  await turn(up, live, "choir", "over");
  const waitFor = async (want: (main: string) => boolean): Promise<string> => {
    let main = "";
    for (let i = 0; i < 40; i++) {
      await page.goto(`${base}/`);
      main = flat(await page.locator("main").innerText());
      if (want(main)) break;
      await page.waitForTimeout(1_500);
    }
    return main;
  };
  const asked = await waitFor((m) => m.includes("Answer there"));
  check("its question is on Home", asked.includes("Answer there"), asked);
  await page.getByRole("link", { name: /^Answer there/ }).click();
  await page.locator('.answer-to a[href="#comment-body"]').click();
  await page.locator("#comment-body").fill("Yes, with the prices.");
  await page
    .locator(".composer-actions")
    .getByRole("button", { name: "Answer" })
    .click();
  await page.getByText("Yes, with the prices.").first().waitFor();
  await page.goto(`${base}/`);
  const after = flat(await page.locator("main").innerText());
  check(
    "right after her answer, the first line says it's in",
    (await line()).includes(
      "You wrote back to choir, and it goes on by itself, unless its computer is off.",
    ) && !after.includes("isn't working now"),
    after,
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      await shot(`answered-${String(width)}-${colorScheme}`);
    }
  // Whoever comes back later meets the agent's own record, and not their Inbox: the line has to hold for that too.
  await page.waitForTimeout(40_000);
  await page.goto(`${base}/`);
  check(
    "and still says so once its own record has it",
    (await line()).includes(
      "You wrote back to choir, and it goes on by itself, unless its computer is off.",
    ),
    await line(),
  );
  await page.goto(`${base}/agents/jo/choir`);
  const own = flat(await page.locator("main").innerText());
  check(
    "its own page says the same",
    /You wrote back .*, and it goes on by itself, unless its computer is off\./.test(
      own,
    ),
    own.slice(0, 500),
  );
  await shot("its-page");
  await page.waitForTimeout(90_000);
  const late = await waitFor((m) => m.includes("hasn't gone on yet"));
  check(
    "one that should have begun says so, with a way to write to it",
    late.includes(
      "You wrote back to choir, and it hasn't gone on yet. Its computer may be off.",
    ) && late.includes("Write to choir"),
    late,
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      await shot(`late-${String(width)}-${colorScheme}`);
    }
  // Closed since, what its row says it opened says so.
  await page.goto(`${base}/${REPO}/issues/${String(about)}`);
  await page.getByRole("button", { name: "Close as not planned" }).click();
  await page.getByRole("button", { name: "Reopen issue" }).waitFor();
  const closed = await waitFor((m) => /closed (just now|\d+)/.test(m));
  check(
    "its row says that what it opened is closed",
    /A poster for the door.*closed (just now|\d+)/.test(closed),
    closed,
  );
  await shot("opened-and-closed");
}
