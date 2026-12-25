// What Home says is still between somebody and their agents, the morning after (githost#1084, githost#1067): one finished
// by a merge that left her things to do, with the box to tick right there, and one she wrote to last whose job isn't
// done. Somebody who reads only the page's first line hears of both.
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
      : flat(await row.innerText()).includes("Still yours to do"),
  );
  const says = flat(await row.innerText());
  check(
    "it says that she merged it, so it's done, and what's hers yet",
    says.includes(`You merged ${TITLE}`) &&
      says.includes(`Still yours to do, says ${DONE}: ${FIRST} and 1 more`),
    says,
  );
  check("and nothing from before the merge", !says.includes(BEFORE), says);
  check(
    "the first line says so",
    (await line()).includes(`${DONE} finished, and left you something to do.`),
    await line(),
  );

  // One of hers asks, she says "tomorrow", and it ends its turn on that with its goal not done.
  const lead = await sessionToken(team, LAST);
  await turn(team, lead, LAST, "working");
  await page.goto(`${base}/agents/harbor/${LAST}`);
  await page
    .locator("#write-text")
    .fill("I'll send you the list tomorrow morning.");
  await page.getByRole("button", { name: "Send" }).click();
  await page.waitForTimeout(800);
  for (let i = 0; i < 5; i++) {
    const { delivery } = await tool(team, lead, "take_delivery", { wait: 1 });
    if (typeof delivery !== "object" || delivery === null) break;
    const id: unknown = Reflect.get(delivery, "id");
    await tool(team, lead, "ack_delivery", { id });
  }
  await turn(team, lead, LAST, "over");
  // As githost's plugin says it, at the end of each turn.
  const { goal } = await api<{ goal: { version: number } }>(
    "GET",
    `users/harbor%2F${LAST}/goal`,
    lead,
  );
  await tool(team, lead, "turn_rest", { version: goal.version, as: "idle" });
  await until("the first line says who she wrote to last", async () =>
    (await line()).includes(
      `${LAST} hasn't finished, and you wrote to it last.`,
    ),
  );
  check(
    "and it has a row there too",
    (await still.getByRole("link", { name: `Write to ${LAST}` }).count()) === 1,
    flat(await still.innerText()),
  );
  await four("still");

  // The link in the first line leads there.
  await page.locator('main h1 a[href="#still-h"]').first().click();
  check("its link leads to the rows", page.url().endsWith("#still-h"));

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
    next.includes(`says ${DONE}: ${THEN}`) && !next.includes("more"),
    next,
  );
  await box.click();
  await page
    .locator("main h1", { hasText: "left you something to do" })
    .waitFor({ state: "detached" });
  check("with none left, the first line stops saying it", true);
  await page.goto(`${base}/`);
  check("and then the row is gone", (await row.count()) === 0);
}
