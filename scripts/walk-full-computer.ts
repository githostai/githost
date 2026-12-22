// An agent waiting for room on a computer says so, wherever a person would look for it, and never that it's at work
// or that it waits for them (githost/githost#763), as mara on the seeded team (scripts/look.ts --walk). She joins a
// computer that runs one agent at a time, fills it with one of hers and starts another. Then the first falls
// asleep, and the second takes its place and says it's at work.
//
//   node scripts/look.ts --walk scripts/walk-full-computer.ts
import { joinComputer } from "../tests/runner/join.ts";
import type { Walk } from "./look.ts";

const WAITS =
  /Waiting for room on attic(: 1 of 1 are running)?\. It starts by itself when another agent there finishes or goes to sleep\./;
const NEVER = /\b(working|starting)\b|Waiting for you/i;

const plain = (t: string): string =>
  t.replace(/\s+/g, " ").replaceAll("’", "'").trim();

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
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return text === "" ? null : (JSON.parse(text) as unknown);
  };
  const field = (v: unknown, name: string): unknown =>
    Reflect.get(Object(v), name);

  const attic = await joinComputer(base, {
    session: seed.session,
    name: "attic",
    capacity: 1,
  });
  const computer = (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => call(method, `/api/runner${path}`, attic.token, body);
  /** The sessions it runs: one its report leaves out is taken for gone. */
  const running = new Map<string, string>();
  /** As its githost-runner says every minute that it's there. */
  const inTouch = (): Promise<unknown> =>
    computer("POST", "/report", {
      sessions: [...running].map(([session, agent]) => ({
        session,
        agent,
        state: "running",
      })),
      folders: [],
      budgets: true,
    });
  /** The computer takes the start of `session` and runs it. */
  const runs = async (session: string, agent: string): Promise<boolean> => {
    for (let n = 0; n < 20; n++) {
      const job = field(await computer("POST", "/jobs/take"), "job");
      if (field(job, "session") === session) {
        await computer("POST", `/jobs/${String(field(job, "id"))}/ack`, {
          ok: true,
          native_id: crypto.randomUUID(),
          workdir: "/srv/harbor/agents",
        });
        running.set(session, agent);
        return true;
      }
      await page.waitForTimeout(500);
    }
    return false;
  };
  const start = async (name: string): Promise<string> => {
    await call("POST", "/api/v3/user/agents", seed.token, { name });
    const s = await call(
      "POST",
      `/api/v3/users/mara/${name}/sessions`,
      seed.token,
      { runner: attic.id },
    );
    return String(field(s, "id"));
  };

  await inTouch();
  const first = await start("paint-lines");
  check("the first agent runs there", await runs(first, "mara/paint-lines"));
  const second = await start("map-tiles");

  const rowOf = async (name: string): Promise<string> => {
    await page.goto(base + "/agents");
    const row = page.locator(`[data-agent="mara/${name}"]`).first();
    return (await row.count()) === 0 ? "" : plain(await row.innerText());
  };
  /** The row once it says `words`, or as it stands after a minute: its home hears a little after its queue. */
  const rowSaying = async (name: string, words: RegExp): Promise<string> => {
    let row = await rowOf(name);
    for (let n = 0; n < 30 && !words.test(row); n++) {
      await page.waitForTimeout(2_000);
      await inTouch();
      row = await rowOf(name);
    }
    return row;
  };

  const waits = await rowSaying("map-tiles", WAITS);
  check("its row says it waits for room", WAITS.test(waits), waits);
  check("its row says nothing else", !NEVER.test(waits), waits);
  await shot("list");
  await page.goto(base + "/");
  const line = plain(
    await page
      .locator(".hl-agent")
      .filter({ hasText: "map-tiles" })
      .first()
      .innerText()
      .catch(() => ""),
  );
  check("Home says it waits for room", WAITS.test(line), line);
  check("Home says nothing else", !NEVER.test(line), line);
  await shot("home");
  await inTouch();
  await page.goto(base + "/agents/mara/map-tiles");
  await page.waitForTimeout(600);
  const head = plain(await page.locator(".ah").first().innerText());
  check("its page says it waits for room", WAITS.test(head), head);
  check("its page says nothing else", !NEVER.test(head), head);
  await shot("page");

  // A place there: it's taken by the one that waited, and nothing says it waits any more.
  await computer("POST", `/sessions/${first}/state`, { state: "asleep" });
  running.delete(first);
  check(
    "the one that waited runs once there's room",
    await runs(second, "mara/map-tiles"),
  );
  const works = await rowSaying("map-tiles", /\bworking\b/i);
  check(
    "its row says it's at work then",
    /\bworking\b/i.test(works) && !WAITS.test(works),
    works,
  );
  await shot("list-after");
}
