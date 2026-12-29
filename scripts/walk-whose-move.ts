// Two agents ended their turns with their goals not done. Mara set one's goal and another agent set the other's: does
// either need her? Its page says whose move it is, and so does the list of agents (githost/githost#1155).
//
//   SEED_MORNING=1 SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-whose-move.ts
//
// With NEWCOMER=<folder>, START=/agents and LOOK_PHONE=1, somebody new gets the window (scripts/newcomer.ts).
import type { Locator } from "playwright-core";
import type { Walk } from "./look.ts";
import newcomer from "./newcomer.ts";
import { hear, sessionToken, tool, turn, type Team } from "./play-agent.ts";

const NEWCOMER = process.env["NEWCOMER"] !== undefined;
export const minutes = NEWCOMER ? 90 : 10;
/** Mara set this one's goal, and its lead set the other's. Neither has asked her anything: that would be hers to answer, whoever set the goal. */
const HERS = "tide-tables";
const LEAD = "platform-head";
const ITS = "floor-queue";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const goal = async (
    name: string,
    token: string,
    sentence: string,
  ): Promise<void> => {
    const r = await fetch(`${base}/api/v3/users/harbor/${name}/goal`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sentence }),
    });
    check(`${name} has a goal`, r.ok, r.ok ? r.status : await r.text());
  };
  await goal(HERS, seed.token, "The boats page has a picture of each boat");
  await goal(
    ITS,
    await sessionToken(team, LEAD),
    "The queue empties by itself after a restart",
  );
  for (const [name, text] of [
    [HERS, "Three of the five boats have a picture now."],
    [ITS, "It empties after one restart. After two in a row it doesn't yet."],
  ] as const) {
    const token = await sessionToken(team, name);
    await hear(team, token);
    await turn(team, token, name, "working");
    await tool(team, token, "status", { text });
    // Its plugin sends it on once. Then it rests, with nothing it waits on.
    const { goal: its, waiting } = await turn(team, token, name, "over");
    check(
      `${name} waits for nothing`,
      Array.isArray(waiting) && waiting.length === 0,
      waiting,
    );
    const version: unknown =
      typeof its === "object" && its !== null
        ? Reflect.get(its, "version")
        : undefined;
    await tool(team, token, "turn_rest", { version, as: "idle", on: [] });
    await hear(team, token);
  }
  await page.waitForTimeout(3_000);
  const need = async (name: string): Promise<string> => {
    await page.goto(`${base}/agents/harbor/${name}`);
    const line = page.locator(".ah-need", { hasText: "goes on" });
    await line.waitFor().catch(async (e: unknown) => {
      const r = await fetch(`${base}/api/v3/users/harbor/${name}/goal`, {
        headers: { authorization: `Bearer ${seed.token}` },
      });
      const shown = await page.locator("#ah-state").innerText();
      await page.reload();
      const anew = await page.locator("#ah-state").innerText();
      check(
        `${name} says that it stopped`,
        false,
        `${shown}; loaded again: ${anew}; ${await r.text()}`,
      );
      throw e;
    });
    return (await line.innerText()).replace(/\s+/g, " ").trim();
  };
  const hers = await need(HERS);
  check(
    "the one whose goal is hers goes on when she writes to it",
    hers === "It goes on when you write to it.",
    hers,
  );
  const pictures = async (name: string, of?: Locator): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await of?.scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };
  if (!NEWCOMER) await pictures("hers");
  const its = await need(ITS);
  check(
    "the other is its lead's to see to, who knows",
    its ===
      `It left off. It's ${LEAD}'s move: ${LEAD} set its goal, and was told that it stopped. It goes on once somebody writes to it.`,
    its,
  );
  if (NEWCOMER) {
    await newcomer(w);
    return;
  }
  await pictures("its");
  // Its lead has a goal of Mara's too, and stops while the agent under it is back at work: it hasn't left off (githost#1164).
  await goal(LEAD, seed.token, "The queues survive a restart");
  const lead = await sessionToken(team, LEAD);
  await hear(team, lead);
  await turn(team, lead, LEAD, "working");
  await tool(team, lead, "status", {
    text: "The queue's restart is with floor-queue. The rest is on main.",
  });
  const { goal: led } = await turn(team, lead, LEAD, "over");
  const ledAt: unknown =
    typeof led === "object" && led !== null
      ? Reflect.get(led, "version")
      : undefined;
  await tool(team, lead, "turn_rest", {
    version: ledAt,
    as: "idle",
    on: [],
  });
  await hear(team, lead);
  await turn(team, await sessionToken(team, ITS), ITS, "working");
  await page.waitForTimeout(3_000);
  await page.goto(`${base}/agents/harbor/${LEAD}`);
  const above = (await page.locator(".ah-need").allInnerTexts())
    .join(" ")
    .replace(/\s+/g, " ");
  check(
    "a lead whose agents work hasn't left off",
    above.includes(
      "Agents it started are at work. It goes on when one of them writes to it, or when you do.",
    ) && !above.includes("left off"),
    above,
  );
  await pictures("lead");
  // The list knows it too, and asks nothing of her for it (githost#1130).
  const leads = page.locator(`[data-agent="harbor/${LEAD}"]`);
  let list = "";
  for (
    let i = 0;
    i < 15 && !list.includes("while agents it started work");
    i++
  ) {
    await page.goto(`${base}/agents`);
    list = (await leads.first().innerText()).replace(/\s+/g, " ");
    if (!list.includes("while agents it started work"))
      await page.waitForTimeout(5_000);
  }
  check(
    "the list says that its agents work, with nothing for her to do",
    /It stopped for now [^.]{1,30}, while agents it started work\./.test(
      list,
    ) && !list.includes("when you write to it"),
    list,
  );
  const alone = await page
    .locator(`[data-agent="harbor/${HERS}"]`)
    .first()
    .innerText();
  check(
    "the list says of one with nobody under it that it waits for her",
    alone.includes("Waiting for you") &&
      alone.includes("with its goal still open"),
    alone,
  );
  await pictures("lead-in-list", leads.first());
  await turn(team, await sessionToken(team, ITS), ITS, "over");
  // The list hears of a rest once it has lasted 45 seconds. Its page said so from the start.
  const row = page.locator(`[data-agent="harbor/${ITS}"]`);
  for (let i = 0; i < 15; i++) {
    await page.goto(`${base}/agents`);
    if ((await row.getByText("with its goal still open").count()) > 0) break;
    await page.waitForTimeout(5_000);
  }
  await row.scrollIntoViewIfNeeded();
  const said = (await row.innerText()).replace(/\s+/g, " ");
  check(
    "the list says so too",
    said.includes(`${LEAD} set the goal, and was told that it stopped.`),
    said,
  );
  await shot("list-390-dark");
}
