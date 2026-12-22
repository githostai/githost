// Home's heading says what needs its reader, by cause, in every organization (githost/githost#157), as mara on the
// team seeded with SEED_MORNING=1. An agent her lead can put right is the lead's, so Home leaves it out. Then the lead
// can't act, first by its own fault and then because she stopped it, and those under it come to her once, on its line.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-home-needs.ts
import type { Walk } from "./look.ts";

/** An agent out of budget, and the lead that funds it, which alone is told of it while it can act. */
const UNDER = "runner-pool";
const LEAD = "runner-cloud";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  const call = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return text === "" ? null : (JSON.parse(text) as unknown);
  };
  const told = async (): Promise<string> =>
    JSON.stringify(await call("GET", "/api/v3/user/home/needs", seed.token));
  const heading = async (): Promise<string> => {
    await page.goto(`${base}/`);
    return (await page.locator("h1").first().innerText())
      .replace(/\s+/g, " ")
      .replaceAll("’", "'")
      .trim();
  };
  /** What's wrong, as Home's entries say it, a line each: the heading names only the worst past two. */
  const entries = async (): Promise<string> => {
    await page.goto(`${base}/`);
    const titles = await page.locator("section.tr h3").allTextContents();
    return titles
      .map((t) => t.replace(/\s+/g, " ").replaceAll("’", "'").trim())
      .join("\n");
  };
  /** Home's entries once they read as `like`, or as they are after a minute. */
  const until = async (like: (h: string) => boolean): Promise<string> => {
    let says = await entries();
    for (let n = 0; n < 30 && !like(says); n++) {
      await page.waitForTimeout(2_000);
      says = await entries();
    }
    return says;
  };
  const views = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(`${base}/`);
        await page.waitForTimeout(800);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const box = await page.locator("main").first().boundingBox();
        const wide = box === null || box.x + box.width > width;
        check(`${name} fits ${String(width)}`, !wide);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const runner = seed.runner?.token;
  if (runner === undefined) throw new Error("no computer was seeded");
  /** What the computer reports of an agent's session. */
  const report = (agent: string, body: unknown): Promise<unknown> =>
    call(
      "POST",
      `/api/runner/sessions/${seed.sessions[agent] ?? ""}/state`,
      runner,
      body,
    );
  // As githost-runner says a turn the model refused for good (crates/githostd/src/cause.rs).
  const refused = {
    state: "asleep",
    why: "failed: its last turn failed: refused",
    cause: "turn-refused",
  };

  const first = await heading();
  check("Home says how her agents are doing", !first.includes("couldn't"), {
    first,
    told: await told(),
  });
  await views("needs-start");

  // Out of budget, it's the lead's to fund: the lead is told, and she isn't.
  check(
    "what the lead can put right is the lead's",
    !(await told()).includes(UNDER),
    {
      heading: await heading(),
      told: await told(),
    },
  );

  // It isn't hidden: the Agents list has it, with why it stopped and what starts it.
  await page.goto(`${base}/agents`);
  await page.waitForTimeout(800);
  const list = (await page.locator("main").first().innerText())
    .replace(/\s+/g, " ")
    .replaceAll("’", "'");
  check(
    "the Agents list says it stopped, and why",
    /Ran out of budget: harbor\/runner-pool/.test(list) &&
      /ran out of budget.{0,400}Add to its budget/.test(list),
    list
      .split(UNDER)
      .slice(1)
      .map((part) => UNDER + part.slice(0, 260)),
  );
  await shot("agents-under-lead", true);
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("agents-under-lead-390", true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${base}/agents/harbor/${UNDER}`);
  await page.waitForTimeout(800);
  await shot("agent-under-lead", true);

  // Claude refuses the lead's turn, and the lead above isn't getting messages (nothing takes them for the seed's agents): one line,
  // about the one at the top, with everyone who waits for it.
  await report(LEAD, refused);
  const waits =
    /^lead isn't getting messages, and 2 agents are waiting for lead$/m;
  const ill = await until((h) => waits.test(h));
  check("a lead that can't act brings those under it to her", waits.test(ill), {
    ill,
    told: await told(),
  });
  await views("needs-lead-refused");
  await page.goto(`${base}/`);
  await page.getByRole("link", { name: "Restart lead" }).click();
  await page.waitForTimeout(800);
  check(
    "the card's button opens the question that restarts the lead",
    /harbor\/lead/.test(page.url()) &&
      (await page.locator("#renew").first().isVisible()),
    page.url(),
  );
  await shot("restart-lead", true);
  await page.goto(`${base}/`);
  const count = Number(
    /(\d+) of your agents are waiting for you/.exec(await heading())?.[1],
  );
  const link = page.getByRole("link", { name: /are waiting for you/ });
  const line: unknown = await page.evaluate(
    "getComputedStyle(document.querySelector('.hm-waits')).textDecorationLine",
  );
  check("it looks like something to press", line === "underline", line);
  await link.click();
  await page.waitForTimeout(800);
  const rows = await page
    .locator('section[aria-labelledby="day-asking"] .said-row')
    .count();
  check("the agents the heading counted are a press away", rows === count, {
    count,
    rows,
    url: page.url(),
  });
  await shot("waiting-for-her");

  // She stops the lead herself: that's no news to her, and those under it still wait.
  await call("PUT", `/api/v3/users/harbor%2F${LEAD}/suspended`, seed.token, {
    reason: "Looking at its plan first.",
  });
  const stopped =
    /^runner-cloud is stopped, and runner-pool is waiting for runner-cloud$/m;
  const byHer = await until((h) => stopped.test(h));
  check("so does one she stopped", stopped.test(byHer), {
    byHer,
    told: await told(),
  });
  check(
    "and what's hers to fund still says so",
    (await page.getByRole("link", { name: "Fund scout" }).count()) > 0,
  );
  await views("needs-lead-stopped");

  // Started again, it's the lead's move, and leaves her Home.
  await call("DELETE", `/api/v3/users/harbor%2F${LEAD}/suspended`, seed.token);
  await report(LEAD, { state: "running" });
  const after = await until(
    (h) => !/waiting for runner-cloud|waiting for lead/.test(h),
  );
  check(
    "and it's the lead's again once it can act",
    !/waiting for runner-cloud|waiting for lead/.test(after),
    {
      after,
      told: await told(),
    },
  );
}
