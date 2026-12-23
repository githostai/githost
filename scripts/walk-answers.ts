// Writing to an agent on its page and reading its answer there (githost/githost#874), walked on a served
// githost signed in as mara (scripts/look.ts --walk). Her agent is on a computer that speaks the runner protocol as
// githostd does, takes what's sent to it as githost's plugin does, and answers only in its session, as an agent
// told to say goodbye would. She never reloads. Only made-up people and work.
import { parseDelivery, render } from "../plugins/githost/hooks/register.ts";
import { session as agentSession } from "../plugins/githost/test/live.ts";
import { joinComputer } from "../tests/runner/join.ts";
import { stated } from "../tests/runner/stated.ts";
import type { Walk } from "./look.ts";

type J = Record<string, unknown>;

const LONG = [
  "The beds changed more than I expected, so here is each of them.",
  ...Array.from(
    { length: 12 },
    (_, i) =>
      `- **Bed ${String(i + 1)}** grew by ${String(3 + ((i * 7) % 11))} meters since spring, mostly on its northern side, where the water is cooler and the rock is bare.`,
  ),
  "The last line: count bed 4 again in a week.",
].join("\n");

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.emulateMedia({ colorScheme: "light" });
  };
  const call = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<{ status: number; body: J }> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const t = await r.text();
    try {
      return { status: r.status, body: t === "" ? {} : (JSON.parse(t) as J) };
    } catch {
      return { status: r.status, body: { text: t } };
    }
  };

  // Her agent, up on a computer.
  const joined = await joinComputer(base, {
    session: seed.session,
    name: "cedar",
    capacity: 4,
  });
  const R = (method: string, path: string, body?: unknown) =>
    call(method, `/api/runner${path}`, joined.token, body);
  await R("POST", "/report", {
    sessions: [],
    folders: [],
    disk_free: 182_400_000_000,
    budgets: true,
  });
  const made = await call("POST", "/api/v3/user/agents", seed.token, {
    name: "tidewater",
  });
  check("mara makes tidewater", made.status === 201, made.status);
  const started = await call(
    "POST",
    "/api/v3/users/mara/tidewater/sessions",
    seed.token,
    { runner: joined.id, message: "Look after the kelp beds." },
  );
  const id = String(started.body.id);
  let job: J | null = null;
  for (let i = 0; i < 120 && job === null; i++) {
    job = ((await R("POST", "/jobs/take", { wait: 0 })).body.job ??
      null) as J | null;
    if (job === null) await page.waitForTimeout(500);
  }
  check("tidewater starts", job?.kind === "start", job?.kind);
  await R("POST", `/jobs/${String(job?.id)}/ack`, {
    ok: true,
    native_id: crypto.randomUUID(),
    workdir: "/srv/githostd/agents/tidewater",
  });

  // The session's own token, as githostd gives Claude Code: what's taken with it is heard in this session.
  const token = (await R("POST", `/sessions/${id}/token`)).body.token;
  const its = typeof token === "string" ? token : "";
  check("its session has a token", its !== "");

  // What it does there, as githostd and the plugin tell githost.
  let offset = 0;
  const line = (type: "user" | "assistant", content: unknown): unknown => ({
    type,
    timestamp: new Date().toISOString(),
    message: { content },
  });
  const says = (text: string) => line("assistant", [{ type: "text", text }]);
  const works = (n: string) => [
    line("assistant", [
      { type: "tool_use", id: n, name: "Bash", input: { command: "ls beds" } },
    ]),
    line("user", [{ type: "tool_result", tool_use_id: n, content: "12" }]),
  ];
  const upload = async (lines: readonly unknown[]): Promise<void> => {
    const bytes = new TextEncoder().encode(
      lines.map((l) => `${JSON.stringify(l)}\n`).join(""),
    );
    const r = await fetch(
      `${base}/api/runner/sessions/${id}/transcript?offset=${String(offset)}`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${joined.token}`, ...stated(bytes) },
        body: bytes,
      },
    );
    if (r.status >= 300) check("the conversation goes up", false, r.status);
    offset += bytes.length;
  };
  let turns = 0;
  const turn = (state: "working" | "idle") =>
    call("POST", `/api/v3/user/sessions/${id}/usage`, its, {
      turns: [
        {
          turn: `turn-${String(state === "working" ? ++turns : turns)}`,
          state,
          at: new Date().toISOString(),
          usage: [],
        },
      ],
    });
  await turn("working");
  await upload([
    line("user", "Look after the kelp beds."),
    says("I'm ready when there's something to count."),
  ]);
  await turn("idle");
  const live = await agentSession(base, its);
  /** What's been sent to it, up to what says `words`, taken as the plugin takes it: its lines in the conversation. */
  const take = async (words: string): Promise<readonly unknown[]> => {
    const lines: unknown[] = [];
    for (let i = 0; i < 6; i++) {
      const got = await live.host.mcp.call("githost", "take_delivery", {
        wait: 10,
      });
      const d = parseDelivery(got.structuredContent);
      if (d === undefined) check("the delivery reads", false, got);
      if (d == null) continue;
      await live.host.mcp.call("githost", "ack_delivery", { id: d.id });
      const text = render(d);
      lines.push(line("user", text));
      if (text.includes(words)) return lines;
    }
    check(`"${words}" reaches it`, false);
    return lines;
  };

  await page.goto(`${base}/agents/mara/tidewater`);
  const mark = () => page.evaluate("window.sameLoad = true");
  const same = async () => (await page.evaluate("window.sameLoad")) === true;
  const write = async (text: string): Promise<void> => {
    await page.locator("#write-text").fill(text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.waitForURL(/done=/);
    await mark();
  };
  /** The note she wrote, on whichever part of the page has it. */
  const under = (text: string) =>
    page.locator(".on-note, .sx-item", { hasText: text }).first();
  const shows = async (
    what: string,
    note: string,
    words: RegExp,
    ms = 25_000,
  ): Promise<void> => {
    const from = Date.now();
    const answer = under(note).locator("[data-answer]");
    await answer
      .filter({ hasText: words })
      .waitFor({ timeout: ms })
      .catch(() => undefined);
    const saw = (
      await under(note)
        .innerText()
        .catch(() => "")
    ).replace(/\s+/g, " ");
    check(
      `${what}, ${String(Math.round((Date.now() - from) / 1000))} s on, on the same load`,
      (await answer.filter({ hasText: words }).count()) === 1 && (await same()),
      saw,
    );
  };

  // 1. A word, answered in a word.
  await write("Say goodbye.");
  let d = await take("Say goodbye.");
  await turn("working");
  await upload([...d]);
  await shows("it's read, and working on it", "Say goodbye.", /working on it/);
  await four("answers-1-working");
  await upload([says("Goodbye, Mara.")]);
  await turn("idle");
  await shows("its answer is under her words", "Say goodbye.", /Goodbye, Mara/);
  await four("answers-2-answered");

  // 2. A long one: its beginning, and the rest one press away.
  await write("How did each bed change?");
  d = await take("How did each bed change?");
  await turn("working");
  await upload([...d, ...works("a"), says(LONG)]);
  await turn("idle");
  await shows(
    "a long answer shows its beginning",
    "How did each bed change?",
    /each of them[^]*Read the rest/,
  );
  await four("answers-3-long");

  // 3. Asked in the middle of long work: the sentence it answered with, then how the turn ended.
  await write("Is bed 4 worth another count?");
  d = await take("Is bed 4 worth another count?");
  await turn("working");
  await upload([...d, says("Yes, in a week."), ...works("b")]);
  await shows(
    "what it said before going on is the answer",
    "Is bed 4 worth another count?",
    /Yes, in a week/,
  );
  await upload([...works("c"), says("I've put bed 4 down for next Tuesday.")]);
  await turn("idle");
  await shows(
    "and its last words come after it",
    "Is bed 4 worth another count?",
    /Yes, in a week[^]*next Tuesday/,
  );

  // 4. Two in a row, answered at once: under the last alone.
  await write("Which bed is the oldest?");
  await write("And which is the newest?");
  d = await take("And which is the newest?");
  await turn("working");
  await upload([...d, says("Bed 2 is the oldest, and bed 11 the newest.")]);
  await turn("idle");
  await shows(
    "two answered at once: under the last",
    "And which is the newest?",
    /bed 11/,
  );
  const first = await under("Which bed is the oldest?").innerText();
  check(
    "and the first says where",
    first.includes("Answered with the next message"),
    first,
  );

  // 5. A turn that ends with nothing said.
  await write("Thanks. Nothing more for now.");
  d = await take("Thanks. Nothing more for now.");
  await turn("working");
  await upload([...d, ...works("e")]);
  await turn("idle");
  // Its last words may still be on their way for 30 seconds: until then nobody is told that there are none.
  await shows(
    "just over, its words may still come",
    "Thanks. Nothing more for now.",
    /has finished\. What it said may still be on its way/,
  );
  await shows(
    "a turn with nothing said is told as that, once they'd be here",
    "Thanks. Nothing more for now.",
    /said nothing here/,
    60_000,
  );
  await four("answers-4-all");

  // All of it, on the page of her messages with it; and the rest of the long one, in its session.
  await page.goto(`${base}/agents/mara/tidewater/messages`);
  const all = (await page.locator(".ex-list").innerText()).replace(/\s+/g, " ");
  check(
    "her messages page has the answers too",
    /Goodbye, Mara/.test(all) && /next Tuesday/.test(all),
    all.slice(0, 600),
  );
  await four("answers-5-messages");
  await page.getByRole("link", { name: "Read the rest" }).click();
  await page.waitForURL(/\/sessions\//);
  const there = page.getByText("The last line: count bed 4 again in a week.");
  await there.waitFor().catch(() => undefined);
  check(
    "Read the rest opens the session where it goes on",
    await there.isVisible(),
    page.url().replace(base, ""),
  );
  await shot("answers-6-rest-390-light");
}
