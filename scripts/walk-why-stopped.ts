// Why an agent isn't working, said wherever a person would look for it: on its own page, on its row in the Agents
// list, and on Home for those mara leads herself. Each reason the seeded team has is named here with the words it
// must be told in, so a line that has gone missing fails, which looking at pictures doesn't catch (githost/githost#470).
//
// Not here, because the seed has none: an agent waiting for a place, and one resting on something it started.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-why-stopped.ts
import type { Walk } from "./look.ts";

interface Reason {
  /** The agent. */
  readonly login: string;
  readonly what: string;
  /** Where on its own page, and the words. */
  readonly page: { readonly at: string; readonly says: RegExp };
  readonly row: RegExp;
  /** Its row says it waits, never that it's at work, nor that it waits for her where it doesn't. */
  readonly never?: RegExp | undefined;
  /** Only for one mara leads herself. */
  readonly home?: RegExp | undefined;
}

const SIGNED_OUT = /its (machine|computer) isn't signed in to Claude/i;
const KEY =
  "It committed a live-looking key to a test fixture. Stopped until I've looked at the branch.";

// It says when it goes on, since that's what a person whose agents all stopped at once wants to know.
const USAGE =
  /out of Claude usage.*It goes on by itself where it left off, in \d+ hours/i;
const USAGE_PAGE =
  /out of Claude usage\. It goes on by itself where it left off, in \d+ hours/i;
const LAPTOP =
  /Waiting for you to start mara-laptop: wake it or turn it on. If it stays offline, open a terminal there and run githost-runner/;

const REEF = /Waiting for laptop to come back/;

const REASONS: readonly Reason[] = [
  {
    login: "harbor/docs-sweep",
    // Home shows six of hers, and this is the seventh: what stopped it is in the cards above them.
    what: "a start that failed, her own agent's",
    page: { at: ".on-why", says: SIGNED_OUT },
    row: SIGNED_OUT,
  },
  {
    login: "harbor/issues-cold",
    what: "a start that failed, another agent's",
    page: { at: ".on-why", says: SIGNED_OUT },
    row: SIGNED_OUT,
  },
  {
    login: "harbor/scout",
    what: "its budget spent, her own agent's",
    // The header says it where the card would only repeat it (OnCard's showState).
    page: { at: ".ah", says: /out of budget/i },
    row: /ran out of budget|its budget is spent/i,
    home: /ran out of budget|its budget is spent/i,
  },
  {
    login: "harbor/runner-pool",
    what: "its budget spent, another agent's",
    page: { at: ".ah", says: /out of budget/i },
    row: /ran out of budget|its budget is spent/i,
  },
  {
    login: "harbor/keys-door",
    what: "stopped by her, with why",
    page: { at: ".halt-at", says: new RegExp(KEY.replaceAll(".", "\\.")) },
    row: new RegExp(KEY.replaceAll(".", "\\.")),
  },
  {
    login: "harbor/routes-tests",
    what: "running, and not getting its messages",
    page: { at: ".ah", says: /not getting messages/i },
    row: /what's sent to it isn't getting through/i,
  },
  {
    login: "harbor/tide-check",
    what: "out of Claude usage, her own agent",
    page: { at: ".on-why", says: USAGE_PAGE },
    row: USAGE,
    home: USAGE,
  },
  {
    login: "harbor/buoy-names",
    what: "out of Claude usage, another agent's",
    page: { at: ".on-why", says: USAGE_PAGE },
    row: USAGE,
  },
  {
    login: "mara/night-build",
    what: "started on her laptop, which is off",
    // The header says it, with the way there.
    page: { at: ".ah", says: LAPTOP },
    row: LAPTOP,
    never: /\b(working|starting)\b/,
    home: LAPTOP,
  },
  {
    login: "harbor/reef-build",
    what: "started on the organization's laptop, which is off",
    page: { at: ".ah", says: REEF },
    row: REEF,
    // On Home it's among those that may go on by themselves, which come last and may only be named.
    never: /\b(working|starting)\b|Waiting for you/,
  },
];

/**
 * An agent isn't getting its messages once one has waited a minute (apps/repo/src/inbox/wake/wake-ops.ts), and the
 * list hears of it a little after its page. The seed sends that message last, so a quick machine is here first.
 */
const UNHEARD = "harbor/routes-tests";
const UNHEARD_WITHIN = 4 * 60_000;

/** As many pages of the list as are read to find a row: the seed's agents fill several. */
const PAGES = 12;

const plain = (t: string): string =>
  t.replace(/\s+/g, " ").replaceAll("’", "'").trim();

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  const open = async (path: string): Promise<void> => {
    await page.goto(base + path);
    await page.waitForTimeout(600);
  };
  /** The words a person sees at `selector`, each one's own; hidden ones left out. */
  const seen = async (selector: string): Promise<string[]> => {
    const all = await page.locator(selector).all();
    const words: string[] = [];
    for (const one of all)
      if (await one.isVisible()) words.push(plain(await one.innerText()));
    return words;
  };

  /** The list's rows, from its newest page back until each reason's is found. */
  const listed = async (): Promise<Map<string, string>> => {
    const rows = new Map<string, string>();
    let next: string | null = "/agents";
    for (let n = 0; n < PAGES && next !== null; n++) {
      await open(next);
      for (const row of await page.locator("[data-agent]").all()) {
        const login = await row.getAttribute("data-agent");
        if (login !== null && !rows.has(login))
          rows.set(login, plain(await row.innerText()));
      }
      if (REASONS.every((r) => rows.has(r.login))) break;
      const older = page.locator('main a[href*="before="]').last();
      next =
        (await older.count()) > 0 ? await older.getAttribute("href") : null;
    }
    return rows;
  };
  const unheard = REASONS.find((r) => r.login === UNHEARD);
  const until = Date.now() + UNHEARD_WITHIN;
  let rows = await listed();
  while (
    unheard !== undefined &&
    !unheard.row.test(rows.get(UNHEARD) ?? "") &&
    Date.now() < until
  ) {
    await page.waitForTimeout(10_000);
    rows = await listed();
  }
  await open("/agents");
  await shot("list", true);

  await open("/");
  await shot("home", true);
  const home = await page
    .locator(".hl-agent, .wt-row")
    .all()
    .then((all) =>
      Promise.all(all.map(async (r) => plain(await r.innerText()))),
    );

  // Both of the organization's agents that failed to start are on one computer: Home leads there, and its page names it.
  const there = page.getByRole("link", { name: "See the computer" }).first();
  const offered = (await there.count()) > 0;
  check(
    "Home leads to the computer that isn't signed in to Claude",
    offered,
    (await seen("section.tr li")).join(" | "),
  );
  if (offered) {
    // As githost-runner reports it where Claude has no sign-in, which is why those agents stopped.
    const told = await fetch(`${base}/api/runner/report`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.runner?.token ?? ""}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessions: seed.live ?? [],
        folders: [],
        disk_free: 182_400_000_000,
        budgets: true,
        claude_signed_in: false,
      }),
    });
    check("the computer says it isn't signed in", told.ok, told.status);
    await there.click();
    await page.waitForLoadState();
    const status = plain(await page.locator(".rv-sum").innerText());
    check(
      "its page says the same as Home",
      status.includes("No Claude sign-in found"),
      status,
    );
    check(
      "and how to sign in there",
      (await page.getByText("claude auth login").count()) > 0,
    );
    const name = plain(await page.locator("h1").first().innerText());
    check(
      "and its page names that computer, and the agents there",
      name !== "" && !/not found/i.test(name),
      { name, at: page.url() },
    );
    await shot("computer", true);
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await open("/");
        await shot(`home-${String(width)}-${colorScheme}`, false);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  }

  for (const r of REASONS) {
    const short = r.login.slice(r.login.indexOf("/") + 1);
    const row = rows.get(r.login);
    check(
      `${short} (${r.what}): its row says why`,
      row !== undefined && r.row.test(row),
      row ?? "not on the list",
    );
    if (r.never !== undefined)
      check(
        `${short}: its row says nothing else`,
        row !== undefined && !r.never.test(row),
        row ?? "not on the list",
      );
    if (r.home !== undefined) {
      const line = home.find((t) => t.includes(short));
      check(
        `${short}: Home says why`,
        line !== undefined && r.home.test(line),
        line ?? `not on Home, which has: ${home.join(" | ").slice(0, 400)}`,
      );
    }
    await open(`/agents/${r.login}`);
    const there = await seen(r.page.at);
    check(
      `${short}: its page says why`,
      there.some((t) => r.page.says.test(t)),
      there,
    );
    // A paragraph with nothing in it has no height, so it's asked of the page itself, not of what shows.
    const empty = (await page.locator(".on-why").allTextContents()).filter(
      (words) => words.trim() === "",
    ).length;
    check(`${short}: and no reason is an empty line`, empty === 0, empty);
    // Out of usage, what's written to it waits for that, not for money.
    if (r.row === USAGE) {
      const box = await seen("main form");
      check(
        `${short}: its box says when it reads what's written`,
        box.some((t) => t.includes("reads it once its Claude usage is back")),
        box,
      );
    }
    await shot(short, false);
  }
}
