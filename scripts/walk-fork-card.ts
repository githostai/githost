// A fork's front page (githost/githost#796): how it stands beside its parent is worked out by the engine, and the page
// doesn't wait more than a second for it. The first look comes just after both sides changed, so it's the
// likeliest to be late; when it is, the card's answer is held here until the page without it has been looked at.
//   node scripts/look.ts --walk scripts/walk-fork-card.ts
import type { Walk } from "./look.ts";

export const minutes = 5;

export default async function walk(w: Walk): Promise<void> {
  const { base, check, page, seed, shot } = w;
  page.setDefaultTimeout(40_000);
  const call = async (method: string, path: string, body: unknown) => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    if (r.status >= 300)
      throw new Error(`${path}: ${String(r.status)} ${text}`);
    return JSON.parse(text) as Record<string, unknown>;
  };
  const write = (repo: string, name: string) =>
    call("PUT", `/repos/${repo}/contents/${name}`, {
      message: `Add ${name}`,
      content: Buffer.from(`${name}\n`).toString("base64"),
    });
  const made = await call("POST", "/repos/harbor/host/forks", {
    name: "host-fork",
  });
  const fork = String(made["full_name"]);
  const until = Date.now() + 60_000;
  for (;;) {
    try {
      await write(fork, "mine.txt");
      break;
    } catch (e) {
      if (Date.now() > until) throw e;
      await new Promise((d) => setTimeout(d, 500));
    }
  }
  const card = page.locator(".fork-at");
  const box = async (): Promise<string> =>
    JSON.stringify(
      await page.evaluate(
        `(() => { const r = document.querySelector(".fork-at").getBoundingClientRect(); const n = document.querySelector(".fork-at").nextElementSibling; return { height: Math.round(r.height), next: n === null ? null : Math.round(n.getBoundingClientRect().top + scrollY) }; })()`,
      ),
    );
  let lates = 0;
  let n = 0;
  for (const width of [1440, 390])
    for (const scheme of ["light", "dark"] as const) {
      n++;
      const name = `fork-${String(width)}-${scheme}`;
      await write("harbor/host", `theirs-${String(n)}.txt`);
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      let open = (): void => undefined;
      const held = new Promise<void>((done) => {
        open = done;
      });
      await page.route("**/_server-islands/LateFork*", async (r) => {
        await held;
        await r.continue();
      });
      const began = Date.now();
      await page.goto(`${base}/${fork}`, { waitUntil: "domcontentloaded" });
      const took = Date.now() - began;
      const late = (await card.innerText()).startsWith("Comparing");
      let before = "";
      if (late) {
        lates++;
        before = await box();
        await shot(`${name}-coming`);
      }
      open();
      await card.getByText("commit ahead of").waitFor();
      const said = (await card.innerText()).replace(/\s+/g, " ");
      check(
        `${name}: the page came in ${String(took)} ms${late ? ", before its card" : " with its card"}, which says: ${said}`,
        said.includes("1 commit ahead of") &&
          said.includes(`${String(n)} commit${n === 1 ? "" : "s"} behind`) &&
          said.includes("Sync fork"),
        said,
      );
      if (late) {
        const after = await box();
        check(`${name}: nothing under it moved`, before === after, [
          before,
          after,
        ]);
      }
      const wide: unknown = await page.evaluate(
        "document.documentElement.scrollWidth - document.documentElement.clientWidth",
      );
      check(`${name}: fits its width`, wide === 0, wide);
      await shot(name);
      await page.unroute("**/_server-islands/LateFork*");
    }
  check(`${String(lates)} of ${String(n)} looks came before their card`, true);
  await page.getByRole("button", { name: "Sync fork" }).click();
  await card.getByText("Syncing").first().waitFor({ state: "detached" });
  const synced = (await card.innerText()).replace(/\s+/g, " ");
  check(
    "a sync says what it did, and the fork isn't behind",
    !synced.includes("behind"),
    synced,
  );
  await shot("fork-synced");
}
