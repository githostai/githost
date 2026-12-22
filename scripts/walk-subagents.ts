// What an agent's subagents did, opened from the call that started each (githost/githost#612), as mara on the
// seeded team (scripts/look.ts --walk): one finished, with a subagent of its own; one still working, which
// finishes while she looks; and one cut off as its session stopped.
//
//   node scripts/look.ts --walk scripts/walk-subagents.ts
import { joinComputer } from "../tests/runner/join.ts";
import type { Walk } from "./look.ts";
import { stated } from "../tests/runner/stated.ts";

const plain = (t: string): string =>
  t.replace(/\s+/g, " ").replaceAll("’", "'").trim();

const T0 = Date.now() - 40 * 60_000;
const lines = (...of: object[]): string =>
  of.map((o) => JSON.stringify(o) + "\n").join("");
const at = (min: number): string => new Date(T0 + min * 60_000).toISOString();
const told = (min: number, content: string): object => ({
  type: "user",
  timestamp: at(min),
  message: { role: "user", content },
});
const said = (min: number, text: string): object => ({
  type: "assistant",
  timestamp: at(min),
  message: { role: "assistant", content: [{ type: "text", text }] },
});
const uses = (
  min: number,
  id: string,
  name: string,
  input: object,
  answer: string,
): object[] => [
  {
    type: "assistant",
    timestamp: at(min),
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id, name, input }],
    },
  },
  {
    type: "user",
    timestamp: at(min),
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content: answer }],
    },
  },
];
const LAUNCHED =
  "Async agent launched successfully. You will be told when it's done.";
const TIDES =
  "Find where the tide tables are read, and say which of them round the height. Look in the harbor service first.";
const QUAYS = "Check that every quay's depth has a unit beside it.";
const CHARTS = "Compare the charts' datum with the tables'.";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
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
        ...(typeof body === "object"
          ? { "content-type": "application/json" }
          : typeof body === "string"
            ? stated(body)
            : {}),
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return text === "" ? null : (JSON.parse(text) as unknown);
  };
  const field = (v: unknown, name: string): unknown =>
    Reflect.get(Object(v), name);

  const pier = await joinComputer(base, {
    session: seed.session,
    name: "pier",
    capacity: 1,
  });
  const computer = (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => call(method, `/api/runner${path}`, pier.token, body);
  const agent = "mara/tide-tables";
  await computer("POST", "/report", { sessions: [], folders: [] });
  await call("POST", "/api/v3/user/agents", seed.token, {
    name: "tide-tables",
  });
  const session = String(
    field(
      await call("POST", `/api/v3/users/${agent}/sessions`, seed.token, {
        runner: pier.id,
      }),
      "id",
    ),
  );
  let taken = false;
  for (let n = 0; n < 20 && !taken; n++) {
    const job = field(await computer("POST", "/jobs/take"), "job");
    taken = field(job, "session") === session;
    if (taken)
      await computer("POST", `/jobs/${String(field(job, "id"))}/ack`, {
        ok: true,
        native_id: crypto.randomUUID(),
        workdir: "/srv/harbor/agents",
      });
    else await page.waitForTimeout(500);
  }
  check("it runs", taken);
  await computer("POST", `/sessions/${session}/state`, { state: "running" });

  const conversation = lines(
    told(0, "The tide tables and the charts disagree by a hand. Find out why."),
    said(1, "I'll have three subagents look, one at each part."),
    ...uses(
      1,
      "toolu_tides",
      "Agent",
      {
        description: "Find where the tables are read",
        prompt: TIDES,
        subagent_type: "Explore",
      },
      LAUNCHED,
    ),
    ...uses(
      1,
      "toolu_quays",
      "Agent",
      { description: "Check the quays' depths", prompt: QUAYS },
      LAUNCHED,
    ),
    ...uses(
      1,
      "toolu_charts",
      "Agent",
      { description: "Compare the datums", prompt: CHARTS },
      LAUNCHED,
    ),
    said(
      9,
      "The tables are rounded as they're read. I'm waiting for the rest.",
    ),
  );
  await computer(
    "PUT",
    `/sessions/${session}/transcript?offset=0`,
    conversation,
  );
  const sends = (id: string, state: string, body: string): Promise<unknown> =>
    computer(
      "PUT",
      `/sessions/${session}/transcript/subagents/${id}?state=${state}`,
      body,
    );
  await sends(
    "toolu_tides",
    "finished",
    lines(
      told(1, TIDES),
      said(2, "The harbor service has two readers. I'll read both."),
      ...uses(
        3,
        "toolu_r1",
        "Bash",
        { command: "rg -n 'readTide' src" },
        "src/tides/table.ts:14\nsrc/tides/live.ts:31",
      ),
      ...uses(
        3,
        "toolu_r2",
        "Read",
        { file_path: "/srv/harbor/agents/src/tides/table.ts" },
        "export const readTide = (row: Row) => Math.round(row.height * 10) / 10;",
      ),
      ...uses(
        4,
        "toolu_past",
        "Agent",
        {
          description: "When the rounding came in",
          prompt: "Find the commit that added the rounding.",
        },
        LAUNCHED,
      ),
      { type: "githost", left_out: 2_400_000 },
      said(
        8,
        "`readTide` in **src/tides/table.ts** rounds to a tenth of a meter. `live.ts` doesn't. The rounding came in with the paper tables, which had room for one digit.",
      ),
    ),
  );
  await sends(
    "toolu_past",
    "finished",
    lines(
      told(4, "Find the commit that added the rounding."),
      said(5, "It came in with the paper tables, two years ago."),
    ),
  );

  const at_ = `/agents/${agent}/sessions/${session}`;
  await page.goto(base + at_);
  await page.locator(".tx-steps > details > summary").first().click();
  const words = plain(
    await page.locator(".tx-steps-words").first().innerText(),
  );
  check(
    "the steps say it started them",
    /^Started 3 subagents$/.test(words),
    words,
  );
  const step = (what: string) =>
    page.locator(".tx-step").filter({
      has: page.locator(":scope > details > summary", { hasText: what }),
    });
  const opened = async (what: string, until: RegExp): Promise<string> => {
    const s = step(what).last();
    await s.locator(":scope > details > summary").click();
    let text = "";
    for (let n = 0; n < 40 && !until.test(text); n++) {
      await page.waitForTimeout(250);
      text = plain(await s.innerText());
    }
    return text;
  };

  const tides = await opened("Find where the tables are read", /one digit/);
  check("it has what it was asked", tides.includes(TIDES), tides);
  check("and its last words", /one digit\.$/.test(tides), tides);
  check("and how much is left out", /2\.3 MB is left out/.test(tides), tides);
  check("and not the call's own words", !/Async agent/.test(tides), tides);
  await shot("finished");
  await step("Find where the tables are read")
    .last()
    .locator(".tx-steps > details > summary")
    .last()
    .click();
  const past = await opened("When the rounding came in", /two years ago/);
  check("its own subagent opens too", /two years ago/.test(past), past);
  await shot("within");

  // Its session's still at work, and nothing's known of any until it's opened.
  const waits = await page.locator(".tx-wait").allInnerTexts();
  check("none is said to have no answer yet", waits.length === 0, waits);
  const quays = await opened("Check the quays' depths", /still working/);
  check("one at work says so", /still working/.test(quays), quays);
  check(
    "and what it was asked, without Claude Code's notes to the agent",
    quays.includes("Asked to " + QUAYS) && !/Async agent|"prompt"/.test(quays),
    quays,
  );
  await shot("working");
  await sends(
    "toolu_quays",
    "cut-off",
    lines(
      told(1, QUAYS),
      said(2, "Reading the quays' records."),
      told(3, "[Request interrupted by user]"),
    ),
  );
  await computer("POST", `/sessions/${session}/state`, { state: "asleep" });
  await step("Check the quays' depths")
    .last()
    .locator(":scope > details > summary")
    .click();
  const cut = await opened("Check the quays' depths", /stopped before/);
  check(
    "one cut off says so, and what it did",
    /Reading the quays' records\. Its session stopped before it finished\.$/.test(
      cut,
    ),
    cut,
  );
  const none = await opened("Compare the datums", /isn't kept/);
  check(
    "one that never came says it isn't kept",
    /isn't kept/.test(none),
    none,
  );
  await shot("cut-off");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await shot("phone", true);
  const wide = await page.evaluate<number>(
    "document.documentElement.scrollWidth - innerWidth",
  );
  check("a phone shows it with nothing to the side", wide <= 0, wide);
}
