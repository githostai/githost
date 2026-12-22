// Removing a computer that's online with sessions on it (githost/githost#245), walked on a served githost
// signed in as mara on the seeded team (scripts/look.ts --walk). Her computer joins with a code, two of
// her agents' sessions run on it through the runner protocol (docs/api/runners.md), as githostd plays
// it, and its socket is open, so it's online. Its removal confirmation offers "Stop 2 sessions first"
// as the easier button; pressing it stops both, each agent's record naming who stopped it, and comes back
// to the confirmation with Remove still there. Once the computer answers the stops, nothing is left on
// it. Only made-up people and work.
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

  // Two of her agents, each with a session running there.
  const sessions: string[] = [];
  for (const name of ["tidewater", "lantern"]) {
    const made = await call("POST", "/api/v3/user/agents", seed.token, {
      name,
    });
    check(`mara makes ${name}`, made.status === 201, made.status);
    const started = await call(
      "POST",
      `/api/v3/users/mara/${name}/sessions`,
      seed.token,
      { runner: joined.id, message: "Tidy the docs' headings." },
    );
    check(`${name} starts on the computer`, started.status < 300, started.body);
    const id = String(started.body.id);
    sessions.push(id);
    const taken = await R("POST", "/jobs/take", { wait: 0 });
    const job = taken.body.job as J | null;
    check(`the computer takes ${name}'s start`, job !== null, taken.body);
    if (job === null) continue;
    const acked = await R("POST", `/jobs/${String(job.id)}/ack`, {
      ok: true,
      native_id: crypto.randomUUID(),
      workdir: `/srv/githostd/agents/${name}`,
    });
    check(`${name}'s start is answered`, acked.status < 300, acked.body);
  }

  const here = `${base}/settings/runners/${joined.id}`;

  // 0. Offline: a second computer that has never been in touch, with a start nobody has taken. Nothing
  // can be saved from here, so there's no Stop first.
  const birch = await joinComputer(base, {
    session: seed.session,
    name: "birch",
    capacity: 2,
  });
  const keel = await call("POST", "/api/v3/user/agents", seed.token, {
    name: "keel",
  });
  check("mara makes keel", keel.status === 201, keel.status);
  const waiting = await call(
    "POST",
    "/api/v3/users/mara/keel/sessions",
    seed.token,
    {
      runner: birch.id,
      message: "Read the open issues.",
    },
  );
  check("keel waits for birch", waiting.status < 300, waiting.body);
  await page.goto(`${base}/settings/runners/${birch.id}?confirm=remove#danger`);
  check(
    "offline, it offers no stop first",
    (await page.getByRole("button", { name: /sessions? first/ }).count()) ===
      0 && /This computer is offline/.test(await main()),
    await main(),
  );
  await four("stop-first-offline");

  // Its socket, as githostd keeps it open: it's online while this is.
  const url = base.replace(/^http/, "ws") + "/api/runner/channel";
  const frames: J[] = [];
  const ws = new WebSocket(url, {
    headers: { authorization: `Bearer ${joined.token}` },
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("no socket")));
  });
  ws.addEventListener("message", (e) => {
    frames.push(JSON.parse(String(e.data)) as J);
  });

  // 1. The confirmation: Stop 2 sessions first is the easier button, Remove still the red one.
  await page.goto(`${here}?confirm=remove#danger`);
  const stopFirst = page.getByRole("button", { name: "Stop 2 sessions first" });
  check(
    "the confirmation offers to stop both first",
    (await stopFirst.count()) === 1,
  );
  check(
    "Remove is still there",
    (await page.getByRole("button", { name: "Remove cedar" }).count()) === 1,
  );
  check(
    "it says what stopping first does",
    /Stopping them first pushes their work, and Remove stays here for after\./.test(
      await main(),
    ),
    await main(),
  );
  await four("stop-first-confirm");

  // 2. Pressed: both stopping, back at the confirmation, which says so and offers no second press.
  await stopFirst.click();
  await page.waitForURL(/confirm=remove/);
  const after = await main();
  check(
    "it comes back saying both are stopping",
    after.includes(
      "The 2 sessions on cedar were asked to stop, and push their work first. When they've ended, you can remove cedar below.",
    ),
    after,
  );
  check(
    "it says they're stopping, with no second press",
    /They're stopping now, pushing their work\./.test(after) &&
      (await page.getByRole("button", { name: /sessions? first/ }).count()) ===
        0,
    after,
  );
  await four("stop-first-stopping");

  // Each agent's record says it's stopping, and who stopped it.
  for (const [i, name] of ["tidewater", "lantern"].entries()) {
    const s = await call(
      "GET",
      `/api/v3/users/mara/${name}/sessions/${sessions[i] ?? ""}`,
      seed.token,
    );
    check(`${name}'s session is stopping`, s.body.state === "stopping", s.body);
  }

  // 3. The computer answers each stop, its work pushed: nothing is left on it, and Remove is as before.
  for (let i = 0; i < 2; i++) {
    const taken = await R("POST", "/jobs/take", { wait: 0 });
    const job = taken.body.job as J | null;
    const pushed = frames.find(
      (f) => (f.job as J | undefined)?.kind === "stop",
    );
    const stop = job ?? (pushed?.job as J | undefined) ?? null;
    if (stop === null) break;
    frames.splice(frames.indexOf(pushed ?? {}), 1);
    await R("POST", `/jobs/${String(stop.id)}/ack`, { ok: true, kept: [] });
  }
  await page.waitForTimeout(1500);
  await page.goto(`${here}?confirm=remove#danger`);
  const ended = await main();
  check(
    "once they've ended, nothing is left to stop",
    (await page.getByRole("button", { name: /sessions? first/ }).count()) ===
      0 && !/have sessions on this computer/.test(ended),
    ended,
  );
  await four("stop-first-after");

  // 4. githost-runner looks in the folders once a session has ended: what it found is what the question says.
  const folderOf = (name: string, files: readonly string[]) => ({
    agent: `mara/${name}`,
    path: `/srv/githostd/agents/mara/${name}`,
    bytes: 120_000,
    last_used_at: Date.now(),
    looked_at: Date.now(),
    session: false,
    retired: false,
    loose: { files: files.length, named: files, whole: true },
    unpushed: { at: Date.now(), clones: [], more: 0, unread: 0, cut: false },
  });
  const looks = async (files: readonly string[]): Promise<string> => {
    const said = await R("POST", "/report", {
      sessions: [],
      folders: [],
      agent_folders: {
        folders: [folderOf("tidewater", files), folderOf("lantern", [])],
        more: 0,
      },
    });
    check("the computer says what the folders hold", said.status === 200, said);
    const read = await call(
      "GET",
      `/api/v3/user/runners/${joined.id}`,
      seed.token,
    );
    check(
      "its person is told what they hold",
      Reflect.get(read.body, "agent_folders") !== undefined,
      read.body,
    );
    // Going to the address it's at, with its #danger, wouldn't load it again.
    await page.reload();
    return await main();
  };
  const saved = await looks([]);
  check(
    "with nothing found, it doesn't say work is only there, or to save it first",
    /No work was found in them that's saved nowhere else/.test(saved) &&
      !/first saves what the agents hadn't pushed/.test(saved),
    saved,
  );
  await four("stop-first-saved");
  const loose = await looks(["notes.md"]);
  check(
    "with a file found, it names whose, and how to save the rest",
    /mara\/tidewater may have left work there that's saved nowhere else: see Folders, above\./.test(
      loose,
    ) && /first saves what the agents hadn't pushed/.test(loose),
    loose,
  );
  await four("stop-first-left");
  for (const [i, name] of ["tidewater", "lantern"].entries()) {
    await page.goto(
      `${base}/agents/mara/${name}/sessions/${sessions[i] ?? ""}`,
    );
    const said = await main();
    check(
      `${name}'s session says mara stopped it`,
      /ended by you|stopped by you/i.test(said),
      said.slice(0, 400),
    );
    if (i === 0) await four("stop-first-session");
  }
  ws.close(1000, "shutdown");
}
