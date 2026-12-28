// An agent's page left open while the agent works (githost/githost#653), walked on a served githost signed in
// as mara (scripts/look.ts --walk). Her agent's session runs on a computer that speaks the runner
// protocol as githostd does. She never reloads: the page shows what it says, that its session ended,
// that her message is starting it again, and that it's working, while the words she's half typed, the
// menu she opened and where she's typing stay as they were. Only made-up people and work.
import { joinComputer } from "../tests/runner/join.ts";
import type { Walk } from "./look.ts";
import { turnId } from "../packages/lib/test/turn-id.ts";

type J = Record<string, unknown>;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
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
    try {
      return { status: r.status, body: t === "" ? {} : (JSON.parse(t) as J) };
    } catch {
      return { status: r.status, body: { text: t } };
    }
  };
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
  /**
   * The computer's next job, waited for as githostd would: up to a minute, as long as reaching an
   * agent takes at worst (REACH.worstMs), since a wake goes through a queue first.
   */
  const job = async (kind: string): Promise<J | null> => {
    for (let i = 0; i < 120; i++) {
      const got = (await R("POST", "/jobs/take", { wait: 0 })).body.job as
        | J
        | null
        | undefined;
      if (got != null) {
        check(`the computer is asked to ${kind}`, got.kind === kind, got.kind);
        return got;
      }
      await page.waitForTimeout(500);
    }
    check(`the computer is asked to ${kind}`, false, "nothing asked");
    return null;
  };
  const ack = (j: J | null, body: J) =>
    R("POST", `/jobs/${String(j?.id)}/ack`, { ok: true, ...body });

  const made = await call("POST", "/api/v3/user/agents", seed.token, {
    name: "tidewater",
  });
  check("mara makes tidewater", made.status === 201, made.status);
  const its = typeof made.body.token === "string" ? made.body.token : "";
  check("it has a token to speak with", its !== "");
  const sessions = "/api/v3/users/mara/tidewater/sessions";
  const started = await call("POST", sessions, seed.token, {
    runner: joined.id,
    message: "Tidy the docs' headings.",
  });
  check("it starts", started.status < 300, started.status);
  const native = crypto.randomUUID();
  await ack(await job("start"), {
    native_id: native,
    workdir: "/srv/githostd/agents/tidewater",
  });

  await page.goto(`${base}/agents/mara/tidewater`);
  // Gone if the page is ever loaded again.
  const same = () => page.evaluate("window.sameLoad === true");
  await page.evaluate("window.sameLoad = true");
  const state = page.locator("#ah-state");
  const says = async (what: string, word: RegExp, ms = 20_000) => {
    const from = Date.now();
    await state
      .filter({ hasText: word })
      .waitFor({ timeout: ms })
      .catch(() => undefined);
    const saw = (await state.innerText()).trim();
    check(
      `${what}, ${String(Math.round((Date.now() - from) / 1000))} s on`,
      word.test(saw) && (await same()) === true,
      saw,
    );
  };
  await says("it's working", /Working/);

  // Its turns, as its plugin reports them: the page follows each within 20 seconds, though a list hears
  // of a rest only after 45 (githost#470).
  const turn = async (n: number, now: "working" | "idle") => {
    const told = await call(
      "POST",
      `/api/v3/user/sessions/${String(started.body.id)}/usage`,
      its,
      {
        turns: [
          {
            turn: turnId("walk", n),
            state: now,
            at: new Date().toISOString(),
            usage: [],
          },
        ],
      },
    );
    check(`turn ${String(n)} is ${now}`, told.status < 300, told.body);
  };
  for (const n of [1, 2, 3]) {
    await turn(n, "idle");
    await says(`turn ${String(n)} over, it's resting`, /Resting/);
    if (n === 1) await four("keeps-up-0-resting");
    await turn(n + 1, "working");
    await says("another begun, it's working", /Working/);
  }

  // As a running agent does, it looks at what's addressed to it: its Inbox learns whom it answers to.
  const looked = await call("GET", "/api/v3/notifications?wait=0", its);
  check(
    "it looks at what's addressed to it",
    looked.status < 300,
    looked.status,
  );

  // 1. Half a message typed, and the agent speaks.
  const box = page.locator("#write-text");
  await box.fill("Could you also look at");
  await box.press("End");
  const said = await call("POST", "/api/v3/user/statuses", its, {
    text: "Going through the headings in the setup guide. Eleven of thirty are done.",
  });
  check("it says what it's on", said.status < 300, said.status);
  const words = page.locator(".on-text", { hasText: "Eleven of thirty" });
  await words.waitFor({ timeout: 20_000 }).catch(() => undefined);
  check("its words arrive on the open page", (await words.count()) === 1);
  check(
    "what she's typing is as she left it, and she's still in it",
    (await box.inputValue()) === "Could you also look at" &&
      (await page.evaluate("document.activeElement?.id")) === "write-text" &&
      (await same()) === true,
  );
  await four("keeps-up-1-speaks");

  // 2. More… open as it speaks again: the menu stays.
  await box.fill("");
  await page.locator(".ah-more .pop-btn").click();
  await call("POST", "/api/v3/user/statuses", its, {
    text: "All thirty headings are done. Checking the links next.",
  });
  await page
    .locator(".on-text", { hasText: "All thirty" })
    .waitFor({ timeout: 20_000 })
    .catch(() => undefined);
  check(
    "the menu she opened is still open",
    await page.locator(".ah-more").getByText("End session").isVisible(),
  );
  await shot("keeps-up-2-menu-1440-light");
  await page.keyboard.press("Escape");

  // 3. Its session is ended: the page says so.
  const ended = await call(
    "POST",
    `${sessions}/${String(started.body.id)}/cancel`,
    seed.token,
  );
  check("its session is ended", ended.status < 300, ended.status);
  await ack(await job("stop"), { kept: [] });
  await says("its session ended", /Session ended/);
  const again = page.getByRole("link", { name: "Start it again…" });
  check("it offers to start it again", (await again.count()) === 1);
  await four("keeps-up-3-ended");

  // 4. She writes to it: the page promises nothing it can't see, and keeps Start it again.
  await box.fill("One more: please look at the headings in the API guide too.");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.waitForURL(/done=/);
  await page.evaluate("window.sameLoad = true");
  await says(
    "once she's written, it still says what's so",
    /Session ended|Working/,
    5_000,
  );
  await four("keeps-up-4-written");

  // 5. Her message starts it again (auth's wakeCanceled resumes its conversation): the page says it's
  // working, unasked.
  await ack(await job("resume"), {
    native_id: native,
    workdir: "/srv/githostd/agents/tidewater",
  });
  await says("it's working again", /Working/, 60_000);
  check("on the same load", (await page.evaluate("window.sameLoad")) === true);
  await four("keeps-up-5-working");
}
