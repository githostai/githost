// Two starts wait for a computer that's off. One is called off from Home, and the other's issue is closed before the computer is
// back: Home and each agent's page say that it was called off before it began, and never that it stopped, left something undone or
// may still start (githost/githost#1156).
//
//   SEED_MORNING=1 SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-called-off.ts
import { joinComputer } from "../tests/runner/join.ts";
import type { Walk } from "./look.ts";

export const minutes = 12;
const CAKES = "Give every cake on the cakes page a picture.";
/** What each of these made the one who pressed doubt. */
const WRONG =
  /Session ended|See what it said last|Hasn't started yet|once it's started|isn't ready for it|has stopped, and hasn't said|Left off/;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(45_000);
  const send = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
    const text = await r.text();
    check(`${method} ${path}`, r.ok, r.ok ? r.status : text.slice(0, 300));
    return text === "" ? undefined : JSON.parse(text);
  };
  const flat = (t: string): string => t.replace(/\s+/g, " ");
  const main = async (): Promise<string> =>
    flat(await page.locator("main").innerText());
  /** What Home says of one agent, and what the list of requests says came of it. */
  const ofAgent = async (name: string): Promise<string> =>
    flat(
      (await page.locator("li", { hasText: name }).allInnerTexts()).join(" | "),
    );
  const four = async (name: string): Promise<void> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(300);
        await shot(`off-${name}-${String(width)}-${colorScheme}`, true);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}, ${colorScheme}`, over <= 0, over);
      }
    await page.setViewportSize({ width: 390, height: 844 });
  };
  const laptop = await joinComputer(base, {
    session: seed.session,
    name: "mara-laptop-away",
  });
  const issue = await send("POST", "/repos/harbor/host/issues", {
    title: "The prices page still has 2026's prices",
    body: "Put the new ones there.",
  });
  const number = String(Reflect.get(Object(issue), "number"));
  for (const [name, goal] of [
    ["gull-cakes", { text: CAKES }],
    ["gull-prices", { issue: { repo: "harbor/host", number: Number(number) } }],
  ] as const) {
    await send("POST", "/user/agents", {
      name,
      budget_usd: 5,
      repositories: ["harbor/host"],
      role: "write",
    });
    await send("POST", `/users/mara/${name}/sessions`, {
      runner: laptop.id,
      goal,
    });
  }
  await page.waitForTimeout(3_000);

  await page.goto(base);
  const press = page.getByRole("button", { name: "Call it off: gull-cakes" });
  await press.first().click();
  await page.waitForURL(/closed_at/);
  const pressed = await main();
  check(
    "Home says that it's called off",
    pressed.includes("You called it off"),
  );
  const row = await page.locator("section.wt").innerText();
  check("and its row is gone, or says so", !WRONG.test(row), flat(row));
  await four("pressed");

  await page.waitForTimeout(4_000);
  await page.goto(base);
  await page.evaluate("document.querySelector('details.yr').open = true");
  const cakes = await ofAgent("gull-cakes");
  check(
    "later, Home says the same everywhere",
    cakes.includes("Called off before it began") && !WRONG.test(cakes),
    cakes,
  );
  await four("home");
  await page.goto(`${base}/agents/mara/gull-cakes`);
  const own = await main();
  check(
    "and so does its page",
    own.includes("Called off before it began") && !WRONG.test(own),
    own.slice(0, 900),
  );
  await four("page");

  // The other's issue is closed, and the computer comes back: it asks whether each start is still wanted.
  await send("PATCH", `/repos/harbor/host/issues/${number}`, {
    state: "closed",
  });
  const runner = async (path: string, body: unknown): Promise<string> => {
    const r = await fetch(`${base}/api/runner${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${laptop.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return `${String(r.status)} ${await r.text()}`;
  };
  const ws = new WebSocket(
    `${base.replace(/^http/, "ws")}/api/runner/channel`,
    { headers: { authorization: `Bearer ${laptop.token}` } },
  );
  const asked = new Promise<string>((done) => {
    ws.addEventListener("message", (e) => {
      const said = String(e.data);
      if (said === "pong") return;
      const frame: unknown = JSON.parse(said);
      if (Reflect.get(Object(frame), "kind") !== "job") return;
      const id = String(
        Reflect.get(Object(Reflect.get(Object(frame), "job")), "id"),
      );
      done(runner(`/jobs/${id}/stands`, {}));
    });
  });
  const answer = await Promise.race([
    asked,
    new Promise<string>((done) => setTimeout(done, 30_000, "nothing asked")),
  ]);
  ws.close();
  check("the start isn't wanted any more", /closed/.test(answer), answer);
  await page.waitForTimeout(5_000);
  await page.goto(base);
  await page.evaluate("document.querySelector('details.yr').open = true");
  const prices = await ofAgent("gull-prices");
  check("Home says that it wasn't started", !WRONG.test(prices), prices);
  await four("home-closed");
  await page.goto(`${base}/agents/mara/gull-prices`);
  const closed = await main();
  check(
    "and its page says why",
    closed.includes("its issue was closed while it waited") &&
      !WRONG.test(closed),
    closed.slice(0, 900),
  );
  await four("page-closed");
}
