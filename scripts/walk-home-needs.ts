// Home's heading says what needs its reader, by cause, in every organization (githost/githost#157), as mara on the
// team seeded with SEED_MORNING=1. An agent her lead can put right is the lead's, so Home leaves it out. Then the lead
// can't act, first by its own fault and then because she stopped it, and those under it come to her once, on its line.
// Last, a lead of hers stops with its goal not done, until she writes to it (githost/githost#834), and asks her something with only its token.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-home-needs.ts
import type { Walk } from "./look.ts";

/** An agent out of budget, and the lead that funds it, which alone is told of it while it can act. */
const UNDER = "runner-pool";
const LEAD = "runner-cloud";
/** A lead of hers that stops with its goal not done. */
const QUIET = "tide-lead";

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
  /** What's wrong, as Home's entries say it, a line each: with several, the heading only counts them. */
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
    // The row that offers it is runner-pool's: its lead's words about its budget are quoted between the two.
    /Out of budget, \d+ \w+ ago.{0,400}runner-pool is out of budget.{0,100}Add to its budget/.test(
      list,
    ),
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

  // Claude refuses the lead's turn: whoever waits for it comes to her at once, on its line. That it stopped is its own
  // lead's to put right for an hour (needs-ops.ts), so nothing says that it did.
  const top = "lead";
  let down: readonly string[] = [LEAD];
  // Said again and again: the computer the scene plays says every minute that all of its sessions run.
  const holds = setInterval(() => {
    for (const agent of down) report(agent, refused).catch(() => undefined);
  }, 2_000);
  await report(LEAD, refused);
  const under = /, and runner-pool is waiting for runner-cloud$/m;
  const below = await until((h) => under.test(h));
  check(
    "a lead that can't act brings those under it to her",
    under.test(below),
    {
      below,
      told: await told(),
    },
  );
  // Then the lead at the top, which answers to nobody but her: its own line, with whoever waits for it.
  down = [LEAD, top];
  await report(top, refused);
  const waits = /, and (runner-cloud is|\d+ agents are) waiting for lead$/m;
  const ill = await until((h) => waits.test(h));
  check(
    "and so does the one at the top, with who waits for it",
    waits.test(ill),
    {
      ill,
      told: await told(),
    },
  );
  await views("needs-lead-refused");
  await page.goto(`${base}/`);
  await page.getByRole("link", { name: "Wake lead" }).click();
  const wake = page.getByRole("button", { name: "Wake", exact: true });
  await wake.waitFor();
  check(
    "the card's button opens the lead's page, where Wake is",
    page.url().endsWith("/agents/harbor/lead"),
    page.url(),
  );
  await shot("wake-lead", true);
  clearInterval(holds);
  down = [];
  await report(top, { state: "running" });
  await report(LEAD, { state: "running" });
  await page.goto(`${base}/`);
  const count = Number(
    /(\d+) things are waiting for you/.exec(await heading())?.[1],
  );
  // Under an open list of what she asked for, what's gone wrong is screens away (githost#1130).
  const size = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("details.yr > summary").click();
  await page.getByRole("link", { name: /gone wrong/ }).click();
  const wrong = await page.locator(".tr h3").first().boundingBox();
  check(
    "what's gone wrong is a press away on a phone, the list open",
    wrong !== null && wrong.y >= 0 && wrong.y < 300,
    wrong,
  );
  await shot("wrong-from-line-390");
  if (size !== null) await page.setViewportSize(size);
  const link = page.getByRole("link", { name: /are waiting for you/ });
  const line: unknown = await page.evaluate(
    "getComputedStyle(document.querySelector('.hm-waits')).textDecorationLine",
  );
  check("it looks like something to press", line === "underline", line);
  await link.click();
  const rows =
    (await page.locator(".wt-row").count()) +
    (await page.locator(".wt-also a").count());
  check("it leads to as many as it counted", rows === count && count > 0, {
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

  // A lead of hers ends its turn with its goal not done and nothing it waits on, as githost's plugin says it does.
  const made = await call("POST", "/api/v3/orgs/harbor/agents", seed.token, {
    name: QUIET,
    display_name: "Tide lead",
    repositories: ["harbor/host"],
    role: "write",
  });
  const token: unknown =
    typeof made === "object" && made !== null
      ? Reflect.get(made, "token")
      : undefined;
  if (typeof token !== "string") throw new Error(`${QUIET} has no token`);
  const goalOf = `/api/v3/users/harbor%2F${QUIET}/goal`;
  const goal = (sentence: string): Promise<unknown> =>
    call("PUT", goalOf, seed.token, { sentence });
  /** A tool of githost's MCP, as an agent calls it. */
  const tool = async (as: string, name: string, args: unknown) => {
    const r = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${as}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const text = await r.text();
    if (!r.ok || text.includes('"isError":true') || text.includes('"error":'))
      throw new Error(`${name}: ${String(r.status)} ${text.slice(0, 300)}`);
  };
  /** Its turn ends, and it rests as `as` says. */
  const rests = async (as: "idle" | "waiting", on?: string): Promise<void> => {
    const set = await call("GET", goalOf, token);
    const now: unknown =
      typeof set === "object" && set !== null
        ? Reflect.get(set, "goal")
        : undefined;
    const version: unknown =
      typeof now === "object" && now !== null
        ? Reflect.get(now, "version")
        : undefined;
    await tool(token, "turn_rest", {
      version,
      as,
      ...(on === undefined ? {} : { on: [on] }),
    });
  };
  // In Waiting for you: at rest, it has one among her agents.
  const row = page.locator('.wt-row[data-live-key="harbor/tide-lead"]');
  const says =
    /It stopped with what you asked for still open: .*, and waits for your Done or Not yet\./;
  /** Its row in what waits for her, once it reads as `like`, or as it is after a minute; "" for none. */
  const rowOnce = async (like: (r: string) => boolean): Promise<string> => {
    let said = "";
    for (let n = 0; n < 30; n++) {
      await page.goto(`${base}/`);
      said =
        (await row.count()) === 0
          ? ""
          : (await row.first().innerText()).replace(/\s+/g, " ");
      if (like(said)) break;
      await page.waitForTimeout(2_000);
    }
    return said;
  };
  await goal("The tide tables are right for every harbor we list.");
  await tool(token, "status", {
    text: "All 14 tables match the harbor masters' own now. Five were an hour off.",
  });
  await rests("idle");
  const quiet = await rowOnce((r) => says.test(r));
  check("a lead that stopped with its goal open is said", says.test(quiet), {
    quiet,
    told: await told(),
  });
  check(
    "with the last thing it said",
    quiet.includes("The last thing it said: All 14 tables match"),
    quiet,
  );
  check(
    "and not among what's gone wrong",
    !(await entries()).includes("tide-lead"),
    await entries(),
  );
  await views("needs-lead-idle");

  // She writes to it from there, and has answered: it goes, and isn't said again until it has worked and stopped anew.
  await page.goto(`${base}/`);
  await row.getByRole("link", { name: "Answer tide-lead" }).click();
  check(
    "it leads to its goal, with Done and Not yet",
    /Done[\s\S]*Not yet/.test(await page.locator("#goal").innerText()),
    await page.locator("#goal").innerText(),
  );
  await page.locator("#write-text").fill("Please do the northern ones first.");
  await shot("write-to-idle-lead");
  await page.getByRole("button", { name: "Send" }).click();
  await page.waitForTimeout(800);
  const answered = await rowOnce((r) => !says.test(r));
  check("once she writes to it, it's gone", !says.test(answered), {
    answered,
    told: await told(),
  });
  await rests("idle");
  await page.waitForTimeout(6_000);
  await page.goto(`${base}/`);
  check("and stays gone", (await row.count()) === 0, await told());
  await rests("waiting", "check");
  await rests("idle");
  const again = await rowOnce((r) => says.test(r));
  check("it's said again once it has worked and stopped", says.test(again), {
    again,
    told: await told(),
  });
  await goal("The tide tables are right for the northern harbors.");
  const changed = await rowOnce((r) => !says.test(r));
  check("a changed goal answers it too", !says.test(changed), await told());
  await rests("waiting", "check");
  await rests("idle");
  const silent = await rowOnce((r) => says.test(r));
  check(
    "one that has said nothing since she asked says that",
    silent.includes("No new status since you asked."),
    silent,
  );
  await views("needs-lead-silent");

  // The same agent asks her something with only its token, no session of its own: its row says so, with the question.
  const issue = await call(
    "POST",
    "/api/v3/repos/harbor/host/issues",
    seed.token,
    { title: "Feet or meters in the tide tables" },
  );
  const number: unknown =
    typeof issue === "object" && issue !== null
      ? Reflect.get(issue, "number")
      : undefined;
  await tool(token, "comment", {
    repo: "harbor/host",
    number,
    markdown: "@mara Should the tables use feet or meters? I recommend meters.",
    asks: true,
  });
  let asks = "";
  for (let n = 0; n < 20 && !asks.includes("I recommend meters"); n++) {
    await page.waitForTimeout(1_500);
    await page.goto(`${base}/`);
    asks = ((await row.allInnerTexts())[0] ?? "").replace(/\s+/g, " ");
  }
  check(
    "an agent with only a token that asked says so on its row",
    /“Should the tables use feet or meters\? I recommend meters\.” On Feet or meters in the tide tables in harbor\/host\./.test(
      asks,
    ) && !asks.includes("hasn't said anything"),
    asks,
  );
  // Whoever the heading counts is on the list: with a row there, or named after them where another agent started it.
  const inAll = Number(
    /(\d+) (?:of your agents|things) are waiting for you/.exec(
      await heading(),
    )?.[1],
  );
  const rowsAtHome = await page.locator(".wt-row .wt-name").allTextContents();
  const marked = rowsAtHome.length;
  const also = await page.locator(".wt-also a").allTextContents();
  check(
    "everyone the heading counts as waiting is on the list",
    marked + also.length === inAll,
    { inAll, marked, also },
  );
  await views("needs-question");
  await page.goto(`${base}/`);
  await page.goto(`${base}/agents`);
  const there = (
    await page.locator('section[aria-labelledby="day-asking"]').innerText()
  ).replace(/\s+/g, " ");
  check(
    "the Agents list has that question too",
    /Feet or meters in the tide tables/.test(there),
    there,
  );
  await shot("everyone-waiting");
}
