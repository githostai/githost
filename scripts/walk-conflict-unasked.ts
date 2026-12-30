// Two finished changes that another one put in conflict, and that Home alone would tell of (githost#1197), walked on a served
// githost: one that nobody was asked to review, and one that ines sent back. Neither wakes its agent. After an hour her Home says
// of each what's in its way, and "Ask … to rebase" on its page wakes its agent. The hour is put into what's stored. Only
// made-up people and work, and no model.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-conflict-unasked.ts
import type { Locator } from "playwright-core";
import { signInByLink } from "../tests/signin/claim.ts";
import { hourPasses } from "./hour-passes.ts";
import type { Walk } from "./look.ts";
import { hear, tool, turn } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

export const minutes = 20;

const REPO = "ines/fair";
const PLACE = "Move the fair to the riverside meadow";
const BAND = "Book the brass band for Sunday";
const flat = (text: string): string =>
  text.replace(/\s+/g, " ").replaceAll("’", "'").trim();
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
  const opens = async (
    name: string,
    path: string,
    title: string,
  ): Promise<number> => {
    const branch = path.toLowerCase().replace(".md", "");
    await tool(computer.team, token[name] ?? "", "commit_files", {
      repo: REPO,
      branch,
      from: "main",
      message: title,
      edits: [{ path, base: null, content: `${title}.\n` }],
    });
    const made = await tool(
      computer.team,
      token[name] ?? "",
      "open_pull_request",
      { repo: REPO, head: branch, base: "main", title, body: "As asked." },
    );
    return Number(made["number"]);
  };
  for (const name of ["fair-place", "fair-band"]) {
    await must(ines, "POST", "/api/v3/user/agents", {
      name,
      repositories: [REPO],
      role: "write",
    });
    token[name] = await computer.start(name);
  }
  const place = await opens("fair-place", "PLACE.md", PLACE);
  const band = await opens("fair-band", "BAND.md", BAND);
  await must(
    ines,
    "POST",
    `/api/v3/repos/${REPO}/pulls/${String(band)}/reviews`,
    {
      event: "REQUEST_CHANGES",
      body: "Saturday, please, not Sunday.",
    },
  );
  await nap(5_000);
  // Each hears what there is to hear, does nothing about it, and sleeps.
  for (const name of Object.keys(token)) {
    await hear(computer.team, token[name] ?? "");
    await turn(computer.team, token[name] ?? "", name, "over");
    await computer.sleep(name);
  }
  const wakes = (name: string): number =>
    computer.told(name).filter((kind) => kind === "wake").length;
  const slept = { place: wakes("fair-place"), band: wakes("fair-band") };
  for (const path of ["PLACE.md", "BAND.md"])
    await must(ines, "PUT", `/api/v3/repos/${REPO}/contents/${path}`, {
      message: `Write ${path}`,
      content: Buffer.from("Somebody else's line.\n").toString("base64"),
    });
  const fits = async (n: number): Promise<unknown> =>
    (await must(ines, "GET", `/api/v3/repos/${REPO}/pulls/${String(n)}`))[
      "mergeable"
    ];
  for (const n of [place, band]) {
    for (let i = 0; i < 20 && (await fits(n)) !== false; i++) await nap(1_500);
    check(`#${String(n)} is in conflict`, (await fits(n)) === false);
  }
  await nap(5_000);

  const home = async (): Promise<string> => {
    await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
    return flat(await page.locator("main").innerText());
  };
  const row = (title: string): Locator =>
    page.locator(".us-row").filter({ hasText: title });
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
      }
    await page.emulateMedia({ colorScheme: "light" });
  };

  computer.drop();
  let moved = 0;
  await w.whileDown((state) => {
    moved = hourPasses(state, [PLACE, BAND]);
  });
  check("an hour has passed for both", moved > 3, moved);
  await computer.connect();
  let said = await home();
  for (let i = 0; i < 10 && (await page.locator(".us-row").count()) < 2; i++) {
    await nap(5_000);
    said = await home();
  }
  console.log(`Home: ${said.slice(0, 1500)}`);
  check(
    "the first line says so, and not that nothing waits",
    /2 changes haven't moved for an hour/.test(said) &&
      !/Nothing's waiting for you/.test(said),
    said.slice(0, 300),
  );
  for (const [title, words] of [
    [PLACE, /fair-place isn't at work, and another change has put this one in/],
    [BAND, /fair-band was asked for changes, and another change has put this/],
  ] as const) {
    const has = (await row(title).count()) === 1;
    const its = has ? flat(await row(title).innerText()) : "";
    check(`"${title}" is there, with what's in its way`, words.test(its), its);
  }
  check(
    "neither agent was woken for the conflict",
    wakes("fair-place") === slept.place && wakes("fair-band") === slept.band,
    { slept, place: wakes("fair-place"), band: wakes("fair-band") },
  );
  await four("still");

  const touch = page.context().browser()?.browserType().name() === "webkit";
  const press = (it: Locator): Promise<void> => (touch ? it.tap() : it.click());
  for (const [title, number, name] of [
    [PLACE, place, "fair-place"],
    [BAND, band, "fair-band"],
  ] as const) {
    await page.setViewportSize({ width: 390, height: 844 });
    await home();
    await press(row(title).getByRole("link", { name: /^Look at it/ }));
    await page.waitForURL(`**/pull/${String(number)}`);
    await four(`${name}-page`);
    if (name === "fair-band") {
      const rows = flat(await page.locator(".station-card").innerText());
      check(
        "the card says the conflict, and who asked for changes",
        rows.includes("Conflicts with main") &&
          rows.includes("You asked for changes"),
        rows.slice(0, 500),
      );
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const button = page.getByRole("button", { name: `Ask ${name} to rebase` });
    await button.scrollIntoViewIfNeeded();
    await shot(`${name}-ask-390`);
    const before = wakes(name);
    await press(button);
    await page.getByText(`You asked ${name} to rebase`).waitFor();
    await shot(`${name}-asked-390`);
    for (let i = 0; i < 60 && wakes(name) === before; i++) await nap(1_000);
    check(`asked, ${name} is woken for it`, wakes(name) === before + 1, {
      before,
      told: computer.told(name),
    });
    const comments = await ask(
      ines,
      "GET",
      `/api/v3/repos/${REPO}/issues/${String(number)}/comments`,
    );
    const written = JSON.stringify(comments.body);
    check(
      name === "fair-band"
        ? "it's asked for the changes too, as it was sent back"
        : "it's asked for the rebase alone",
      /Please rebase onto/.test(written) &&
        /changes you were asked for/.test(written) === (name === "fair-band"),
      written.slice(0, 600),
    );
    for (let i = 0; i < 10; i++) {
      said = await home();
      if ((await row(title).count()) === 0) break;
      await nap(3_000);
    }
    check(
      `and "${title}" leaves Home`,
      (await row(title).count()) === 0,
      said.slice(0, 500),
    );
  }
  await computer.remove();
}
