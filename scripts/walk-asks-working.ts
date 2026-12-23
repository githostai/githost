// An agent that asks its person something and goes on working in the same turn (githost/githost#157), walked on a
// served githost signed in as mara (scripts/look.ts --walk): whether Home, Ready for you, the Agents list and the
// agent's own page say that it waits for her, while it works and once its turn is over; and that the question stands
// until she answers, it takes it back, or it's retired (githost#886). A lead asks like this, and one
// turn of its may last an hour. Only made-up people and work.
import { session as agentSession } from "../plugins/githost/test/live.ts";
import { joinComputer } from "../tests/runner/join.ts";
import type { Walk } from "./look.ts";

type J = Record<string, unknown>;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const four = async (name: string, at?: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        if (at !== undefined)
          await page.locator(at).first().scrollIntoViewIfNeeded();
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
    { runner: joined.id, message: "Keep the tide tables right." },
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

  const live = await agentSession(base, its);
  const turn = async (n: number, state: "working" | "idle") => {
    const told = await call("POST", `/api/v3/user/sessions/${id}/usage`, its, {
      turns: [
        {
          turn: `turn-${String(n)}`,
          state,
          at: new Date().toISOString(),
          usage: [],
        },
      ],
    });
    check(`turn ${String(n)} is ${state}`, told.status < 300, told.body);
  };
  await turn(1, "working");

  const repo = await call("POST", "/api/v3/user/repos", seed.token, {
    name: "tides",
    auto_init: true,
  });
  const given = await call(
    "PUT",
    "/api/v3/repos/mara/tides/collaborators/mara%2Ftidewater",
    seed.token,
    { permission: "push" },
  );
  check(
    "a repository for it",
    repo.status === 201 && given.status < 300,
    given.body,
  );
  const issue = await call(
    "POST",
    "/api/v3/repos/mara/tides/issues",
    seed.token,
    { title: "Feet or meters in the tide tables" },
  );
  const ask = async (markdown: string): Promise<void> => {
    const asked = await live.host.mcp.call("githost", "comment", {
      repo: "mara/tides",
      number: issue.body.number,
      markdown,
      asks: true,
      session: id,
    });
    check("it asks her, and goes on", asked.isError !== true, asked);
  };
  await ask(
    "@mara Should the tables use feet or meters? I recommend meters. I'm going on with the harbors meanwhile.",
  );
  // Its question, whether it goes on (Working) or has stopped for it (Waiting for you), or its name among the others.
  const WAITS =
    /tidewater (?:\(agent\) )?(?:Working|Waiting for you) : answer|aiting for you: [^.]*tidewater|tidewater is waiting for you/;
  const WORKS = /tidewater (?:\(agent\) )?Working : answer/;

  /** What each place says, once it says `words` or 20 seconds have passed. */
  const says = async (
    what: string,
    path: string,
    words: RegExp,
    not = false,
  ) => {
    let saw = "";
    const from = Date.now();
    for (let i = 0; i < 14; i++) {
      await page.goto(`${base}${path}`);
      saw = (await page.locator("main").innerText()).replace(/\s+/g, " ");
      if (words.test(saw) !== not) break;
      await page.waitForTimeout(1_500);
    }
    const at = saw.search(/tidewater/);
    check(
      `${what}, ${String(Math.round((Date.now() - from) / 1000))} s on`,
      words.test(saw) !== not,
      `${saw.slice(0, 300)} … ${saw.slice(Math.max(0, at - 200), at + 500)}`,
    );
  };
  const everywhere = async (when: string, over: boolean): Promise<void> => {
    await says(
      `${when}: Notifications has the question`,
      "/notifications",
      /tidewater[^]{0,60}Feet or meters/,
    );
    // It goes on: Working, with its question beneath. Lists hear 45 seconds on that a turn is over.
    await says(`${when}: Home says it asks her`, "/", over ? WAITS : WORKS);
    await four(`${when.replaceAll(" ", "-")}-home`);
    await says(
      `${when}: the Agents list says so`,
      "/agents",
      /tidewater[^]{0,400}Asked you on/,
    );
    await four(
      `${when.replaceAll(" ", "-")}-agents`,
      "[data-agent='mara/tidewater'] .sr-asked .sr-act",
    );
    // While it works, its page is agent-page's to say it on (githost#157).
    if (!over) return;
    await says(
      `${when}: its own page says so`,
      "/agents/mara/tidewater",
      /tidewater[^]{0,60}Waiting for you/,
    );
    await four(`${when.replaceAll(" ", "-")}-page`);
  };
  await everywhere("while it works", false);

  // She answers while it works: it's handed her words, and nothing says it waits any more.
  const answer = async (words: string): Promise<void> => {
    const answered = await call(
      "POST",
      `/api/v3/repos/mara/tides/issues/${String(issue.body.number)}/comments`,
      seed.token,
      { body: `@mara/tidewater ${words}` },
    );
    check("she answers", answered.status === 201, answered.status);
    let taken: unknown = null;
    for (let i = 0; i < 6 && taken === null; i++) {
      const r = await live.host.mcp.call("githost", "take_delivery", {
        wait: 10,
      });
      const held: unknown = r.structuredContent;
      const d: unknown =
        typeof held === "object" && held !== null
          ? Reflect.get(held, "delivery")
          : null;
      if (JSON.stringify(d ?? null).includes(words)) taken = d;
    }
    check("it's handed her answer", taken !== null, taken);
  };
  await answer("Meters, please.");
  await says("then Home says it no more", "/", WAITS, true);

  // It asks again as the same turn goes on, and the turn ends with the question open.
  await ask("@mara And the depths, in meters too?");
  await says("asked again, Home says it again", "/", WAITS);
  await turn(1, "idle");
  await live.host.mcp.call("githost", "turn_end", { session: id });
  await everywhere("once its turn is over", true);

  // A new turn may be about something else: asked on an issue, the question is on her own list until she answers it there,
  // and Home says it from there.
  await turn(2, "working");
  await says("a new turn leaves it open", "/", WAITS);
  await turn(2, "idle");
  await live.host.mcp.call("githost", "turn_end", { session: id });
  await says("and it still waits once that's over", "/", WAITS);
  await answer("Meters for the depths too.");
  await says("until she answers", "/", WAITS, true);

  // It asks, and then says more there without asking: the question stands (githost#886), until it takes it back.
  const NEEDS = /tidewater \(agent\) needs your answer/;
  const tell = async (markdown: string, asks?: boolean): Promise<void> => {
    const told = await live.host.mcp.call("githost", "comment", {
      repo: "mara/tides",
      number: issue.body.number,
      markdown,
      ...(asks === undefined ? {} : { asks }),
      session: id,
    });
    check(
      `it says "${markdown}"`,
      told.isError !== true &&
        JSON.stringify(told).includes("is taken back") === (asks === false),
      told,
    );
  };
  await turn(3, "working");
  await ask("@mara Do the tables start on Sunday or on Monday?");
  await tell("@mara The harbors are in now, all twelve.");
  await says("it said more: Home still says it", "/", WAITS);
  await turn(3, "idle");
  await live.host.mcp.call("githost", "turn_end", { session: id });
  await says("its turn over: Home still says it", "/", WAITS);
  await says("and Notifications", "/notifications", NEEDS);
  await four("said-more-notifications");
  await turn(4, "working");
  await tell("@mara I found it in the old tables: Monday.", false);
  await says("taken back: Home says it no more", "/", WAITS, true);
  await says("nor Notifications", "/notifications", NEEDS, true);
  await four("taken-back-notifications");
  // Retired with a question open, it waits for nobody.
  await ask("@mara May I publish them?");
  await says("asked once more: Notifications", "/notifications", NEEDS);
  await turn(4, "idle");
  await live.host.mcp.call("githost", "turn_end", { session: id });
  const retired = await call(
    "POST",
    "/api/v3/users/mara%2Ftidewater/retire",
    seed.token,
  );
  check("she retires it", retired.status < 300, retired.body);
  await says(
    "retired: Notifications says it no more",
    "/notifications",
    NEEDS,
    true,
  );
  await four("retired-notifications");
  await says("nor Home", "/", WAITS, true);
}
