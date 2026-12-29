// A change that an agent finished and that waits for another agent, who never comes (githost#1197), walked on a served githost:
// after an hour, ines's Home says that it stands still and whom it waits for. The hour is a real one, so the walk is as
// long. Only made-up people and work, and no model.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-nobody-moves.ts
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

/** An hour of them is the wait. */
export const minutes = 80;

const REPO = "ines/fair";
const MINUTE = 60_000;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
const nap = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(120_000);
  const ask = async (
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ readonly status: number; readonly body: unknown }> => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    return {
      status: r.status,
      body: text === "" ? undefined : (JSON.parse(text) as unknown),
    };
  };
  const must = async (
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> => {
    const r = await ask(token, method, path, body);
    if (r.status >= 300)
      throw new Error(
        `${method} ${path}: ${String(r.status)} ${JSON.stringify(r.body).slice(0, 300)}`,
      );
    return { ...(r.body as object) };
  };
  await must(seed.token, "PUT", "/api/admin/accounts/ines", { token: false });
  const link = await must(seed.session, "POST", "/api/admin/signin/links", {
    login: "ines",
  });
  // A new account, so nothing else waits for her and each row shows whole.
  const { token: ines, session } = await signInByLink(
    base,
    String(link["url"]),
    "ines",
    "ines",
  );
  await w.context.addCookies([
    { name: "githost_session", value: session, url: base },
  ]);
  for (const repo of [REPO])
    await must(ines, "POST", "/api/v3/user/repos", {
      name: repo.split("/")[1],
      auto_init: true,
      private: true,
    });
  // Her own, on a made-up computer.
  const computer = await playComputer(
    {
      base,
      check,
      api: (method, path, body) => ask(ines, method, `/api/v3${path}`, body),
    },
    "ines",
    "fair-desk",
    4,
  );
  const token: Record<string, string> = {};
  for (const name of ["fair-place", "fair-lead"]) {
    await must(ines, "POST", "/api/v3/user/agents", {
      name,
      repositories: [REPO],
      role: "write",
    });
    token[name] = await computer.start(name);
  }
  const as = (
    name: string,
    call: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> =>
    tool(computer.team, token[name] ?? "", call, args);
  const opens = async (
    name: string,
    repo: string,
    path: string,
    title: string,
  ): Promise<number> => {
    await as(name, "commit_files", {
      repo,
      branch: path.toLowerCase().replace(".md", ""),
      from: "main",
      message: title,
      edits: [{ path, base: null, content: `${title}.\n` }],
    });
    const made = await as(name, "open_pull_request", {
      repo,
      head: path.toLowerCase().replace(".md", ""),
      base: "main",
      title,
      body: "What was asked for.",
    });
    return Number(made["number"]);
  };
  const PLACE = "Move the fair to the riverside meadow";
  const place = await opens("fair-place", REPO, "PLACE.md", PLACE);
  await as("fair-place", "update_pull_request", {
    repo: REPO,
    number: place,
    reviewers: ["ines/fair-lead"],
  });
  const movedAt = Date.now();
  for (const name of Object.keys(token))
    await turn(computer.team, token[name] ?? "", name, "over");

  const home = async (): Promise<string> => {
    await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
    return flat(await page.locator("main").innerText());
  };
  const row = page.locator(".us-row").filter({ hasText: PLACE });
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        // What waits is under what's gone wrong, past the first screen.
        await page.evaluate(
          "[...document.querySelectorAll('h2')].find((h) => h.textContent.includes('Standing still'))?.scrollIntoView()",
        );
        await page.waitForTimeout(400);
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
      }
  };

  await nap(10_000);
  const first = await home();
  check(
    "asked of another agent, it isn't hers yet",
    (await row.count()) === 0 && !/hasn't moved/.test(first),
    first.slice(0, 500),
  );
  // An hour, as nobody could hurry it.
  while (Date.now() < movedAt + 60 * MINUTE + 5_000) await nap(20_000);
  let said = await home();
  for (let i = 0; i < 10 && (await row.count()) === 0; i++) {
    await nap(5_000);
    said = await home();
  }
  console.log(`Home: ${said.slice(0, 1500)}`);
  check(
    "after an hour it's there, with whom it waits for",
    (await row.count()) === 1 &&
      /waits for a review by fair-lead/.test(flat(await row.innerText())),
    said.slice(0, 900),
  );
  check(
    "and the first line says so",
    /1 change hasn't moved for an hour/.test(said) &&
      !/Nothing's waiting for you/.test(said),
    said.slice(0, 300),
  );
  await four("still");
  await page.setViewportSize({ width: 390, height: 844 });
  await row.getByRole("link", { name: /^Look at it/ }).click();
  await page.waitForURL(`**/pull/${String(place)}`);
  await must(
    ines,
    "POST",
    `/api/v3/repos/${REPO}/issues/${String(place)}/comments`,
    { body: "I'll look at it tonight." },
  );
  await nap(5_000);
  said = await home();
  check("she wrote there, so it has moved", (await row.count()) === 0, said);
}
