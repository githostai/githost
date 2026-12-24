// Taking somebody off a computer that agents they started are still on (githost/githost#1037), walked on a served
// githost signed in as mara on the seeded team (scripts/look.ts --walk). Her computer joins with a code and her agent
// skipper is on its list. skipper starts two agents there, one of those starts another beside itself, and mara starts one
// of her own. The question names skipper's three and not hers, and its first answer stops those three alone. Only made-up
// people and work.
import { joinComputer } from "../tests/runner/join.ts";
import type { Walk } from "./look.ts";

type J = Record<string, unknown>;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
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
    let parsed: J = {};
    try {
      parsed = t === "" ? {} : (JSON.parse(t) as J);
    } catch {
      parsed = { text: t };
    }
    return { status: r.status, body: parsed };
  };

  // mara's computer, joined with a code from a session she signed in to herself.
  const joined = await joinComputer(base, {
    session: seed.session,
    name: "cedar",
    capacity: 4,
  });
  check("mara's computer joins", joined.token !== "", joined.id);
  const R = (method: string, path: string, body?: unknown) =>
    call(method, `/api/runner${path}`, joined.token, body);
  // githost's plugin is on it, as githostd says when its config names it: a budgeted start may run here.
  await R("POST", "/report", {
    sessions: [],
    folders: [],
    disk_free: 182_400_000_000,
    budgets: true,
  });

  /** An agent made with `by`'s token, and its own token. */
  const make = async (by: string, name: string): Promise<string> => {
    const made = await call("POST", "/api/v3/user/agents", by, {
      name,
      token: true,
    });
    check(`${name} is made`, made.status === 201, made.status);
    return String(made.body.token);
  };
  /** Started there with `by`'s token, its start answered as githostd answers one. */
  const start = async (by: string, name: string): Promise<string> => {
    const started = await call(
      "POST",
      `/api/v3/users/mara/${name}/sessions`,
      by,
      { runner: joined.id, message: "Tidy the docs' headings." },
    );
    check(`${name} starts on cedar`, started.status < 300, started.body);
    // Its job is there a moment after the start's answer, longer on a busy machine.
    let job: J | null = null;
    for (let tries = 0; job === null && tries < 20; tries++) {
      job = (await R("POST", "/jobs/take", { wait: 0 })).body.job as J | null;
      if (job === null) await page.waitForTimeout(500);
    }
    check(`cedar takes ${name}'s start`, job !== null, job);
    if (job !== null)
      await R("POST", `/jobs/${String(job.id)}/ack`, {
        ok: true,
        native_id: crypto.randomUUID(),
        workdir: `/srv/githostd/agents/${name}`,
      });
    return String(started.body.id);
  };
  const here = `${base}/settings/runners/${joined.id}`;

  const skipper = await make(seed.token, "skipper");
  await page.goto(here);
  await page.getByLabel("Person or agent").fill("mara/skipper");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.waitForLoadState("load");
  check(
    "skipper may start agents on cedar",
    (await main()).includes("mara/skipper can start agents on this computer."),
    await main(),
  );
  const ask = async (): Promise<void> => {
    await page.goto(here);
    await page
      .getByRole("link", { name: "Remove mara/skipper", exact: true })
      .click();
    await page.waitForLoadState("load");
  };

  // 1. Nothing of skipper's there: one short sentence and one answer.
  await ask();
  check(
    "with nothing of its there, the question is short",
    (await main()).includes(
      "skipper can't start anything more on this computer.",
    ) && (await page.getByRole("button", { name: /and stop/ }).count()) === 0,
    await main(),
  );
  await four("off-nothing");

  // 2. skipper's two, one's own helper, and one of mara's.
  const tides = await make(skipper, "tides");
  await make(skipper, "charts");
  const theirs = [
    ["tides", await start(skipper, "tides")],
    ["charts", await start(skipper, "charts")],
  ] as const;
  await make(tides, "names");
  // What each start told mara's account comes from the agent's own queue, a moment later.
  await page.waitForTimeout(3000);
  const helper = await start(tides, "names");
  const own = await start(seed.token, "skipper");
  await page.waitForTimeout(3000);
  // Its socket, as githostd keeps it open: it's online while this is.
  const url = base.replace(/^http/, "ws") + "/api/runner/channel";
  const ws = new WebSocket(url, {
    headers: { authorization: `Bearer ${joined.token}` },
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("no socket")));
  });

  await ask();
  const asked = await main();
  check(
    "it names the three that are there because of skipper",
    /The 3 agents that skipper started are still here: [^.]*\./.test(asked) &&
      ["tides", "charts", "names"].every((n) => asked.includes(n)),
    asked,
  );
  check(
    "it says skipper is there itself, and leaves nobody unknown",
    asked.includes("It's at work here itself") &&
      !asked.includes("doesn't know who started"),
    asked,
  );
  await four("off-three");

  // 3. Removed, and those three stopped: skipper's own session, which mara started, goes on.
  await page
    .getByRole("button", { name: "Remove mara/skipper and stop those 3" })
    .click();
  await page.waitForURL(/done=/);
  const after = await main();
  check(
    "it says the three were asked to stop",
    after.includes("The 3 agents it started were asked to stop"),
    after,
  );
  check(
    "it says skipper is still at work there, and can start others",
    after.includes("mara/skipper is off the list. It's still at work here") &&
      !after.includes("can't start agents on this computer anymore"),
    after,
  );
  check("nobody is on the list", after.includes("Nobody else has been added."));
  await four("off-after");
  const stateOf = async (name: string, id: string): Promise<unknown> =>
    (await call("GET", `/api/v3/users/mara/${name}/sessions/${id}`, seed.token))
      .body.state;
  await page.waitForTimeout(1500);
  for (const [name, id] of [...theirs, ["names", helper] as const])
    check(`${name} is stopping`, (await stateOf(name, id)) === "stopping");
  check(
    "skipper's own session goes on",
    (await stateOf("skipper", own)) === "running",
    await stateOf("skipper", own),
  );
  ws.close(1000, "shutdown");
}
