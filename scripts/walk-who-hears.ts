// The line under a comment box says who reads what's being written, before it's sent (githost#1106): the agents that have
// the issue, whom it leaves for when they next work, and that nobody does. The agents are made up.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-who-hears.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 10;
const REPO = "harbor/host";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  // Resting ones: at work, an agent reads it soon whatever it says.
  const resting: string[] = [];
  for (const login of Object.keys(seed.agents)) {
    if (resting.length === 2) break;
    const q = new URLSearchParams({ agent: login, repo: REPO });
    const r = await page.request.get(`${base}/-/read/reach?${q.toString()}`);
    if (r.ok() && ((await r.json()) as { state: string }).state === "asleep")
      resting.push(login);
  }
  const [first = "", other = ""] = resting;
  check("two are resting", other !== "", resting);
  const issue = async (title: string, assignees: string[]): Promise<number> => {
    const r = await fetch(`${base}/api/v3/repos/${REPO}/issues`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ title, assignees }),
    });
    const { number } = (await r.json()) as { number: number };
    check(`opened: ${title}`, r.ok, number);
    return number;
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
        await page.locator(".composer .reach").scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };
  const text = page.locator("#comment-body");
  const rows = page.locator(".composer .reach-told");
  const unheard = page.locator(".composer .reach-unheard");
  const flat = async (): Promise<string> =>
    (await page.locator(".composer .reach").innerText()).replace(/\s+/g, " ");

  const both = await issue("At most 4 seats for one person", [first, other]);
  await page.goto(`${base}/${REPO}/issues/${String(both)}`);
  check("an empty box says nothing", !(await unheard.isVisible()));
  await text.fill("Make that 3 seats, not 4.");
  await rows.nth(1).waitFor();
  const now = await flat();
  check(
    "a plain comment: each agent that has it reads it",
    [first, other].every((l) => now.includes(l)) &&
      !(await unheard.isVisible()),
    now,
  );
  await four("both-read-it");
  await text.fill(`Make that 3 seats, not 4. @${first} knows why. `);
  await unheard.waitFor();
  const one = await flat();
  check(
    "one that names an agent: that one reads it, and the other when it next works",
    (await rows.count()) === 1 &&
      (await unheard.locator(".mark").count()) === 1 &&
      one.includes(
        `${other} is assigned to this issue, and reads this when it next works`,
      ),
    one,
  );
  await four("one-reads-it");
  const alone = await issue("Neighbors can reserve seats", [first]);
  await page.goto(`${base}/${REPO}/issues/${String(alone)}`);
  await text.fill("Nobody may take more than 3 seats, not 4.");
  await rows.first().waitFor();
  check(
    "the one that has it reads it",
    (await rows.count()) === 1,
    await flat(),
  );
  await four("it-reads-it");
  await text.fill("Nobody may take more than 3 seats, not 4. @kim, fyi. ");
  await unheard.waitFor();
  check(
    "one for somebody else waits",
    (await rows.count()) === 0,
    await flat(),
  );
  await four("it-waits");
  // Naming a stopped one wouldn't have it look, so its row says that it's stopped.
  const stop = async (method: "PUT" | "DELETE"): Promise<boolean> =>
    (
      await fetch(
        `${base}/api/v3/users/${encodeURIComponent(first)}/suspended`,
        { method, headers: { authorization: `Bearer ${seed.token}` } },
      )
    ).ok;
  check("it's stopped", await stop("PUT"), first);
  await page.waitForTimeout(3_000);
  await page.reload();
  await text.fill("Nobody may take more than 3 seats, not 4. @kim, fyi. ");
  await rows.first().waitFor();
  check(
    "a stopped one says so, and not to write its name",
    (await flat()).includes("is stopped") && !(await unheard.isVisible()),
    await flat(),
  );
  await four("it-is-stopped");
  await stop("DELETE");

  const none = await issue("What color are the tickets?", []);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  await tool(team, await sessionToken(team, "tide-tables"), "comment", {
    repo: REPO,
    number: none,
    markdown: "Green, as last year's were.",
  });
  await page.goto(`${base}/${REPO}/issues/${String(none)}`);
  await text.fill("Blue would be easier to tell apart.");
  await unheard.waitFor();
  const nobody = await flat();
  check(
    "where no agent has it, it says that none reads this now",
    (await rows.count()) === 0 && nobody.startsWith("No agent reads this now."),
    nobody,
  );
  await four("nobody-reads-it");

  // The issue is their goal, and nobody assigned it: they read what's said there all the same (githost#1131).
  const goal = await issue("Say how many seats are left", []);
  for (const [i, login] of [other, "harbor/tide-tables", first].entries()) {
    const r = await fetch(
      `${base}/api/v3/users/${encodeURIComponent(login)}/goal`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${seed.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          sentence: "The page says how many seats are left",
          issue: { repository: REPO, number: goal },
        }),
      },
    );
    check(`it's ${login}'s goal`, r.ok, r.status);
    await page.waitForTimeout(3_000);
    await page.goto(`${base}/${REPO}/issues/${String(goal)}`);
    await text.fill("Count the ones held at the door too.");
    await rows.nth(i).waitFor();
    check(
      "each that has it as its goal reads it",
      (await flat()).includes(login) && !(await unheard.isVisible()),
      await flat(),
    );
    if (i !== 1) await four(`its-goal-${String(i + 1)}`);
    // On a phone, how far the lines push Comment from the words: a keyboard leaves about 410 of its 844.
    await page.setViewportSize({ width: 390, height: 410 });
    await text.evaluate("el => el.scrollIntoView({ block: 'start' })");
    const [box, press] = await Promise.all([
      text.boundingBox(),
      page
        .locator(".composer")
        .getByRole("button", { name: "Comment", exact: true })
        .boundingBox(),
    ]);
    const from = (press?.y ?? 0) + (press?.height ?? 0) - (box?.y ?? 0);
    console.log(
      `${String(i + 1)} agents: the button ends ${String(from)} px below the box's top`,
    );
    await shot(`keyboard-${String(i + 1)}`);
    await page.setViewportSize({ width: 390, height: 844 });
  }
}
