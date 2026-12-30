// Three finished changes that nobody moves for an hour, on a deployed githost as a test account, with the hour really waited
// (githost#1197): one that another change put in conflict and nobody was asked to review, one in conflict that was sent back,
// and one whose reviewer never comes. Home says so of each, and one press on each page wakes the agent that can move it.
// No model runs: the agents' own calls are made here. scripts/walk-conflict-unasked.ts and scripts/walk-nobody-moves.ts walk
// the same on a served githost, with the hour put into what's stored.
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --test-account scripts/walk-hour-live.ts
//
// It takes about 75 minutes. Everything it makes is named walk-hour-…, and goes at the end.
import type { Locator } from "playwright-core";
import type { LiveWalk } from "./live.ts";
import { hear, tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 100;

const TAG = `walk-hour-${Date.now().toString(36).slice(-5)}`;
const PLACE = "Move the fair to the riverside meadow";
const BAND = "Book the brass band for Sunday";
const STALLS = "Number the stalls from the gate";
const MINUTE = 60_000;

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string =>
  text.replace(/\s+/g, " ").replaceAll("’", "'").trim();
const nap = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, api, step, check, shot } = w;
  page.setDefaultTimeout(60_000);
  const must = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await api(method, path, body);
    if (r.status >= 300)
      throw new Error(`${method} ${path}: ${String(r.status)}`);
    return r.body;
  };
  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${TAG}`;
  const names = {
    place: `${TAG}-place`,
    band: `${TAG}-band`,
    stalls: `${TAG}-stalls`,
    lead: `${TAG}-lead`,
  };
  const token: Record<string, string> = {};
  const agents: string[] = [];
  let computer: PlayedComputer | undefined;
  let made = false;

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
        await nap(400);
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
      }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  try {
    step("three agents each finish a change");
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    for (const name of Object.values(names)) {
      await must("POST", "/user/agents", {
        name,
        repositories: [repo],
        role: "write",
        token: false,
      });
      agents.push(name);
    }
    computer = await playComputer(w, me, `${TAG}-desk`, 4);
    const { team, start, told, sleep } = computer;
    for (const name of Object.values(names)) token[name] = await start(name);
    const opens = async (
      name: string,
      path: string,
      title: string,
    ): Promise<number> => {
      const branch = path.toLowerCase().replace(".md", "");
      await tool(team, token[name] ?? "", "commit_files", {
        repo,
        branch,
        from: "main",
        message: title,
        edits: [{ path, base: null, content: `${title}.\n` }],
      });
      const opened = await tool(team, token[name] ?? "", "open_pull_request", {
        repo,
        head: branch,
        base: "main",
        title,
        body: "As asked.",
      });
      return Number(opened["number"]);
    };
    const place = await opens(names.place, "PLACE.md", PLACE);
    const band = await opens(names.band, "BAND.md", BAND);
    const stalls = await opens(names.stalls, "STALLS.md", STALLS);
    await must("POST", `/repos/${repo}/pulls/${String(band)}/reviews`, {
      event: "REQUEST_CHANGES",
      body: "Saturday, please, not Sunday.",
    });
    await tool(team, token[names.stalls] ?? "", "update_pull_request", {
      repo,
      number: stalls,
      reviewers: [`${me}/${names.lead}`],
    });

    step("each hears what there is to hear, does nothing about it, and sleeps");
    // An agent hears of the role it was given about half a minute after, and would be woken by that: it takes it first.
    await nap(45_000);
    for (const name of agents) {
      await hear(team, token[name] ?? "");
      await turn(team, token[name] ?? "", name, "over");
      await sleep(name);
    }

    step("another change goes in first");
    for (const path of ["PLACE.md", "BAND.md"])
      await must("PUT", `/repos/${repo}/contents/${path}`, {
        message: `Write ${path}`,
        content: Buffer.from("Somebody else's line.\n").toString("base64"),
      });
    const since = Date.now();
    const fits = async (n: number): Promise<unknown> =>
      field(
        await must("GET", `/repos/${repo}/pulls/${String(n)}`),
        "mergeable",
      );
    for (const n of [place, band]) {
      for (let i = 0; i < 20 && (await fits(n)) !== false; i++)
        await nap(3_000);
      check(`#${String(n)} is in conflict`, (await fits(n)) === false);
    }
    await nap(10_000);
    const wakes = (name: string): number =>
      told(name).filter((kind) => kind === "wake").length;
    const slept = new Map(agents.map((name) => [name, wakes(name)]));

    step("an hour passes");
    await nap(Math.max(0, since + 55 * MINUTE - Date.now()));
    const titles = [PLACE, BAND, STALLS];
    let said = "";
    const seen = new Map<string, number>();
    while (seen.size < titles.length && Date.now() < since + 75 * MINUTE) {
      said = await home();
      for (const title of titles)
        if (!seen.has(title) && (await row(title).count()) > 0) {
          seen.set(title, Math.round((Date.now() - since) / MINUTE));
          console.log(
            `"${title}" is on Home ${String(seen.get(title))} minutes after`,
          );
        }
      if (seen.size < titles.length) await nap(MINUTE);
    }
    console.log(`Home: ${said.slice(0, 1500)}`);
    check(
      "the first line says so, and not that nothing waits",
      /changes haven't moved for an hour/.test(said) &&
        !/Nothing's waiting for you/.test(said),
      said.slice(0, 300),
    );
    for (const [title, words] of [
      [PLACE, /isn't at work, and another change has put this one in/],
      [BAND, /was asked for changes, and another change has put this/],
      [STALLS, /waits for a review by/],
    ] as const) {
      const has = (await row(title).count()) === 1;
      const its = has ? flat(await row(title).innerText()) : "";
      check(
        `"${title}" is there, with what's in its way`,
        words.test(its),
        its,
      );
    }
    check(
      "no agent was woken meanwhile",
      agents.every((name) => wakes(name) === slept.get(name)),
      agents.map((name) => told(name)),
    );
    await four("home");

    for (const { title, number, name, button, asked, key } of [
      {
        title: STALLS,
        number: stalls,
        name: names.lead,
        button: /^Ask .* again$/,
        asked: /This still waits for your review\./,
        key: "reviewer",
      },
      {
        title: PLACE,
        number: place,
        name: names.place,
        button: /^Ask .* to rebase$/,
        asked: /You asked .* to rebase/,
        key: "unasked",
      },
      {
        title: BAND,
        number: band,
        name: names.band,
        button: /^Ask .* to rebase$/,
        asked: /You asked .* to rebase/,
        key: "sent-back",
      },
    ]) {
      // Not on Home has failed already, and the others are still worth walking.
      if (!seen.has(title)) continue;
      step(`one press for "${title}"`);
      await home();
      await row(title)
        .getByRole("link", { name: /^Look at it/ })
        .click();
      await page.waitForURL(`**/pull/${String(number)}`);
      await four(`${key}-page`);
      const press = page.getByRole("button", { name: button });
      await press.scrollIntoViewIfNeeded();
      await shot(`${key}-ask-390`);
      const before = wakes(name);
      await press.click();
      await page.getByText(asked).first().waitFor();
      await shot(`${key}-asked-390`);
      for (let i = 0; i < 90 && wakes(name) === before; i++) await nap(1_000);
      check(`asked, ${key}'s agent is woken for it`, wakes(name) > before, {
        before,
        told: told(name),
      });
      for (let i = 0; i < 12; i++) {
        said = await home();
        if ((await row(title).count()) === 0) break;
        await nap(5_000);
      }
      check(
        `and "${title}" leaves Home`,
        (await row(title).count()) === 0,
        said.slice(0, 500),
      );
    }
  } finally {
    step("takes away what it made");
    for (const name of agents) {
      const r = await api("POST", `/users/${me}/${name}/retire`);
      check(`${name} is retired`, r.status < 300, r.status);
    }
    if (made)
      check(
        "the repository is deleted",
        (await api("DELETE", `/repos/${repo}`)).status < 300,
      );
    await computer?.remove();
  }
}
