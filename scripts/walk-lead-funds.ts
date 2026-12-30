// A lead gives its own helper more money with the `fund` tool (githost#1185), on a served githost: the helper had spent its
// budget and simply fallen asleep, with nothing left that would wake it, and it goes on. Only made-up people and work; no
// model runs.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-lead-funds.ts
import { turnId } from "../packages/lib/test/turn-id.ts";
import type { Walk } from "./look.ts";
import { hear, tool, turn } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

export const minutes = 8;

const LEAD = "tide-lead";
const HELPER = "tide-hand";

export default async function walk({
  page,
  base,
  seed,
  check,
}: Walk): Promise<void> {
  const callAs =
    (token: string) =>
    async (
      method: string,
      path: string,
      body?: unknown,
    ): Promise<{ status: number; body: unknown }> => {
      const r = await fetch(`${base}/api/v3${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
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
  const call = callAs(seed.session);
  const computer = await playComputer(
    { base, api: call, check },
    "mara",
    "tide-desk",
    3,
  );
  const { team } = computer;
  const budget = async (): Promise<string> =>
    JSON.stringify((await call("GET", `/users/mara%2F${HELPER}/budget`)).body);
  try {
    const one = await call("POST", "/user/agents", {
      name: LEAD,
      budget_usd: 50,
      may_start: true,
    });
    check("a lead has $50", one.status === 201, one);
    const lead = await computer.start(LEAD);
    const two = await callAs(lead)("POST", "/user/agents", {
      name: HELPER,
      budget_usd: 1,
    });
    check("it makes a helper with $1", two.status === 201, two);
    const helper = await computer.start(HELPER);
    await hear(team, helper);
    await turn(team, helper, HELPER, "working");
    await tool(team, helper, "report_usage", {
      session: team.sessions[HELPER],
      turns: [
        {
          turn: turnId(`${HELPER}-spends`),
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
    await hear(team, helper);
    await turn(team, helper, HELPER, "over");
    await computer.sleep(HELPER);
    await page.waitForTimeout(70_000);
    const jobs = computer.told(HELPER).length;
    check("nothing has tried to wake it", jobs === 1, computer.told(HELPER));
    const spent = await budget();
    check("it spent it all", /"exhausted_at":"/.test(spent), spent);

    const since = Date.now();
    await tool(team, lead, "fund", { agent: `mara/${HELPER}`, amount_usd: 5 });
    while (computer.told(HELPER).length === jobs && Date.now() - since < 60_000)
      await page.waitForTimeout(500);
    const told = computer.told(HELPER).slice(jobs);
    check("given more by its lead, it's woken", told[0] === "wake", {
      told,
      ms: Date.now() - since,
    });
    const now = await budget();
    check("and has money to go on", now.includes('"exhausted":false'), now);
  } finally {
    await computer.remove();
  }
}
