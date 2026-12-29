// Agents finish a change, approve it and leave the Merge to the person whose repository it's in (githost#1197), walked on
// a served githost: mara's Home has it, whoever's agents they are, still has it once she has read it and thanked them,
// and loses it when it's merged, sent back, closed or no longer merges cleanly. Another person's agents show ten minutes
// after the approval, so the walk takes about a quarter of an hour. Only made-up people and work, and no model.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-yours-to-merge.ts
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

/** Ten of them are the wait after an approval. */
export const minutes = 25;

const NAME = "bakery";
const REPO = `mara/${NAME}`;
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
  const mara = seed.token;
  const team = { base, runner: "", sessions: {} };

  await must(mara, "POST", "/api/v3/user/repos", {
    name: NAME,
    auto_init: true,
    private: true,
  });
  await must(mara, "PUT", "/api/admin/accounts/ines", { token: false });
  const link = await must(seed.session, "POST", "/api/admin/signin/links", {
    login: "ines",
  });
  const ines = await signInByLink(base, String(link["url"]), "ines", "ines");

  /** Gives `login` a role in mara's repository, who takes it with one of `tokens`. */
  const asksIn = async (
    login: string,
    ...tokens: readonly string[]
  ): Promise<void> => {
    const r = await ask(
      mara,
      "PUT",
      `/api/v3/repos/${REPO}/collaborators/${encodeURIComponent(login)}`,
      { permission: "push" },
    );
    let isIn = r.status === 204;
    if (r.status === 201) {
      const id = String(Reflect.get(Object(r.body), "id"));
      for (const token of tokens) {
        const took = await ask(
          token,
          "PATCH",
          `/api/v3/user/repository_invitations/${id}`,
        );
        isIn = took.status < 300;
        if (isIn) break;
      }
    }
    check(`${login} has a role there`, isIn, r.status);
  };
  /** Another person's agent, with a role in mara's repository. */
  const theirs = async (name: string): Promise<string> => {
    const made = await must(ines.token, "POST", "/api/v3/user/agents", {
      name,
    });
    const token = String(made["token"]);
    await asksIn(`ines/${name}`, token, ines.token);
    return token;
  };
  const opens = async (
    token: string,
    branch: string,
    title: string,
    path = `${branch}.md`,
  ): Promise<number> => {
    await tool(team, token, "commit_files", {
      repo: REPO,
      branch,
      from: "main",
      message: title,
      edits: [{ path, base: null, content: `${title}.\n` }],
    });
    return Number(
      (
        await tool(team, token, "open_pull_request", {
          repo: REPO,
          head: branch,
          base: "main",
          title,
          body: "What was asked for.",
        })
      )["number"],
    );
  };
  /** Approves what it read: the commit and the branch it goes into, as githost asks of an agent. */
  const approves = async (token: string, number: number): Promise<void> => {
    const read = await must(
      token,
      "GET",
      `/api/v3/repos/${REPO}/pulls/${String(number)}`,
    );
    await tool(team, token, "review_pull_request", {
      repo: REPO,
      number,
      event: "APPROVE",
      commit_id: String(Reflect.get(Object(read["head"]), "sha")),
      base: String(Reflect.get(Object(read["base"]), "ref")),
      body: "Looks right to me. I'm not merging it: that's yours.",
    });
  };

  // An agent may do no more there than the person it works for.
  await asksIn("ines", ines.token);
  const hand = await theirs("bun-hand");
  const lead = await theirs("bun-lead");
  const closedDay = await opens(
    hand,
    "closed-day",
    "Say on the front page that we're closed on Mondays",
  );
  const prices = await opens(hand, "prices", "Put the new prices on the menu");
  const photo = await opens(hand, "photo", "Swap the photo of the window");
  const hours = await opens(hand, "hours", "Set the summer hours", "HOURS.md");
  const early = await opens(hand, "early", "Draw a map to the bakery");
  for (const n of [closedDay, prices, photo, hours]) await approves(lead, n);
  const approvedAt = Date.now();

  // mara's own: a lead and its helper, on a made-up computer, who both stop.
  const computer = await playComputer(
    {
      base,
      check,
      api: (method, path, body) => ask(mara, method, `/api/v3${path}`, body),
    },
    "mara",
    "oven-desk",
    4,
  );
  const own: Record<string, string> = {};
  for (const name of ["oven-lead", "oven-hand"]) {
    await must(mara, "POST", "/api/v3/user/agents", {
      name,
      repositories: [REPO],
      role: "write",
    });
    own[name] = await computer.start(name);
  }
  const cakes = await opens(
    own["oven-hand"] ?? "",
    "cakes",
    "List the cakes to order ahead",
  );
  await turn(computer.team, own["oven-hand"] ?? "", "oven-hand", "over");
  await approves(own["oven-lead"] ?? "", cakes);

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

  await home();
  const MONDAYS = "closed on Mondays";
  check("just approved, it waits for nobody yet", !(await waits(MONDAYS)));
  check(
    "nor does her own while its lead is in a turn",
    !(await waits("List the cakes")),
  );
  await turn(computer.team, own["oven-lead"] ?? "", "oven-lead", "over");
  await until(
    "her own agents' shows once both have stopped",
    "List the cakes",
    true,
    4 * MINUTE,
  );
  check(
    "long before the ten minutes are over",
    Date.now() - approvedAt < 9 * MINUTE,
    Math.round((Date.now() - approvedAt) / 1000),
  );
  await until(
    "another person's agents' shows after ten minutes",
    MONDAYS,
    true,
    Math.max(MINUTE, approvedAt + 12 * MINUTE - Date.now()),
  );
  check(
    "and not before",
    Date.now() - approvedAt >= 10 * MINUTE,
    Math.round((Date.now() - approvedAt) / 1000),
  );
  for (const title of ["new prices", "Swap the photo", "summer hours"])
    check(`so does "${title}"`, await waits(title));
  check("one nobody approved doesn't", !(await waits("Draw a map")), early);
  const said = flat(await row(MONDAYS).first().innerText());
  check(
    "it says that it's hers to merge, and who approved it",
    /Ready for you to merge/.test(said) && /ines\/bun-lead/.test(said),
    said,
  );
  console.log(`Home: ${(await home()).slice(0, 1500)}`);
  await four("waits");

  // She reads it, thanks them, and forgets to merge it.
  await page.goto(`${base}/${REPO}/pull/${String(closedDay)}`);
  await must(
    mara,
    "POST",
    `/api/v3/repos/${REPO}/issues/${String(closedDay)}/comments`,
    { body: "Looks lovely, thank you!" },
  );
  await nap(5_000);
  await home();
  check("read and thanked for, it still waits", await waits(MONDAYS));

  // One sent back, one closed, one whose lines main has changed since.
  await must(
    mara,
    "POST",
    `/api/v3/repos/${REPO}/pulls/${String(prices)}/reviews`,
    { event: "REQUEST_CHANGES", body: "The rolls are 40 cents." },
  );
  await must(mara, "PATCH", `/api/v3/repos/${REPO}/pulls/${String(photo)}`, {
    state: "closed",
  });
  await must(mara, "PUT", `/api/v3/repos/${REPO}/contents/HOURS.md`, {
    message: "Winter hours",
    content: Buffer.from("From 8 to 4.\n").toString("base64"),
  });
  await until("sent back, it's gone", "new prices", false);
  await until("closed, it's gone", "Swap the photo", false);
  await until(
    "with a conflict, it's its author's for another ten minutes",
    "summer hours",
    false,
  );

  // From Home to merged, with what the page offers.
  await page.setViewportSize({ width: 390, height: 844 });
  await home();
  await row(MONDAYS)
    .first()
    .getByRole("link", { name: "Look and merge" })
    .click();
  await page.waitForURL(`**/pull/${String(closedDay)}`);
  await shot("pull-390");
  const next = flat(await page.locator("main").innerText());
  check(
    "the page it opens says so too",
    /You can merge it/.test(next) && !/for bun-lead to merge/.test(next),
    next.slice(0, 600),
  );
  const merge = page.getByRole("button", { name: /merge/i }).first();
  console.log(`The button there: ${flat(await merge.innerText())}`);
  await merge.click();
  await nap(3_000);
  let state = "";
  for (let i = 0; i < 10 && state !== "closed"; i++) {
    const confirm = page.getByRole("button", { name: /^(confirm|merge)/i });
    if ((await confirm.count()) > 0)
      await confirm
        .first()
        .click({ timeout: 5_000 })
        .catch(() => undefined);
    await nap(2_000);
    state = String(
      (
        await must(
          mara,
          "GET",
          `/api/v3/repos/${REPO}/pulls/${String(closedDay)}`,
        )
      )["state"],
    );
  }
  check("two presses on a phone merge it", state === "closed", state);
  await until("merged, it's gone", MONDAYS, false);
  await must(
    mara,
    "PUT",
    `/api/v3/repos/${REPO}/pulls/${String(cakes)}/merge`,
    {},
  );
  await until("her own agents' too, once merged", "List the cakes", false);
  await four("merged");
}
