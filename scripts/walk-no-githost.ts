// An agent whose tools never signed in to githost on its computer (githost#1009), on every page that shows how agents are:
// it isn't resting, and each says what to do. Its computer says so as it's woken, as githost-runner does.
//
//   node scripts/look.ts --walk scripts/walk-no-githost.ts
import type { Walk } from "./look.ts";

const LOGIN = "harbor/floor-rate";
const SHORT = "floor-rate";
const REFUSED = {
  ok: false,
  error:
    "githost's tools there never asked for its sign-in, on a second try too",
  cause: "no-githost",
};

const PAGES: readonly (readonly [name: string, path: string])[] = [
  ["home", "/"],
  ["agents", "/agents"],
  ["tree", "/agents/tree"],
  ["find", `/agents/find?name=${SHORT}`],
  ["stopped", "/agents/stopped"],
  ["restarted", `/agents/restarted?agent=${LOGIN}&since=0`],
  ["page", `/agents/${LOGIN}`],
  ["messages", `/agents/${LOGIN}/messages`],
];
/** Where there's room for what puts it right. */
const REMEDY: ReadonlySet<string> = new Set([
  "home",
  "agents",
  "find",
  "restarted",
  "page",
]);

const SAYS = `(() => {
  const main = document.querySelector("main") ?? document.body;
  const text = (e) => e.innerText.replace(/\\s+/g, " ").slice(0, 900);
  const rows = new Set([...main.querySelectorAll("a, h3")].filter((a) => /(^|\\/)floor-rate\\b/.test(a.innerText.trim())).map((a) => a.closest("li, tr, article") ?? a));
  return rows.size === 0 ? "(no row) " + text(main) : [...rows].map(text).join(" || ");
})()`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const its = seed.sessions[SHORT];
  const runner = seed.runner?.token;
  if (its === undefined || runner === undefined)
    throw new Error("the seed made no computer, or no session of its");
  const post = async (
    path: string,
    token: string,
    body: unknown,
  ): Promise<Record<string, unknown>> => {
    const r = await fetch(`${base}/api${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`POST ${path}: ${String(r.status)} ${text}`);
    return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
  };
  await post(`/v3/users/${LOGIN}/messages`, seed.token, {
    text: "Does the rate limit hold for role askers too?",
  });
  let refused = false;
  for (let left = 180; left > 0 && !refused; left--) {
    const { job } = (await post("/runner/jobs/take", runner, { wait: 0 })) as {
      job?: { id: number; kind: string; session?: string } | null;
    };
    if (job == null) {
      await page.waitForTimeout(500);
      continue;
    }
    refused = job.session === its && job.kind === "wake";
    await post(
      `/runner/jobs/${String(job.id)}/ack`,
      runner,
      refused ? REFUSED : { ok: true, kept: [] },
    );
  }
  check("its computer said why it can't work there", refused);
  await page.waitForTimeout(8000);

  for (const [name, path] of PAGES) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(base + path);
    const says = await page.evaluate<string>(SAYS);
    console.log(`${name} says: ${says}`);
    if (name !== "tree")
      check(`${name} doesn't say it's resting`, !/resting/i.test(says), says);
    check(
      `${name} doesn't say that a message is on its way`,
      !/on its way|brings it back|wakes it/i.test(says),
      says,
    );
    if (REMEDY.has(name))
      check(
        `${name} says what to do first`,
        /update githost-runner/i.test(says),
        says,
      );
    await shot(`${name}-1440-light`);
    await page.setViewportSize({ width: 390, height: 900 });
    await page.emulateMedia({ colorScheme: "dark" });
    const wide = await page.evaluate<number>(
      "document.documentElement.scrollWidth - innerWidth",
    );
    check(`${name} fits 390`, wide <= 0, wide);
    const row = page.getByRole("link", { name: SHORT }).first();
    if ((await row.count()) > 0) await row.scrollIntoViewIfNeeded();
    await shot(`${name}-390-dark`);
  }
}
