// Changes that agents handed over and that something came in the way of (githost#1197), walked on a served githost: another
// change goes in first, and ines's Home still has them, says what's wrong and sees to it in one press. A change that its
// agent both asks about and wants looked at is one row. Her own agents, so nothing waits ten minutes. Only made-up
// people and work, and no model.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-in-the-way.ts
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

export const minutes = 25;

const REPO = "ines/fair";
/** Its rules want a branch up to date before it's merged. */
const STRICT = "ines/cellar";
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
  for (const repo of [REPO, STRICT])
    await must(ines, "POST", "/api/v3/user/repos", {
      name: repo.split("/")[1],
      auto_init: true,
      private: true,
    });
  const writes = async (
    repo: string,
    path: string,
    text: string,
  ): Promise<void> => {
    const was = await ask(
      ines,
      "GET",
      `/api/v3/repos/${repo}/contents/${path}`,
    );
    const sha: unknown = Reflect.get(Object(was.body), "sha");
    await must(ines, "PUT", `/api/v3/repos/${repo}/contents/${path}`, {
      message: `Write ${path}`,
      content: Buffer.from(text).toString("base64"),
      ...(was.status === 200 ? { sha } : {}),
    });
  };

  // Her own: three who make changes and one who approves, on a made-up computer.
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
  for (const name of ["fair-hours", "fair-place", "fair-cook", "fair-lead"]) {
    await must(ines, "POST", "/api/v3/user/agents", {
      name,
      repositories: [REPO, STRICT],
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
  const pull = (repo: string, number: number) =>
    must(ines, "GET", `/api/v3/repos/${repo}/pulls/${String(number)}`);
  const headOf = async (repo: string, number: number): Promise<string> =>
    String(Reflect.get(Object((await pull(repo, number))["head"]), "sha"));
  const approves = async (repo: string, number: number): Promise<void> => {
    await as("fair-lead", "review_pull_request", {
      repo,
      number,
      event: "APPROVE",
      commit_id: await headOf(repo, number),
      base: "main",
      body: "Looks right to me. I'm not merging it: that's yours.",
    });
  };
  const asksReview = (name: string, number: number) =>
    as(name, "update_pull_request", {
      repo: REPO,
      number,
      reviewers: ["ines"],
    });

  const HOURS = "Open the fair from 9 to 6";
  const PLACE = "Move the fair to the riverside meadow";
  const FOOD = "Put the food stalls by the gate";
  const WINE = "List the wines by year";
  const hours = await opens("fair-hours", REPO, "HOURS.md", HOURS);
  await approves(REPO, hours);
  const place = await opens("fair-place", REPO, "PLACE.md", PLACE);
  await asksReview("fair-place", place);
  const food = await opens("fair-cook", REPO, "FOOD.md", FOOD);
  await as("fair-cook", "comment", {
    repo: REPO,
    number: food,
    body: "@ines shall the stalls face the gate or the river? I've drawn them facing the gate.",
    asks: true,
  });
  await asksReview("fair-cook", food);
  const wine = await opens("fair-hours", STRICT, "WINE.md", WINE);
  await must(ines, "PUT", `/api/v3/repos/${STRICT}/branches/main/protection`, {
    required_status_checks: { strict: true, contexts: ["ci"] },
    enforce_admins: false,
    required_pull_request_reviews: null,
    restrictions: null,
  });
  await must(
    ines,
    "POST",
    `/api/v3/repos/${STRICT}/statuses/${await headOf(STRICT, wine)}`,
    { state: "success", context: "ci" },
  );
  await approves(STRICT, wine);
  for (const name of Object.keys(token))
    await turn(computer.team, token[name] ?? "", name, "over");

  /** The titles of what waits, on Home as it's opened now. */
  const row = (title: string) =>
    page.locator(".wt-row, .wt-lines li").filter({ hasText: title });
  const waits = async (title: string): Promise<boolean> =>
    (await row(title).count()) > 0;
  const home = async (): Promise<string> => {
    await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
    return flat(await page.locator("main").innerText());
  };
  const until = async (
    what: string,
    title: string,
    there: boolean,
    most = 60_000,
  ): Promise<void> => {
    const end = Date.now() + most;
    let said = await home();
    while ((await waits(title)) !== there && Date.now() < end) {
      await nap(3_000);
      said = await home();
    }
    check(what, (await waits(title)) === there, said.slice(0, 900));
  };
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        // What waits is under what's gone wrong, past the first screen.
        await page.evaluate(
          "[...document.querySelectorAll('h2')].find((h) => h.textContent.includes('Waiting for you'))?.scrollIntoView()",
        );
        await page.waitForTimeout(400);
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
      }
  };

  const says = async (
    what: string,
    title: string,
    words: RegExp,
    most: number,
  ): Promise<void> => {
    const end = Date.now() + most;
    let said = "";
    for (;;) {
      await home();
      said =
        (await row(title).count()) === 0
          ? ""
          : flat(await row(title).first().innerText());
      if (words.test(said) || Date.now() > end) break;
      await nap(3_000);
    }
    check(what, words.test(said), said);
  };
  await until("one she's asked to look at is there", PLACE, true);
  await until("one she's asked about is there", FOOD, true);
  check("and in one row", (await row(FOOD).count()) === 1);
  await says(
    "which has the question, and that she's asked to look",
    FOOD,
    /face the gate or the river.*which it asks you to look at and merge/,
    MINUTE,
  );
  await until("one approved is there", HOURS, true, 4 * MINUTE);

  // Something else goes in first.
  const inFirst = Date.now();
  await Promise.all([
    writes(STRICT, "CELLAR.md", "Keep the door shut.\n"),
    (async () => {
      await writes(REPO, "HOURS.md", "From 8 to 4.\n");
      await writes(REPO, "PLACE.md", "On the market square.\n");
      await writes(REPO, "FOOD.md", "By the bandstand.\n");
    })(),
  ]);
  const GONE =
    /Another change went in first, and this one doesn't fit any more/i;
  await says(
    "approved and in conflict, it says so, with who mends it",
    HOURS,
    /Approved, but another change went in first.*Ask fair-hours to fix it/,
    9 * MINUTE,
  );
  check(
    "once its agent has had five minutes to mend it",
    Date.now() - inFirst >= 5 * MINUTE,
    Math.round((Date.now() - inFirst) / 1000),
  );
  await says(
    "only asked for a review, it says so and nothing of an approval",
    PLACE,
    /(?<!Approved, but )another change went in first.*Ask fair-place to fix it/i,
    9 * MINUTE,
  );
  await says(
    "asked about too, its one row says it",
    FOOD,
    /face the gate or the river.*doesn't fit any more/,
    9 * MINUTE,
  );
  check("and is still one row", (await row(FOOD).count()) === 1);
  await says(
    "only behind, it can be brought up to date from here",
    WINE,
    /Bring it up to date/,
    2 * MINUTE,
  );
  console.log(`Home: ${(await home()).slice(0, 2500)}`);
  check("the words are design's", GONE.test(await home()));
  await four("in-the-way");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "light" });
  const press = async (title: string, name: RegExp): Promise<string> => {
    await home();
    await row(title).first().getByRole("button", { name }).click();
    await page.waitForURL("**/pull/**");
    await nap(2_000);
    return flat(await page.locator("main").innerText());
  };
  await computer.sleep("fair-place");
  await nap(3_000);
  const heard = computer.told("fair-place").length;
  const asked = await press(PLACE, /^Ask fair-place to fix it/);
  await shot("asked-390");
  check(
    "one press asks the agent, and the page says that she did",
    /You asked .*rebase/i.test(asked),
    asked.slice(0, 1500),
  );
  const comments = await ask(
    ines,
    "GET",
    `/api/v3/repos/${REPO}/issues/${String(place)}/comments`,
  );
  check(
    "in one comment",
    Array.isArray(comments.body) &&
      comments.body.filter((c) =>
        /Please rebase onto/.test(String(Reflect.get(Object(c), "body"))),
      ).length === 1,
    comments.body,
  );
  // A comment that names nobody left the agent asleep (githost#1200).
  for (let i = 0; i < 60 && computer.told("fair-place").length === heard; i++)
    await nap(1_000);
  check(
    "and it wakes the agent",
    computer.told("fair-place").slice(heard).includes("wake"),
    computer.told("fair-place"),
  );
  await until("asked, it's the agent's again", PLACE, false);
  const before = await headOf(STRICT, wine);
  await press(WINE, /^Bring it up to date/);
  await shot("updated-390");
  let after = before;
  for (let i = 0; i < 20 && after === before; i++) {
    await nap(2_000);
    after = await headOf(STRICT, wine);
  }
  check("the other press brings it up to date", after !== before, after);
  await until("which takes it off Home", WINE, false);
}
