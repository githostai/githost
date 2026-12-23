// Agents that a lead started, stopped until its person answers them (githost/githost#157), walked on a served githost
// signed in as mara (scripts/look.ts --walk): whether Home gives the three that have waited longest a short row, with
// who started them, what they asked on and the way there; names those past three, and one that asks and works on; and
// lets each go as she answers. Only made-up people and work.
import { session as agentSession } from "../plugins/githost/test/live.ts";
import { joinComputer } from "../tests/runner/join.ts";
import type { Walk } from "./look.ts";

type J = Record<string, unknown>;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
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
  const four = async (name: string, at: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 1300 });
        await page.emulateMedia({ colorScheme });
        await page.locator(at).first().scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.emulateMedia({ colorScheme: "light" });
  };

  const joined = await joinComputer(base, {
    session: seed.session,
    name: "cedar",
    capacity: 8,
  });
  const R = (method: string, path: string, body?: unknown) =>
    call(method, `/api/runner${path}`, joined.token, body);
  await R("POST", "/report", {
    sessions: [],
    folders: [],
    disk_free: 182_400_000_000,
    budgets: true,
  });
  // Two, since Home reads the newest few questions in each: those past them go by their number.
  for (const name of ["harbors", "tides"]) {
    const repo = await call("POST", "/api/v3/user/repos", seed.token, {
      name,
      auto_init: true,
    });
    check(`a repository, ${name}`, repo.status === 201, repo.status);
  }

  const lead = await call("POST", "/api/v3/user/agents", seed.token, {
    name: "tide-lead",
    may_start: true,
  });
  check(
    "her lead, that may start agents",
    lead.status === 201 && typeof lead.body.token === "string",
    lead.status,
  );

  /** An agent her lead makes, up on her computer and in its first turn. */
  const start = async (name: string, on: "harbors" | "tides") => {
    const made = await call(
      "POST",
      "/api/v3/user/agents",
      String(lead.body.token),
      { name },
    );
    check(`the lead makes ${name}`, made.status === 201, made.status);
    await call(
      "PUT",
      `/api/v3/repos/mara/${on}/collaborators/mara%2F${name}`,
      seed.token,
      { permission: "push" },
    );
    const started = await call(
      "POST",
      `/api/v3/users/mara%2F${name}/sessions`,
      seed.token,
      { runner: joined.id, message: "Look after your part of the tables." },
    );
    const id = String(started.body.id);
    let job: J | null = null;
    for (let i = 0; i < 120 && job === null; i++) {
      job = ((await R("POST", "/jobs/take", { wait: 0 })).body.job ??
        null) as J | null;
      if (job === null) await page.waitForTimeout(500);
    }
    check(`${name} starts`, job?.kind === "start", started.body);
    await R("POST", `/jobs/${String(job?.id)}/ack`, {
      ok: true,
      native_id: crypto.randomUUID(),
      workdir: `/srv/githostd/agents/${name}`,
    });
    const token = String((await R("POST", `/sessions/${id}/token`)).body.token);
    const live = await agentSession(base, token);
    const turn = (n: number, state: "working" | "idle") =>
      call("POST", `/api/v3/user/sessions/${id}/usage`, token, {
        turns: [
          {
            turn: `turn-${String(n)}`,
            state,
            at: new Date().toISOString(),
            usage: [],
          },
        ],
      });
    await turn(1, "working");
    return {
      name,
      ask: async (title: string, markdown: string): Promise<number> => {
        const issue = await call(
          "POST",
          `/api/v3/repos/mara/${on}/issues`,
          seed.token,
          { title },
        );
        const asked = await live.host.mcp.call("githost", "comment", {
          repo: `mara/${on}`,
          number: issue.body.number,
          markdown,
          asks: true,
          session: id,
        });
        check(`${name} asks her`, asked.isError !== true, asked);
        return Number(issue.body.number);
      },
      /** It's handed what was written to it, as githost's plugin takes it. */
      take: async (words: string): Promise<void> => {
        let taken = false;
        for (let i = 0; i < 6 && !taken; i++) {
          const r = await live.host.mcp.call("githost", "take_delivery", {
            wait: 10,
          });
          taken = JSON.stringify(r).includes(words);
        }
        check(`${name} is handed "${words}"`, taken, taken);
      },
      stop: async (): Promise<void> => {
        await turn(1, "idle");
        await live.host.mcp.call("githost", "turn_end", { session: id });
      },
    };
  };

  const LONG =
    "Decide whether the printed tide tables for the northern harbors keep feet beside meters, or drop feet from the 2027 edition onward";
  const questions = [
    ["kelp-reader", LONG, "@mara Do we keep feet beside meters?"],
    [
      "harbor-surveyor-north",
      "Which twelve harbors the first tables cover, and in what order they're printed",
      "@mara Is this list of twelve right?",
    ],
    ["moon-keeper", "Name the moon's phases", "@mara Full words, or signs?"],
    ["wind-watcher", "Add the wind", "@mara Shall I add the wind?"],
  ] as const;
  const onIssue: number[] = [];
  const started: Awaited<ReturnType<typeof start>>[] = [];
  for (const [name, title, markdown] of questions) {
    const agent = await start(name, started.length < 2 ? "harbors" : "tides");
    started.push(agent);
    onIssue.push(await agent.ask(title, markdown));
    await agent.stop();
  }
  const going = await start("sun-counter", "tides");
  await going.ask("Sunrise by the minute", "@mara To the minute? Going on.");

  await page.setViewportSize({ width: 1440, height: 1300 });
  /** The names in short rows, top to bottom, and what the whole list says. */
  const read = async () => {
    await page.goto(base);
    const names = await page.locator(".hl-short .hl-name").allInnerTexts();
    const list = await page.locator("[data-live-part=agents]").innerText();
    return { names, list: list.replace(/\s+/g, " ") };
  };
  const until = async (
    what: string,
    want: (r: Awaited<ReturnType<typeof read>>) => boolean,
  ): Promise<void> => {
    let r = await read();
    for (let i = 0; i < 50 && !want(r); i++) {
      await page.waitForTimeout(1_500);
      r = await read();
    }
    check(what, want(r), r);
  };
  // The seeded team has one that has waited longer.
  const three = "runner-cloud kelp-reader harbor-surveyor-north";
  await until(
    "the three that have waited longest have a row, with who started them and the issue",
    ({ names, list }) =>
      names.join(" ") === three &&
      list.includes("started by tide-lead") &&
      list.includes(`Asked you on ${LONG}. Answer there`),
  );
  await until(
    "the rest, and the one that works on, are named after them",
    ({ list }) =>
      /Also waiting for you: [^.]*(wind-watcher[^.]*sun-counter|sun-counter[^.]*wind-watcher)/.test(
        list,
      ),
  );
  await four("three-short", ".hl-short");
  await page.setViewportSize({ width: 1440, height: 1300 });
  await page.getByRole("link", { name: /^Answer there kelp-reader/ }).click();
  await page.waitForURL(/\/mara\/harbors\/issues\/\d+/);
  check(
    "Answer there opens the issue it asked on",
    page.url().includes(`/issues/${String(onIssue[0])}`),
    page.url(),
  );
  await call(
    "POST",
    `/api/v3/repos/mara/harbors/issues/${String(onIssue[0])}/comments`,
    seed.token,
    { body: "@mara/kelp-reader Keep both." },
  );
  await started[0]?.take("Keep both.");
  await until(
    "answered, its row goes and the next takes one",
    ({ names }) =>
      names.join(" ") === "runner-cloud harbor-surveyor-north moon-keeper",
  );
}
