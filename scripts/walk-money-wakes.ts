// An agent spends its budget and falls asleep, and its person gives it more on the Start form with nothing else changed
// (githost#1185), on a served githost: it goes on. Only made-up people and work; no model runs.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-money-wakes.ts
import { turnId } from "../packages/lib/test/turn-id.ts";
import type { Walk } from "./look.ts";
import { hear, tool, turn } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

export const minutes = 8;

const NAME = "tide-clerk";
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

export default async function walk({
  page,
  base,
  seed,
  check,
  shot,
}: Walk): Promise<void> {
  const call = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.session}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    return {
      status: r.status,
      body: text === "" ? undefined : (JSON.parse(text) as unknown),
    };
  };
  const newest = async (): Promise<unknown> => {
    const { body } = await call("GET", `/users/mara%2F${NAME}/sessions`);
    const all: unknown = Reflect.get(Object(body), "sessions");
    return Array.isArray(all) ? (all as readonly unknown[])[0] : undefined;
  };
  const computer = await playComputer(
    { base, api: call, check },
    "mara",
    "tide-desk",
    2,
  );
  try {
    const made = await call("POST", "/user/agents", {
      name: NAME,
      budget_usd: 1,
    });
    check("an agent has $1", made.status === 201, made.status);
    const token = await computer.start(NAME);
    // No goal: with one open, githost asks a resting agent about it a minute later, which wakes it too.
    await hear(computer.team, token);
    await turn(computer.team, token, NAME, "working");
    await tool(computer.team, token, "report_usage", {
      session: computer.team.sessions[NAME],
      turns: [
        {
          turn: turnId(`${NAME}-spends`),
          state: "working",
          at: new Date().toISOString(),
          usage: [
            {
              model: "claude-opus-5-6",
              input_tokens: 0,
              output_tokens: 80_000,
            },
          ],
        },
      ],
    });
    // It hears that its budget is spent before it sleeps, so that no wake for that is left to be tried again.
    await page.waitForTimeout(8_000);
    await hear(computer.team, token);
    await turn(computer.team, token, NAME, "over");
    await computer.sleep(NAME);
    await page.waitForTimeout(70_000);
    check("nothing has tried to wake it", computer.told(NAME).length === 1);
    const agent = await call("GET", `/users/mara%2F${NAME}/budget`);
    const before = await newest();
    check(
      "it spent it all and sleeps",
      Reflect.get(Object(before), "state") === "asleep" &&
        /"exhausted_at":"/.test(JSON.stringify(agent.body)),
      { budget: agent.body, session: before },
    );

    await page.goto(`${base}/agents/mara/${NAME}?tab=sessions&start=1`, {
      waitUntil: "domcontentloaded",
    });
    const amount = page.locator("#start-amount");
    await amount.waitFor();
    await page.waitForTimeout(2_000);
    await amount.fill("20");
    await shot("form");
    const jobs = computer.told(NAME).length;
    const since = Date.now();
    await page.locator("[data-sf-go]").click({ noWaitAfter: true });
    while (computer.told(NAME).length === jobs && Date.now() - since < 60_000)
      await page.waitForTimeout(500);
    const told = computer.told(NAME).slice(jobs);
    check("given more on the form, it goes on", told.length > 0, {
      told,
      ms: Date.now() - since,
    });
    await page.waitForTimeout(3_000);
    await shot("after");
    const said = (
      await page.locator('[role="status"], [role="alert"]').allInnerTexts()
    )
      .map(flat)
      .filter((t) => t !== "");
    console.log(`THE PAGE SAID: ${said.join(" | ")}`);
    check(
      "and the page doesn't say that it didn't start",
      !said.some((t) => t.includes("didn't start")),
      said,
    );
  } finally {
    await computer.remove();
  }
}
