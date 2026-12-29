// What Home says is still between somebody and their agents, the morning after (githost#1084, githost#1067): one finished
// by a merge that left her things to do, with the box to tick right there. A lead she wrote to last isn't, while the agents
// it started work. Its first line on a quiet morning: walk-home-quiet-morning.ts.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-home-left-with-you.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, turn, type Team } from "./play-agent.ts";

export const minutes = 15;
const DONE = "tide-tables";
const LAST = "lead";
const GOAL = "High water is said in the harbor's own time";
const TITLE = "The tide table reads in the harbor's own zone";
const FIRST =
  "Throw away the printed copies that still have the old times, on the counter and by the slip";
const THEN = "Build the site and put it online: merging doesn't";
const BEFORE = "I can't go on until you merge it.";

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
    as: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(`${base}/api/v3/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${as}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${path}: ${String(r.status)} ${text}`);
    return (text === "" ? undefined : JSON.parse(text)) as T;
  };
  const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
  const still = page.locator('section[aria-labelledby="still-h"]');
  const row = still.locator(".hl-agent", { hasText: DONE });
  const box = row.locator("button.asks-b");
  const line = async (): Promise<string> =>
    flat(await page.locator("main h1").first().innerText());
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
        await page.evaluate("scrollTo(0, 0)");
        await shot(`${name}-${String(width)}-${colorScheme}`);
        await shot(`${name}-whole-${String(width)}-${colorScheme}`, true);
      }
  };
  /** Home again until it says so, as the word reaches it a moment later. */
  const until = async (
    name: string,
    ok: () => Promise<boolean>,
  ): Promise<void> => {
    let came = false;
    for (let i = 0; i < 50 && !came; i++) {
      await page.goto(`${base}/`);
      came = await ok();
      if (!came) await page.waitForTimeout(1_500);
    }
    check(name, came, flat(await page.locator("main").innerText()));
  };

  await api("PUT", `users/harbor/${DONE}/goal`, seed.token, { sentence: GOAL });
  const token = await sessionToken(team, DONE);
  const opened = await tool(team, token, "open_pull_request", {
    repo: "harbor/host",
    head: "agents/tide-tables",
    base: "main",
    title: TITLE,
    body: "High water is said in the harbor's time, wherever it's read.",
    after_merge: [FIRST, THEN],
    reviewers: ["mara"],
  });
  const n = String(opened["number"]);
  await tool(team, token, "status", {
    text: `harbor/host#${n} is ready. ${BEFORE}`,
  });
  await tool(team, token, "goal_done", {
    evidence: [{ kind: "pull_request", ref: `harbor/host#${n}` }],
  });
  await page.goto(`${base}/harbor/host/pull/${n}`);
  await page.locator("#merge .btn-merge").click();
  await page.locator(".merge-box.merged").waitFor();

  await until("the finished one is still with her", async () =>
    (await row.count()) === 0
      ? false
      : flat(await row.innerText()).includes("left you this"),
  );
  const says = flat(await row.innerText());
  check(
    "it says that she merged it, so it's done, and what's hers yet",
    says.includes(`You merged ${TITLE}`) &&
      says.includes(
        `${DONE} left you this for after the merge: ${FIRST} and 1 more`,
      ),
    says,
  );
  check("and nothing from before the merge", !says.includes(BEFORE), says);
  check(
    "with this much waiting, the first line leaves it to the row",
    !(await line()).includes("left you something to do"),
    await line(),
  );

  // One of hers ends its turn with its goal not done, and on her "tomorrow" it ends the next one too.
  const lead = await sessionToken(team, LAST);
  const { goal } = await api<{ goal: { version: number } }>(
    "GET",
    `users/harbor%2F${LAST}/goal`,
    lead,
  );
  /** Its turn ends, said as githost's plugin says it. */
  const rests = async (): Promise<void> => {
    await turn(team, lead, LAST, "working");
    await turn(team, lead, LAST, "over");
    await tool(team, lead, "turn_rest", { version: goal.version, as: "idle" });
    await page.waitForTimeout(3_000);
  };
  await rests();
  await page.goto(`${base}/agents/harbor/${LAST}`);
  await page
    .locator("#write-text")
    .fill("I'll send you the list tomorrow morning.");
  await page.getByRole("button", { name: "Send" }).click();
  await page.waitForTimeout(3_000);
  await rests();
  const wrote = `Write to ${LAST}`;
  // Agents it started are at work, so it's only stopped for now (githost#1164).
  const forNow =
    /\blead\b.{0,200}Stopped for now .{0,40}while agents it started work/;
  await until(
    "its row says that it's stopped while its agents work",
    async () => forNow.test(flat(await page.locator("main").innerText())),
  );
  check(
    "a lead whose agents are at work isn't left with her",
    (await still.getByRole("link", { name: wrote }).count()) === 0,
    flat(await still.innerText()),
  );
  await four("still");

  // However many newer agents of hers have spoken since: Home looks at the 20 newest, and past those for such a one (githost#1088).
  for (let i = 1; i <= 21; i++) {
    const made = await api<{ token: string }>(
      "POST",
      "orgs/harbor/agents",
      seed.token,
      { name: `buoy-${String(i)}`, repositories: ["harbor/host"] },
    );
    await tool(team, made.token, "status", {
      text: `Buoy ${String(i)} is on its chart.`,
    });
  }
  await until("the newest of them is on Home", async () =>
    flat(await page.locator("main").innerText()).includes("Buoy 21"),
  );
  check(
    "and the lead that stopped before them keeps its place",
    forNow.test(flat(await page.locator("main").innerText())),
    flat(await page.locator("main").innerText()),
  );
  await four("many");

  // Ticked where it stands, by its words: it stays, ticked, so a slip can be taken back.
  await page.goto(`${base}/`);
  await row.locator(".asks-t").click();
  await row.locator(`button.asks-b[value^="off:"]`).waitFor();
  const described = async (): Promise<string> =>
    (
      await api<{ body: string }>(
        "GET",
        `repos/harbor/host/pulls/${n}`,
        seed.token,
      )
    ).body;
  check(
    "its description has it ticked",
    (await described()).includes(`- [x] ${FIRST}`),
  );
  check(
    "the box says so, and has the keyboard",
    (await box.getAttribute("aria-checked")) === "true",
  );
  await row.scrollIntoViewIfNeeded();
  await shot("ticked");
  await box.press("Space");
  await row.locator(`button.asks-b[value^="on:"]`).waitFor();
  check(
    "pressed again, it's taken back",
    (await described()).includes(`- [ ] ${FIRST}`),
  );
  await box.press("Space");
  await row.locator(`button.asks-b[value^="off:"]`).waitFor();
  await page.goto(`${base}/`);
  const next = flat(await row.innerText());
  check(
    "the next time she's here, the next one is there, alone",
    next.includes(`left you this for after the merge: ${THEN}`) &&
      !next.includes("more"),
    next,
  );
  await box.click();
  await row.locator('button.asks-b[value^="off:"]').waitFor();
  await page.goto(`${base}/`);
  check("and then the row is gone", (await row.count()) === 0);
}
