// Why an agent isn't working, said wherever a person would look for it: on its own page, on its row in the Agents
// list, and on Home for those mara leads herself. Each reason the seeded team has is named here with the words it
// must be told in, so a line that has gone missing fails, which looking at pictures doesn't catch (githost/githost#470).
//
// Not here, because the seed has none: an agent waiting for a place, one out of Claude usage, one resting on something
// it started, and one held on a computer that's off.
//
//   node scripts/look.ts --walk scripts/walk-why-stopped.ts
import type { Walk } from "./look.ts";

interface Reason {
  /** The agent. */
  readonly login: string;
  readonly what: string;
  /** Where on its own page, and the words. */
  readonly page: { readonly at: string; readonly says: RegExp };
  readonly row: RegExp;
  /** Only for one mara leads herself. */
  readonly home?: RegExp | undefined;
}

const SIGNED_OUT = /its (machine|computer) isn't signed in to Claude/i;
const KEY =
  "It committed a live-looking key to a test fixture. Stopped until I've looked at the branch.";

const REASONS: readonly Reason[] = [
  {
    login: "harbor/docs-sweep",
    what: "a start that failed, her own agent's",
    page: { at: ".on-why", says: SIGNED_OUT },
    row: SIGNED_OUT,
    home: SIGNED_OUT,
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
];

/** As many pages of the list as are read to find a row: the seed's agents fill several. */
const PAGES = 12;

const plain = (t: string): string =>
  t.replace(/\s+/g, " ").replaceAll("’", "'").trim();

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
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

  // The list's rows, from its newest page back.
  const rows = new Map<string, string>();
  let next: string | null = "/agents";
  for (let n = 0; n < PAGES && next !== null; n++) {
    await open(next);
    if (n === 0) await shot("list", true);
    for (const row of await page.locator("[data-agent]").all()) {
      const login = await row.getAttribute("data-agent");
      if (login !== null && !rows.has(login))
        rows.set(login, plain(await row.innerText()));
    }
    if (REASONS.every((r) => rows.has(r.login))) break;
    const older = page.locator('main a[href*="before="]').last();
    next = (await older.count()) > 0 ? await older.getAttribute("href") : null;
  }

  await open("/");
  await shot("home", true);
  const home = await page
    .locator(".hl-agent")
    .all()
    .then((all) => Promise.all(all.map(async (r) => plain(await r.innerText()))));

  for (const r of REASONS) {
    const short = r.login.slice(r.login.indexOf("/") + 1);
    const row = rows.get(r.login);
    check(
      `${short} (${r.what}): its row says why`,
      row !== undefined && r.row.test(row),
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
    const empty = await page
      .locator(".on-why")
      .evaluateAll((all) =>
        all.filter((e) => e.textContent.trim() === "").length,
      );
    check(`${short}: and no reason is an empty line`, empty === 0, empty);
    await shot(short, false);
  }
}
