// An organization's agents finish a change in its repository, approve it and leave the Merge to a person (githost#1207),
// walked on a served githost: ines, whose agents they are, has it on her Home and can merge it from there; mara, who
// owns the organization too, isn't told of it; and it leaves ines's Home once it's merged, closed, or no longer hers to
// merge. The agents are at rest, so it shows about a minute after the approval. Only made-up people and work, no model.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-organization-changes.ts
import type { Page } from "playwright-core";
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

export const minutes = 12;

const REPO = "kelp/beds";
const MINUTE = 60_000;

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
const nap = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

export default async function walk(w: Walk): Promise<void> {
  const { page, context, base, seed, shot, check } = w;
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
  const mara = seed.token;

  await must(mara, "PUT", "/api/admin/accounts/ines", { token: false });
  const link = await must(seed.session, "POST", "/api/admin/signin/links", {
    login: "ines",
  });
  const ines = await signInByLink(base, String(link["url"]), "ines", "ines");
  await must(mara, "POST", "/api/v3/admin/organizations", { login: "kelp" });
  await must(mara, "POST", "/api/v3/orgs/kelp/repos", {
    name: "beds",
    private: true,
    auto_init: true,
  });
  const rank = (role: string): Promise<unknown> =>
    must(mara, "PUT", "/api/admin/orgs/kelp/members/ines", { role });
  const mayInRepo = async (permission: string): Promise<void> => {
    const r = await ask(
      mara,
      "PUT",
      `/api/v3/repos/${REPO}/collaborators/ines`,
      { permission },
    );
    check(`ines has ${permission} there`, r.status === 204, r.status);
  };
  // Only an owner makes an organization's agent, so ines is one for as long as that takes.
  await rank("owner");
  for (const name of ["kelp-hand", "kelp-lead"])
    await must(ines.token, "POST", "/api/v3/orgs/kelp/agents", {
      name,
      repositories: [REPO],
      role: "write",
    });
  // They run on the organization's own computer, which mara added: one goes with whoever added it.
  const computer = await playComputer(
    {
      base,
      check,
      api: (method, path, body) => ask(mara, method, `/api/v3${path}`, body),
    },
    "kelp",
    "boathouse",
    4,
    "organization",
  );
  const { team } = computer;
  const hand = await computer.start("kelp-hand");
  const lead = await computer.start("kelp-lead");
  await rank("member");
  await mayInRepo("push");

  const opens = async (branch: string, title: string): Promise<number> => {
    await tool(team, hand, "commit_files", {
      repo: REPO,
      branch,
      from: "main",
      message: title,
      edits: [{ path: `${branch}.md`, base: null, content: `${title}.\n` }],
    });
    return Number(
      (
        await tool(team, hand, "open_pull_request", {
          repo: REPO,
          head: branch,
          base: "main",
          title,
          body: "What was asked for.",
        })
      )["number"],
    );
  };
  const approves = async (number: number): Promise<void> => {
    const read = await must(
      lead,
      "GET",
      `/api/v3/repos/${REPO}/pulls/${String(number)}`,
    );
    await tool(team, lead, "review_pull_request", {
      repo: REPO,
      number,
      event: "APPROVE",
      commit_id: String(Reflect.get(Object(read["head"]), "sha")),
      base: String(Reflect.get(Object(read["base"]), "ref")),
      body: "Looks right to me. I'm not merging it: that's yours.",
    });
  };
  const TIDES = "Add the tide table";
  const ROPES = "List the ropes to replace";
  const BUOYS = "Paint the buoys orange";
  const tides = await opens("tides", TIDES);
  const ropes = await opens("ropes", ROPES);
  const buoys = await opens("buoys", BUOYS);
  for (const n of [tides, ropes, buoys]) await approves(n);
  const approvedAt = Date.now();
  await turn(team, hand, "kelp-hand", "over");
  await turn(team, lead, "kelp-lead", "over");

  // ines in this window, and mara in one of her own.
  const browser = context.browser();
  if (browser === null) throw new Error("no browser");
  const other = await browser.newContext();
  await other.addCookies([
    { name: "githost_session", value: seed.session, url: base },
  ]);
  const maras = await other.newPage();
  await context.addCookies([
    { name: "githost_session", value: ines.session, url: base },
  ]);
  for (const p of [page, maras]) p.setDefaultTimeout(60_000);

  const row = (p: Page, title: string) =>
    p.locator(".wt-row, .wt-lines li").filter({ hasText: title });
  const home = async (p: Page): Promise<string> => {
    await p.goto(`${base}/`, { waitUntil: "domcontentloaded" });
    return flat(await p.locator("main").innerText());
  };
  const until = async (
    what: string,
    title: string,
    there: boolean,
    most = MINUTE,
  ): Promise<void> => {
    const end = Date.now() + most;
    let said = await home(page);
    while ((await row(page, title).count()) > 0 !== there && Date.now() < end) {
      await nap(2_000);
      said = await home(page);
    }
    check(
      what,
      (await row(page, title).count()) > 0 === there,
      said.slice(0, 900),
    );
  };
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(300);
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
      }
    await page.emulateMedia({ colorScheme: "light" });
  };

  await until("ines's Home has it", TIDES, true, 3 * MINUTE);
  console.log(
    `It showed ${String(Math.round((Date.now() - approvedAt) / 1000))} s after the last approval`,
  );
  for (const title of [ROPES, BUOYS])
    check(`and "${title}"`, (await row(page, title).count()) > 0);
  const said = flat(await row(page, TIDES).first().innerText());
  check(
    "it says that it's hers to merge, and who approved it",
    /Ready for you to merge/.test(said) && /kelp-lead/.test(said),
    said,
  );
  console.log(`ines's Home: ${(await home(page)).slice(0, 1200)}`);
  await four("waits");
  const hers = await home(maras);
  check(
    "mara, whose agents they aren't, isn't told of it",
    ![TIDES, ROPES, BUOYS].some((t) => hers.includes(t)),
    hers.slice(0, 900),
  );

  // The lists say what Home says.
  for (const path of [`/${REPO}/pulls`, "/pulls"]) {
    await page.goto(`${base}${path}`, { waitUntil: "domcontentloaded" });
    const its = flat(
      await page.locator(".pull-row").filter({ hasText: TIDES }).innerText(),
    );
    check(
      `${path} says that she can merge it`,
      /You can merge/.test(its) && !/for kelp-lead to merge/.test(its),
      its,
    );
    await four(path === "/pulls" ? "list-all" : "list-repo");
  }

  // From Home to merged.
  await page.setViewportSize({ width: 390, height: 844 });
  await home(page);
  const go = row(page, TIDES)
    .first()
    .getByRole("link", { name: "Look and merge" });
  await go.scrollIntoViewIfNeeded();
  await page.goto(new URL((await go.getAttribute("href")) ?? "", base).href);
  const pull = flat(await page.locator("main").innerText());
  check(
    "it opens the change, whose page says so too",
    page.url().endsWith(`/pull/${String(tides)}`) &&
      /You can merge it/.test(pull),
    pull.slice(0, 600),
  );
  await four("pull");
  await must(
    ines.token,
    "PUT",
    `/api/v3/repos/${REPO}/pulls/${String(tides)}/merge`,
    {},
  );
  await until("merged, it's gone", TIDES, false);
  await must(mara, "PATCH", `/api/v3/repos/${REPO}/pulls/${String(ropes)}`, {
    state: "closed",
  });
  await until("closed by somebody else, it's gone", ROPES, false);
  await until("the third is still there", BUOYS, true);
  await mayInRepo("pull");
  await until("no longer hers to merge, it's gone", BUOYS, false);
  await four("after");
  await other.close();
}
