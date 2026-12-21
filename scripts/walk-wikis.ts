// Search's Wikis tab, signed in as mara on the seeded team (scripts/look.ts --walk): pages of a private and a
// public wiki come in one list, ten at a time, each naming its repository; its narrowings and what it says when
// there's nothing to look for; and a stranger, a wiki turned off and a repository made private. Made-up pages only.
import type { Walk } from "./look.ts";

/** Pages that say "kiosk": enough in the private wiki for a second page of results. */
const PAGES = [
  [
    "Home",
    "# The host\n\nWhere each part is, starting with the [[Kiosk rollout]].",
  ],
  [
    "Kiosk rollout",
    "## Order\n\n1. Update the **kiosk** in the lobby first, since someone is always beside it.\n2. Then the others, one floor a day.\n\n> Stop if a kiosk doesn't come back within five minutes.",
  ],
  [
    "On call",
    "Who answers when a kiosk is dark, and what to try before you call.",
  ],
  [
    "Release process",
    "Tag the release, then `pnpm kiosk:deploy --floor 1` and watch it come up. A release that touches payments waits for a second reader, however small it looks, because a kiosk keeps taking cards while it restarts and nobody sees a half-finished sale until the evening's count.",
  ],
  [
    "Printers",
    "| Where | Model |\n| --- | --- |\n| Lobby kiosk | TM-30 |\n| Second floor kiosk | TM-30 |",
  ],
  ["Networks", "The kiosk network is its own, with no way into the office's."],
  ["Screens", "A kiosk's screen dims after ten minutes."],
  ["Payments", "Cards are read by the kiosk and never reach the host."],
  ["Spare parts", "- [ ] A kiosk power supply\n- [x] Two kiosk stands"],
  ["Languages", "The kiosk speaks six languages. Add one in `kiosk/words.ts`."],
  ["Accessibility", "Every kiosk can be used sitting down and without sight."],
  ["Deploying", "Deploying to a kiosk takes about a minute."],
] as const;
const PUBLIC = [
  ["Home", "# Kiosk\n\nA small kiosk for shared places."],
  [
    "Setting up a kiosk",
    "Plug the kiosk in, join its network and open the address it shows.",
  ],
] as const;

export default async function walk(w: Walk): Promise<void> {
  const { page, context, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const send = async (
    method: string,
    path: string,
    body: unknown,
  ): Promise<void> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!r.ok)
      throw new Error(
        `${method} ${path}: ${String(r.status)} ${await r.text()}`,
      );
  };
  /** How many pages the API finds, as mara or signed out. */
  const found = async (q: string, signedIn: boolean): Promise<number> => {
    const r = await fetch(
      `${base}/api/v3/search/wikis?per_page=50&q=${encodeURIComponent(q)}`,
      signedIn ? { headers: { authorization: `Bearer ${seed.token}` } } : {},
    );
    if (!r.ok) throw new Error(`search: ${String(r.status)}`);
    const answer = (await r.json()) as { items: unknown[] };
    return answer.items.length;
  };
  // What search answers once a change has reached it: a few seconds at most.
  const settles = async (
    q: string,
    signedIn: boolean,
    want: number,
  ): Promise<number> => {
    let n = await found(q, signedIn);
    for (
      const t = Date.now();
      n !== want && Date.now() - t < 15_000;
      n = await found(q, signedIn)
    )
      await new Promise((r) => setTimeout(r, 300));
    return n;
  };
  const write = async (
    repo: string,
    pages: readonly (readonly [string, string])[],
  ): Promise<void> => {
    for (const [name, content] of pages) {
      const r = await context.request.post(`${base}/${repo}/wiki/_new`, {
        headers: { origin: base },
        form: { name, content, base: "", message: "", action: "save" },
      });
      if (!r.ok()) throw new Error(`${repo} ${name}: ${String(r.status())}`);
    }
  };
  const open = async (q: string, more = ""): Promise<void> => {
    await page.goto(
      `${base}/search?type=wikis&q=${encodeURIComponent(q)}${more}`,
    );
  };
  const rows = () => page.locator(".sr-hit");
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        const wide = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  await send("POST", "/api/v3/user/repos", { name: "kiosk", private: false });
  await write("harbor/host", PAGES);
  await write("mara/kiosk", PUBLIC);
  // A saved page is found a few seconds later.
  const all = PAGES.length + PUBLIC.length;
  const until = Date.now() + 90_000;
  while (
    Date.now() < until &&
    ((await found("kiosk", true)) < all ||
      (await found("kiosk", false)) < PUBLIC.length)
  )
    await new Promise((r) => setTimeout(r, 1000));

  await open("");
  await four("start");

  await open("kiosk");
  check("ten pages first", (await rows().count()) === 10, await rows().count());
  const said = await page.locator("main").innerText();
  check("the first page says its range", said.includes("1–10 wiki pages"));
  await four("first");
  await page.getByRole("link", { name: "Next" }).click();
  await page.waitForURL(/page=2/);
  check(
    "then the rest",
    (await rows().count()) === all - 10,
    await rows().count(),
  );
  check(
    "the last page says how many in all",
    (await page.locator("main").innerText()).includes(
      `11–${String(all)} of ${String(all)} wiki pages`,
    ),
  );
  check(
    "no page after it",
    (await page.getByRole("link", { name: "Next" }).count()) === 0,
  );
  await four("second");
  await page.getByRole("link", { name: "Previous" }).click();
  await page.waitForURL((u) => !u.searchParams.has("page"));
  await page.locator(".sr-hit h3 a", { hasText: "Kiosk rollout" }).click();
  check(
    "a row opens its page",
    page.url() === `${base}/harbor/host/wiki/Kiosk-rollout`,
    page.url(),
  );

  await open("kiosk user:mara");
  check(
    "one owner's",
    (await rows().count()) === PUBLIC.length,
    await rows().count(),
  );
  await open("kiosk in:title");
  check("titles alone", (await rows().count()) === 2, await rows().count());
  await open("deploy");
  check("exact words", (await rows().count()) === 1, await rows().count());
  await open("kiosk label:bug");
  check(
    "says what it left out",
    (await page.locator("main").innerText()).includes(
      "Searched without label:bug, since wiki pages have no labels.",
    ),
  );
  await four("left-out");
  await open("kiosk repo:harbor/host");
  check(
    "one wiki's own search",
    page.url().startsWith(`${base}/harbor/host/search`) &&
      page.url().includes("type=wiki"),
    page.url(),
  );
  await page.getByRole("link", { name: "Search every wiki" }).click();
  check(
    "and back to every wiki",
    new URL(page.url()).searchParams.get("type") === "wikis",
    page.url(),
  );
  await open("zeppelin");
  check(
    "nothing matched",
    (await page.locator("main").innerText()).includes("No wiki pages matched"),
  );
  await four("nothing");
  await open("NOT kiosk");
  check(
    "asks for a word",
    (await page.locator("main").innerText()).includes(
      "Type a word to look for",
    ),
  );
  await four("no-word");

  // A stranger finds only what's public; then neither half, at once, with nothing said of it.
  check("a stranger's", (await found("kiosk", false)) === PUBLIC.length);
  await send("PATCH", "/api/v3/repos/harbor/host", { has_wiki: false });
  const off = await settles("kiosk", true, PUBLIC.length);
  check("a wiki turned off", off === PUBLIC.length, off);
  await send("PATCH", "/api/v3/repos/mara/kiosk", { private: true });
  const hidden = await settles("kiosk", false, 0);
  check("made private, a stranger finds nothing", hidden === 0, hidden);
  check(
    "and its owner still does",
    (await found("kiosk", true)) === PUBLIC.length,
    await found("kiosk", true),
  );
}
