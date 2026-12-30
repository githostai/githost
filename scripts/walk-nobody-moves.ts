// A change that an agent finished and that waits for another agent, who never comes (githost#1197), walked on a served githost:
// after an hour, ines's Home says that it stands still and whom it waits for. The hour is put into what's stored, with
// githost stopped. Only made-up people and work, and no model.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-nobody-moves.ts
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

export const minutes = 20;

const REPO = "ines/fair";
const PLACE = "Move the fair to the riverside meadow";
const MINUTE = 60_000;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
const nap = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

/** Every open pull request that has waited since a moment ago has done so for an hour and a minute more. How many. */
function hourPasses(state: string): number {
  let moved = 0;
  for (const name of readdirSync(state, {
    recursive: true,
    encoding: "utf8",
  })) {
    if (!name.endsWith(".sqlite")) continue;
    const db = new DatabaseSync(join(state, name));
    try {
      const holds = (table: string, column: string): boolean =>
        db
          .prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?")
          .get(table, column) !== undefined;
      // Home's own list of what waits for whom (a repository has a table by that name too, of what reviewers said).
      if (holds("reviews", "waiting_since"))
        moved += Number(
          db
            .prepare(
              "UPDATE reviews SET waiting_since = waiting_since - ?1, updated_at = updated_at - ?1 WHERE title = ?2 AND state = 'open'",
            )
            .run(61 * MINUTE, PLACE).changes,
        );
      // The change itself, in its repository, which its page reads.
      if (holds("issues", "title") && holds("issues", "updated_at"))
        moved += Number(
          db
            .prepare(
              "UPDATE issues SET updated_at = updated_at - ?1 WHERE title = ?2",
            )
            .run(61 * MINUTE, PLACE).changes,
        );
    } finally {
      db.close();
    }
  }
  return moved;
}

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
  const place = await opens("fair-place", REPO, "PLACE.md", PLACE);
  await as("fair-place", "update_pull_request", {
    repo: REPO,
    number: place,
    reviewers: ["ines/fair-lead"],
  });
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
  computer.drop();
  let moved = 0;
  await w.whileDown((state) => {
    moved = hourPasses(state);
  });
  check(
    "an hour has passed for it, on Home and in its repository",
    moved > 1,
    moved,
  );
  await computer.connect();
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
  await page.setViewportSize({ width: 390, height: 844 });
  const title = await row.locator(".us-title").boundingBox();
  check(
    "a phone has its title in two lines at most",
    title !== null && title.height < 60,
    title?.height,
  );
  await four("still");
  await page.setViewportSize({ width: 390, height: 844 });
  await row.getByRole("link", { name: /^Look at it/ }).click();
  await page.waitForURL(`**/pull/${String(place)}`);
  const next = page.locator(".next");
  // At work, fair-lead may be on this very review: the page doesn't call it late, as Home doesn't.
  await turn(computer.team, token["fair-lead"] ?? "", "fair-lead", "working");
  await nap(3_000);
  await page.reload();
  const meanwhile = flat(await next.innerText());
  check(
    "while fair-lead is at work, the page waits for it",
    !/nothing has happened|Ask fair-lead again/.test(meanwhile) &&
      /fair-lead/.test(meanwhile),
    meanwhile,
  );
  await turn(computer.team, token["fair-lead"] ?? "", "fair-lead", "over");
  await computer.sleep("fair-lead");
  // Asleep, it's woken once for the first request, which it never read. It takes a turn, says nothing of it, and sleeps again.
  const wakes = (): number =>
    computer.told("fair-lead").filter((kind) => kind === "wake").length;
  for (let i = 0; i < 30 && wakes() === 0; i++) await nap(1_000);
  await turn(computer.team, token["fair-lead"] ?? "", "fair-lead", "working");
  await turn(computer.team, token["fair-lead"] ?? "", "fair-lead", "over");
  await computer.sleep("fair-lead");
  await nap(5_000);
  const before = wakes();
  // That it rests reaches the account's list of agents a little later, and the page's two lines ask in the browser.
  const main = page.locator("main");
  const settled = async (): Promise<boolean> =>
    (await next.innerText()).includes("nothing has happened here") &&
    !/fair-lead is working|It is working/.test(flat(await main.innerText()));
  const since = Date.now();
  for (let i = 0; i < 12; i++) {
    await page.reload();
    await nap(5_000);
    if (await settled()) break;
  }
  console.log(
    `the page knew that fair-lead rests after ${String(Math.round((Date.now() - since) / 1000))} s`,
  );
  // Told that nobody's coming, she finds there what she can do about it: look and merge it herself, or ask once more.
  const told = flat(await next.innerText());
  check(
    "its page says that the review hasn't come, and that she can merge it",
    /Look at what changed\. If it's right, merge it\. If it isn't, say what to change\. fair-lead was asked for a review, and nothing has happened here for 1 hour\./.test(
      told.replaceAll("’", "'"),
    ),
    told,
  );
  const all = flat(await main.innerText());
  check(
    "and nothing on the page says that fair-lead is working",
    !/fair-lead is working|It is working/.test(all),
    /.{0,80}is working.{0,80}/.exec(all)?.[0],
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.evaluate("scrollTo(0, 0)");
      await page.waitForTimeout(400);
      await shot(`page-${String(width)}-${colorScheme}`);
      await shot(`page-whole-${String(width)}-${colorScheme}`, true);
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`its page fits ${String(width)}`, over <= 0, over);
    }
  await next.getByRole("button", { name: "Ask fair-lead again" }).click();
  await page.waitForLoadState("domcontentloaded");
  await page
    .getByText("This still waits for your review.")
    .first()
    .waitFor({ timeout: 30_000 });
  const after = flat(await next.innerText());
  check(
    "asked again, it's fair-lead's turn once more",
    /Ready for fair-lead to review/.test(after),
    after,
  );
  await shot("asked-again-390");
  for (let i = 0; i < 30 && wakes() === before; i++) await nap(1_000);
  check(
    "and fair-lead, asleep, is woken for it",
    wakes() === before + 1,
    computer.told("fair-lead"),
  );
  await nap(5_000);
  said = await home();
  check("she asked again, so it has moved", (await row.count()) === 0, said);
}
