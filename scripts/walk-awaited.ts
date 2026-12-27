// An agent that waits for another says how that one is (githost#1148): at work, resting, or stopped, on its own page. Both
// are played, and no model runs.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-awaited.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, turn, type Team } from "./play-agent.ts";

export const minutes = 15;
const WAITS = "tide-tables";
/** Another that waits for it too, whose own lead leads neither of them. */
const TOO = "agent-page";
const LEAD = "design-chief";
/** One with no question of its own open: the seed's architect waits for an answer too. */
const OTHER = "floor-queue";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const put = async (what: string, method: string, body: object) => {
    const r = await fetch(`${base}/api/v3/users/harbor/${what}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    check(`${method} ${what}`, r.ok, r.status);
  };
  const line = page.locator(".resting");
  /** What its page says it waits for, once that says `words`: word of the other reaches its home a moment later. */
  const says = async (
    words: string,
    tries = 20,
    of = WAITS,
  ): Promise<string> => {
    let said = "";
    for (let i = 0; i < tries; i++) {
      await page.goto(`${base}/agents/harbor/${of}`);
      said =
        (await line.count()) === 0
          ? ""
          : (await line.first().innerText()).replace(/\s+/g, " ");
      if (said.includes(words)) break;
      await page.waitForTimeout(1_000);
    }
    return said;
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
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };

  const mine = await sessionToken(team, WAITS);
  const theirs = await sessionToken(team, OTHER);
  await put(`${WAITS}/goal`, "PUT", {
    sentence: "Put next year's tides on the page.",
  });
  await put(`${OTHER}/goal`, "PUT", { sentence: "Settle what a page holds." });
  await turn(team, theirs, OTHER, "working");
  await turn(team, mine, WAITS, "working");
  await tool(team, mine, "send", {
    to: `harbor/${OTHER}`,
    text: "One page for each month, or one for the year?",
    asks: true,
  });
  await turn(team, mine, WAITS, "over");

  const its = await sessionToken(team, TOO);
  await put(`${TOO}/goal`, "PUT", { sentence: "Settle the page's order." });
  await turn(team, its, TOO, "working");
  await tool(team, its, "send", {
    to: `harbor/${OTHER}`,
    text: "Do you still need the old order?",
    asks: true,
  });
  await turn(team, its, TOO, "over");

  const atWork = await says("is at work");
  check(
    "the one it waits for is at work, and it says so",
    atWork.startsWith(`Waiting for an answer from harbor/${OTHER}`) &&
      atWork.endsWith(` ${OTHER} is at work.`),
    atWork,
  );
  await four("at-work");

  await turn(team, theirs, OTHER, "over");
  // It's told as resting once it has been between turns for 45 s (RESTING_TOLD_MS).
  const rests = await says("has been resting", 90);
  check(
    "it rests, and for how long",
    / floor-queue has been resting for .+\.$/.test(rests),
    rests,
  );
  await four("rests");

  await put(`${OTHER}/suspended`, "PUT", { reason: "Trying something." });
  const stopped = await says("is stopped");
  check(
    "stopped, it says what it takes",
    stopped.endsWith(
      ` ${OTHER} is stopped, so this won't move until somebody starts it.`,
    ),
    stopped,
  );
  await four("stopped");

  // The other one's own lead may read it and not whom it waits for: the page says only what it said before.
  const toHer = await says(`${OTHER} is stopped`, 40, TOO);
  check(
    "to her, that one's page says it too",
    toHer.includes(`${OTHER} is stopped`),
    toHer,
  );
  const signed = await fetch(`${base}/signin`, {
    method: "POST",
    headers: { origin: base },
    body: new URLSearchParams({
      name: `harbor/${LEAD}`,
      token: seed.agents[`harbor/${LEAD}`] ?? "",
    }),
    redirect: "manual",
  });
  const session = /githost_session=([^;]+)/.exec(
    signed.headers.get("set-cookie") ?? "",
  )?.[1];
  check("its lead signs in", session !== undefined, signed.status);
  await w.context.addCookies([
    { name: "githost_session", value: session ?? "", url: base },
  ]);
  const toLead = await says(`from harbor/${OTHER}`, 40, TOO);
  check(
    "to a lead who may not read how the other stands, it says only whom it waits for",
    toLead.includes(`from harbor/${OTHER}`) &&
      !/floor-queue (?:is|has|isn't)|won't move/.test(toLead),
    toLead,
  );
  await four("to-its-lead");
}
