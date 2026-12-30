// A lead with more agents than one answer of MCP's `agents` holds asks how they're doing, on a deployed githost as a test
// account (githost#1178): whoever waits for the lead is named first though its row is on the second page, revoked agents
// are left out and counted, and one that waits for the lead's person says whom, as that person's Home does at the same
// moment. No model runs: the agents' own calls are made here, and most of them never start.
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-many-under-lead-live.ts
//
// Everything it makes is named walk-many-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { hear, tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 9;

const TAG = `walk-many-${Date.now().toString(36).slice(-5)}`;
const LEAD = `${TAG}-lead`;
/** By name they come after all the others, so past the first page. */
const ASKS_LEAD = `${TAG}-zinnia`;
const ASKS_PERSON = `${TAG}-yarrow`;
const PAGE = 50;
const others = Array.from(
  { length: PAGE + 3 },
  (_, i) => `${TAG}-a${String(i + 1).padStart(2, "0")}`,
);
/** Revoked before anybody asks. */
const GONE = others.slice(0, 2);
const TO_LEAD = "Should the opening hours say noon or 12 PM?";
const TO_PERSON = "Which photo goes at the top of the front page?";

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

/** `act` on each of `all`, a few at once. */
async function each(
  all: readonly string[],
  act: (name: string) => Promise<void>,
): Promise<void> {
  const left = [...all];
  await Promise.all(
    Array.from({ length: 5 }, async () => {
      for (let n = left.shift(); n !== undefined; n = left.shift())
        await act(n);
    }),
  );
}

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, api, step, check, shot } = w;
  page.setDefaultTimeout(45_000);
  const must = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await api(method, path, body);
    if (r.status >= 300)
      throw new Error(`${method} ${path}: ${String(r.status)}`);
    return r.body;
  };
  const me = String(field(await must("GET", "/user"), "login"));
  const agents: string[] = [];
  let computer: PlayedComputer | undefined;
  let made = false;
  try {
    step(`a lead with ${String(others.length + 2)} agents under it`);
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    const makes = { repositories: [`${me}/${TAG}`], role: "write" };
    const lead = String(
      field(
        await must("POST", "/user/agents", { name: LEAD, ...makes }),
        "token",
      ),
    );
    agents.push(LEAD);
    await each([...others, ASKS_LEAD, ASKS_PERSON], async (name) => {
      const r = await fetch(`${base}/api/v3/user/agents`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${lead}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name, ...makes, token: false }),
      });
      if (!r.ok) throw new Error(`making an agent: ${String(r.status)}`);
      agents.push(name);
    });
    await each(GONE, async (name) => {
      await must("POST", `/agents/${me}/${name}/revoke`);
    });

    step("one asks the lead, and one asks the lead's person");
    computer = await playComputer(w, me, `${TAG}-desk`, 4);
    const { team, start } = computer;
    const asLead = await start(LEAD);
    for (const [name, to, text] of [
      [ASKS_LEAD, `${me}/${LEAD}`, TO_LEAD],
      [ASKS_PERSON, me, TO_PERSON],
    ] as const) {
      const token = await start(name);
      await hear(team, token);
      await turn(team, token, name, "working");
      await tool(team, token, "send", { to, text, asks: true });
      await turn(team, token, name, "over");
    }

    step("the lead asks how its agents are doing");
    let first: Record<string, unknown> = {};
    const told = (): string => String(first.says);
    for (let i = 0; i < 12 && !told().includes(ASKS_LEAD); i++) {
      if (i > 0) await page.waitForTimeout(5_000);
      first = await tool(team, asLead, "agents", {});
    }
    const rows = list(first.agents).map((a) => String(field(a, "login")));
    check(
      "whoever waits for it is named, though its row is on another page",
      told().includes(`1 is waiting for you. ${me}/${ASKS_LEAD} `) &&
        !rows.includes(`${me}/${ASKS_LEAD}`),
      told(),
    );
    check(
      "and stands under `elsewhere`",
      list(first.elsewhere).some(
        (e) => field(e, "login") === `${me}/${ASKS_LEAD}`,
      ),
      first.elsewhere,
    );
    check(`a page has ${String(PAGE)}`, rows.length === PAGE, rows.length);
    check(
      "revoked ones are left out, and counted",
      told().includes("2 revoked ones are left out") &&
        !GONE.some((n) => rows.includes(`${me}/${n}`)),
      told(),
    );
    const second = await tool(team, asLead, "agents", { after: first.next });
    const row = list(second.agents).find(
      (a) => field(a, "login") === `${me}/${ASKS_PERSON}`,
    );
    const stands = String(field(field(row, "stands"), "says"));
    check(
      "the one that waits for the person says whom",
      stands.includes(me) &&
        field(field(row, "stands"), "waits_for_you") === false,
      stands,
    );

    step("the person's Home, at the same moment");
    await page.setViewportSize({ width: 390, height: 844 });
    const asked = Date.now();
    let home = "";
    for (let i = 0; i < 18 && !home.includes(TO_PERSON); i++) {
      if (i > 0) await page.waitForTimeout(5_000);
      await page.goto(`${base}/`);
      home = flat(await page.locator("main").innerText());
    }
    const late = Math.round((Date.now() - asked) / 1_000);
    check(
      `it has the one that waits for the person, with its question (${String(late)} s after the lead's answer)`,
      home.includes(ASKS_PERSON) && home.includes(TO_PERSON),
      home.slice(0, 900),
    );
    check(
      "and doesn't ask the person for the lead's answer",
      !home.includes(TO_LEAD),
      home.slice(0, 900),
    );
    await shot("home-390");

    step("the lead's own page");
    await page.goto(`${base}/agents/${me}/${LEAD}`);
    const own = flat(await page.locator("main").innerText());
    check(
      "it names the one below that waits for the reader, and not the one that waits for the lead",
      own.includes(`${ASKS_PERSON} Waiting for you`) &&
        !own.includes(`${ASKS_LEAD} Waiting for you`),
      own.slice(0, 1_500),
    );
    await shot("lead-390");
  } finally {
    step("takes away what was made");
    let left = 0;
    await each(agents, async (name) => {
      const r = await api("POST", `/users/${me}/${name}/retire`);
      if (r.status >= 300) left++;
    });
    check(`all ${String(agents.length)} agents are retired`, left === 0, left);
    if (made)
      check(
        "the repository is deleted",
        (await api("DELETE", `/repos/${me}/${TAG}`)).status < 300,
      );
    await computer?.remove();
  }
}
