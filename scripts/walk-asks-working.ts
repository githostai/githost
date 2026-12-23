// An agent that asks its person something and goes on working in the same turn (githost/githost#157), walked on a
// served githost signed in as mara (scripts/look.ts --walk): whether Home, Ready for you, the Agents list and the
// agent's own page say that it waits for her, while it works and once its turn is over. A lead asks like this, and one
// turn of its may last an hour. Only made-up people and work.
import { session as agentSession } from "../plugins/githost/test/live.ts";
import { joinComputer } from "../tests/runner/join.ts";
import type { Walk } from "./look.ts";

type J = Record<string, unknown>;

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

  const issue = await call(
    "POST",
    "/api/v3/repos/harbor/host/issues",
    seed.token,
    {
      title: "Feet or meters in the tide tables",
    },
  );
  const asked = await live.host.mcp.call("githost", "comment", {
    repo: "harbor/host",
    number: issue.body.number,
    markdown:
      "@mara Should the tables use feet or meters? I recommend meters. I'm going on with the harbors meanwhile.",
    asks: true,
    session: id,
  });
  check("it asks her, and goes on", asked.isError !== true, asked);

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
  const everywhere = async (when: string): Promise<void> => {
    await says(
      `${when}: Notifications has the question`,
      "/notifications",
      /tidewater[^]{0,60}Feet or meters/,
    );
    await says(
      `${when}: Home says it waits for her`,
      "/",
      /tidewater Waiting for you|tidewater is waiting for you/,
    );
    await four(`${when.replaceAll(" ", "-")}-home`);
    await says(
      `${when}: the Agents list says so`,
      "/agents",
      /tidewater[^]{0,200}Waiting for you/,
    );
    await says(
      `${when}: its own page says so`,
      "/agents/mara/tidewater",
      /tidewater[^]{0,60}Waiting for you/,
    );
    await four(`${when.replaceAll(" ", "-")}-page`);
  };
  await everywhere("while it works");
  await turn(1, "idle");
  await live.host.mcp.call("githost", "turn_end", { session: id });
  await everywhere("once its turn is over");

  // She answers on the issue: nothing says it waits any more.
  await turn(2, "working");
  const answered = await call(
    "POST",
    `/api/v3/repos/harbor/host/issues/${String(issue.body.number)}/comments`,
    seed.token,
    { body: "@mara/tidewater Meters, please." },
  );
  check("she answers", answered.status === 201, answered.status);
  await says(
    "then Home says it no more",
    "/",
    /tidewater Waiting for you|tidewater is waiting for you/,
    true,
  );
}
