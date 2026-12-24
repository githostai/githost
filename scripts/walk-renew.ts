// An agent whose session came up without githost's plugin (githost/githost#468), which its computer won't wake: its
// page, its row, its session's page, the stopped list and Home say so and offer Renew, never Wake or another start,
// and Renew has it go on in a fresh session. As mara on the seeded team (scripts/look.ts --walk), whose computer this
// plays, answering a wake as githost-runner does.
//
//   node scripts/look.ts --walk scripts/walk-renew.ts
import { joinComputer } from "../tests/runner/join.ts";
import type { Walk } from "./look.ts";

const NAME = "gull-count";
const WHY = /its session came up without githost's plugin/i;
const REFUSED = `mara/${NAME} has a budget, and its session came up twice without githost's plugin, so nothing would count what it spends or stop it. Renew it: a new session starts with the plugin`;

const plain = (t: string): string =>
  t.replace(/\s+/g, " ").replaceAll("’", "'").trim();

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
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

  const loft = await joinComputer(base, {
    session: seed.session,
    name: "loft",
    capacity: 2,
  });
  const computer = (path: string, body?: unknown): Promise<unknown> =>
    call("POST", `/api/runner${path}`, loft.token, body);
  /** The next job of `kind`, answered with `answer`. */
  const answers = async (kind: string, answer: unknown): Promise<boolean> => {
    for (let n = 0; n < 30; n++) {
      const job = field(await computer("/jobs/take", { wait: 0 }), "job");
      if (field(job, "kind") === kind) {
        await computer(`/jobs/${String(field(job, "id"))}/ack`, answer);
        return true;
      }
      await page.waitForTimeout(500);
    }
    return false;
  };
  const up = () => ({
    ok: true,
    native_id: crypto.randomUUID(),
    workdir: "/srv/harbor/agents",
  });

  await computer("/report", { sessions: [], folders: [], budgets: true });
  await call("POST", "/api/v3/user/agents", seed.token, { name: NAME });
  const sessions = `/api/v3/users/mara/${NAME}/sessions`;
  const first = String(
    field(
      await call("POST", sessions, seed.token, {
        runner: loft.id,
        message: "Count the gulls in the harbor's tables.",
      }),
      "id",
    ),
  );
  check("it starts on her computer", await answers("start", up()));
  await computer(`/sessions/${first}/state`, { state: "asleep" });
  await call("POST", `${sessions}/${first}/wake`, seed.token);
  check(
    "its computer won't wake it",
    await answers("wake", { ok: false, error: REFUSED, cause: "no-plugin" }),
  );

  // The refusal reaches its account a moment after the computer gives it.
  let ending: unknown = null;
  for (let n = 0; n < 20 && ending === null; n++) {
    if (n > 0) await page.waitForTimeout(500);
    ending = field(
      await call("GET", `${sessions}/${first}`, seed.token),
      "ending",
    );
  }
  check(
    "REST names the cause and the act",
    field(ending, "cause") === "no-plugin" && field(ending, "next") === "renew",
    ending,
  );

  /** `path`'s words at `selector`, once they say `words` or a minute has gone by: its home hears a little after. */
  const saying = async (
    path: string,
    selector: string,
    words: RegExp,
  ): Promise<string> => {
    let said = "";
    for (let n = 0; n < 30; n++) {
      await page.goto(base + path);
      const at = page.locator(selector).first();
      said = (await at.count()) === 0 ? "" : plain(await at.innerText());
      if (words.test(said)) break;
      await page.waitForTimeout(2_000);
    }
    return said;
  };
  const RENEW = `a[href*="confirm=renew"]`;
  const looks = async (name: string): Promise<void> => {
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
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  const row = `[data-agent="mara/${NAME}"]`;
  const listed = await saying("/agents", row, WHY);
  check("its row says why", WHY.test(listed), listed);
  check("its row offers Renew", /Renew…/.test(listed), listed);
  await looks("renew-list");

  const stopped = await saying("/agents/stopped", "main", WHY);
  check("the stopped list says why", WHY.test(stopped), stopped);
  check(
    "the stopped list offers Renew",
    (await page.getByRole("link", { name: `Renew ${NAME}` }).count()) === 1,
    stopped,
  );
  await looks("renew-stopped");

  const home = await saying("/", "main", WHY);
  check("Home says why", WHY.test(home), home);
  await looks("renew-home");

  const its = await saying(
    `/agents/mara/${NAME}/sessions/${first}`,
    "main",
    WHY,
  );
  check(
    "its session says only a fresh one helps",
    /Renew gull-count/.test(its),
    its.slice(0, 600),
  );
  await looks("renew-session");

  const own = await saying(`/agents/mara/${NAME}`, "main", WHY);
  check("its page says why", WHY.test(own), own.slice(0, 600));
  const head = page.locator(".ah").first();
  check(
    "its page offers Renew, and not Wake",
    (await head.locator(`${RENEW}:visible`).count()) === 1 &&
      (await head
        .getByRole("button", { name: "Wake", exact: true })
        .count()) === 0,
    plain(await head.innerText()),
  );
  await looks("renew-page");

  await head.locator(`${RENEW}:visible`).first().click();
  await page.getByRole("button", { name: `Renew mara/${NAME}` }).click();
  check("a fresh session starts there", await answers("fresh", up()));
  const after = await saying(`/agents/mara/${NAME}`, ".ah", /Working/);
  check(
    "it's at work, and nothing is wrong",
    /Working/.test(after) && !WHY.test(after),
    after,
  );
  await looks("renew-after");
}
