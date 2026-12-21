// Stops an agent with everyone under it, signed in as mara on the seeded team (scripts/look.ts --walk):
// the confirmation counts them, one that somebody stopped by itself stays stopped, those whose runner
// never answers are named, and starting them again brings back the rest. Says how long it took, too.
import type { Walk } from "./look.ts";

/** How long the walk under an agent may take: it's the queue's. */
const WITHIN_MS = 90_000;

interface Stands {
  readonly done: boolean;
  readonly counts: Readonly<Record<string, number>>;
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const main = (): Promise<string> => page.locator("main").innerText();
  const says = async (what: string, words: string | RegExp): Promise<void> => {
    const text = await main();
    check(
      what,
      typeof words === "string" ? text.includes(words) : words.test(text),
      text.slice(0, 1500),
    );
  };
  const open = async (path: string): Promise<void> => {
    const r = await page.goto(base + path);
    check(`${path} opens`, r?.status() === 200, r?.status());
  };
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, false);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const api = async (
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
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return text === "" ? null : JSON.parse(text);
  };
  /** Wait until every agent under `path`'s top has been asked, and say how long that took. */
  const reached = async (what: string, path: string): Promise<Stands> => {
    const from = Date.now();
    let at = (await api("GET", path)) as Stands;
    while ((at.counts["waiting"] ?? 0) > 0 && Date.now() - from < WITHIN_MS) {
      await new Promise((d) => setTimeout(d, 200));
      at = (await api("GET", path)) as Stands;
    }
    check(
      `${what}: ${String(at.counts["agents"])} agents asked in ${String(Date.now() - from)} ms`,
      at.counts["waiting"] === 0,
      at,
    );
    return at;
  };

  const top = "/agents/harbor/platform-head";
  const suspended = "/users/harbor/platform-head/suspended";
  // One of them is stopped by itself first: it stays stopped when the others start again.
  await api("PUT", "/users/harbor/floor-queue/suspended", {
    reason: "Wait for the schema",
  });

  await open(top);
  await page.getByRole("button", { name: "More", exact: true }).first().click();
  await page.getByRole("link", { name: "Stop…" }).click();
  await page.waitForLoadState();
  await says("counts them", /\d+ agents are under it/);
  await four("confirm");
  await page.getByLabel(/^Why\?/).fill("Budget review");
  await page
    .getByRole("button", { name: /^Stop platform-head and the/ })
    .click();
  await page.waitForLoadState();
  check("goes to how it stands", page.url().endsWith(`${top}/stopped`));
  await reached("stop", suspended);
  await page.reload();
  await says("names those still finishing", "Still finishing on");
  await says("says who stays stopped", "floor-queue");
  await four("stopping");
  await open(`${top}/stopped?all=1`);
  await shot("everyone", true);
  await open(top);
  await says("says whom it was stopped with", "with everyone under it");
  await four("top");
  await open("/agents/harbor/floor-queue");
  await says("says both stops", "It was also stopped with platform-head");
  await four("both");
  await open("/agents?org=harbor");
  await four("list");

  await open(`${top}/stopped`);
  await page.getByRole("button", { name: /^Start \d+ agents? again/ }).click();
  await page.waitForLoadState();
  await reached("start", suspended);
  await page.reload();
  await says("leaves the one", "Still stopped");
  await says("says who started them", "You started them again");
  await four("started");
  await open("/agents/harbor/floor-queue");
  await says("it stays stopped", "Wait for the schema");

  // The whole team, from its lead: how long a big one takes (SEED_TAIL makes it bigger).
  const all = "/users/harbor/lead/suspended";
  const from = Date.now();
  await api("PUT", all, { everyone_below: true });
  check(`lead answered in ${String(Date.now() - from)} ms`, true);
  await reached("stop the team", all);
  // None of the seeded computers answers: after two minutes it says so.
  await new Promise((d) => setTimeout(d, 125_000));
  await open("/agents/harbor/lead/stopped");
  await says("says whose computers haven't answered", "answered");
  await four("silent");
  await api("DELETE", `${all}?everyone_below=true`);
  await reached("start the team", all);

  await open("/agents");
  await page.getByRole("button", { name: "More", exact: true }).first().click();
  await shot("menu");
  await page.getByRole("link", { name: "Stop all of my agents…" }).click();
  await page.waitForLoadState();
  await four("all-confirm");
}
