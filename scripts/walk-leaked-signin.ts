// What a leaked token linked, walked on a served githost signed in as mara on the seeded team (scripts/look.ts
// --walk). Somebody holding mara's token opens a browser with it and links mara-work, an account at the team's
// stand-in provider. The token is then found in a push. mara-work is paused: it signs nobody in, the page says why,
// and mara keeps it, then unlinks it. Then the same happens to noor, and whoever has the token unlinks noor's own
// account too: the one left goes on working, marked, until noor comes back by an administrator's link. Only made-up people.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

/** How long a token found in a push may take to end. */
const ENDED_WITHIN_MS = 60_000;
const HERE = "/settings/sign-in";

export const minutes = 10;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  const main = async (at: Page): Promise<string> =>
    (await at.locator("main").first().innerText()).replace(/\s+/g, " ");
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const send = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
  };
  const browser = page.context().browser();
  if (browser === null) throw new Error("no browser");
  const fresh = async (): Promise<{ context: BrowserContext; at: Page }> => {
    const context = await browser.newContext();
    const at = await context.newPage();
    at.setDefaultTimeout(45_000);
    return { context, at };
  };
  page.setDefaultTimeout(45_000);

  /** A second token of `login`'s own, as one somebody else got hold of. */
  const tokenOf = async (login: string, by: string): Promise<string> =>
    String(
      (
        await send("POST", `/api/v3/admin/users/${login}/authorizations`, by, {
          note: "old laptop",
        })
      )["token"],
    );
  /** A browser opened by `token`, on the sign-in methods page. */
  const openedBy = async (
    token: string,
  ): Promise<{ context: BrowserContext; at: Page }> => {
    const opened = await fresh();
    const { url } = await send("POST", "/api/v3/user/web-session", token, {
      next: HERE,
    });
    // The page signs in by itself, and its code works once.
    await opened.at.goto(String(url));
    await opened.at.waitForURL(/\/settings\/sign-in/);
    return opened;
  };
  const linkWork = async (at: Page): Promise<void> => {
    await at.getByRole("button", { name: /^Link Harbor SSO$/ }).click();
    await at.getByRole("button", { name: /^Continue as mara-work$/ }).click();
    await at.waitForURL(/\/settings\/sign-in/);
  };
  /** `token` of `login`'s in a push of mara's, which is refused; then wait until it has ended. */
  const leak = async (
    login: string,
    token: string,
    repo: string,
  ): Promise<void> => {
    await send("POST", "/api/v3/user/repos", seed.token, {
      name: repo,
      private: true,
    });
    const dir = mkdtempSync(join(tmpdir(), "leak-"));
    const git = (...args: string[]) =>
      spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "config.env"), `TOKEN=${token}\n`);
    git("add", ".");
    git(
      "-c",
      "user.name=demo",
      "-c",
      "user.email=demo@example.com",
      "commit",
      "-q",
      "-m",
      "Settings",
    );
    const to = new URL(`/mara/${repo}.git`, base);
    to.username = "mara";
    to.password = seed.token;
    const pushed = git("push", to.href, "main");
    rmSync(dir, { recursive: true });
    check(
      `the push with ${login}'s token is refused`,
      pushed.stderr.includes("GH013"),
      pushed.stderr.replaceAll(seed.token, "…").slice(0, 600),
    );
    const from = Date.now();
    let status = 0;
    do {
      status = (
        await fetch(`${base}/api/v3/user`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).status;
      if (status === 401) break;
      await page.waitForTimeout(500);
    } while (Date.now() - from < ENDED_WITHIN_MS);
    check(`${login}'s token has ended`, status === 401, status);
  };
  /** Somebody at a browser of their own signs in as mara-work: where they end up. */
  const signInAsWork = async (then?: Page): Promise<string> => {
    const { context, at } = await fresh();
    await at.goto(`${base}/signin`);
    await at.locator("form[action='/signin/oidc'] button").first().click();
    await at.getByRole("button", { name: /^Continue as mara-work$/ }).click();
    await at.waitForURL((u) => u.href.startsWith(base));
    const cookies = await context.cookies(base);
    const inside = cookies.some(
      (c) => c.name === "githost_session" && c.value !== "",
    );
    // `then` goes on as the browser that just signed in.
    if (then !== undefined) {
      await then.context().clearCookies();
      await then.context().addCookies(cookies);
    }
    const said = `${inside ? "in" : "out"} ${new URL(at.url()).search} ${(await main(at)).slice(0, 500)}`;
    await context.close();
    return said;
  };

  // 1. Somebody with mara's token links their own account to hers. It works, until the token is found.
  const taken = await tokenOf("mara", seed.token);
  const thief = await openedBy(taken);
  await linkWork(thief.at);
  const before = await signInAsWork();
  check("it signs them in at first", before.startsWith("in "), before);
  await leak("mara", taken, "notes");

  // 2. The browser it opened is out, the account signs nobody in, and mara's page says so.
  await thief.at.goto(base + HERE);
  check(
    "the browser the token opened is signed out",
    /\/signin/.test(thief.at.url()),
    thief.at.url(),
  );
  await thief.context.close();
  const after = await signInAsWork();
  check(
    "a paused account signs nobody in, and is told why",
    after.startsWith("out ") && /That sign-in method is paused/.test(after),
    after,
  );
  await page.goto(base + HERE);
  const paused = await main(page);
  check(
    "mara's page marks one as paused, and only one",
    (paused.match(/\bPaused\b/g) ?? []).length === 1 &&
      /mara-work@claim\.test.*nobody can sign in with it/.test(paused),
    paused.slice(0, 900),
  );
  await four("paused");

  // 3. She keeps it, and it works again; then she unlinks it.
  await page
    .getByRole("link", { name: /^Keep Harbor SSO \(mara-work@claim\.test\)$/ })
    .click();
  await page.waitForLoadState("load");
  await four("paused-keep");
  await page.locator("#keep button[type=submit]").first().click();
  await page.waitForLoadState("load");
  const kept = await main(page);
  check(
    "kept",
    /Kept mara-work@claim\.test\. You can sign in with it again\./.test(kept) &&
      !/\bPaused\b/.test(kept),
    kept.slice(0, 900),
  );
  const again = await signInAsWork();
  check("what she kept signs in", again.startsWith("in "), again);
  await page
    .getByRole("link", {
      name: /^Unlink Harbor SSO \(mara-work@claim\.test\)$/,
    })
    .click();
  await page.waitForLoadState("load");
  await page.locator("#unlink button[type=submit]").first().click();
  await page.waitForLoadState("load");
  await page.goto(`${base}/notifications`);
  const inbox = await main(page);
  check(
    "her Inbox says to check them",
    /was found in a push to notes, so githost ended it\. Check your sign-in methods/.test(
      inbox,
    ),
    inbox.slice(0, 900),
  );

  // 4. noor, whose own account whoever has the token unlinks. The one left still works, and says to check it.
  await send("PUT", "/api/admin/accounts/noor", seed.token, { token: false });
  const linkFor = async (): Promise<string> =>
    String(
      (
        await send("POST", "/api/admin/signin/links", seed.token, {
          login: "noor",
        })
      )["url"],
    );
  const noor = await signInByLink(base, await linkFor(), "noor", "ines");
  const noors = await tokenOf("noor", noor.token);
  const other = await openedBy(noors);
  await linkWork(other.at);
  await other.at
    .getByRole("link", { name: /^Unlink Harbor SSO \(ines@claim\.test\)$/ })
    .click();
  await other.at.waitForLoadState("load");
  await other.at.locator("#unlink button[type=submit]").first().click();
  await other.at.waitForLoadState("load");
  await leak("noor", noors, "more-notes");
  await other.context.close();
  const only = await signInAsWork(page);
  check("noor's only one still signs in", only.startsWith("in "), only);
  await page.goto(base + HERE);
  const alone = await main(page);
  check(
    "noor's page says to check it",
    /Check this one/.test(alone) &&
      /It still works, because you have no other/.test(alone),
    alone.slice(0, 900),
  );
  await four("check-this-one");

  // 5. An administrator's link lets noor back in with their own: that one is good, and the other is paused.
  const back = await signInByLink(base, await linkFor(), "noor", "ines");
  await page
    .context()
    .addCookies([{ name: "githost_session", value: back.session, url: base }]);
  await page.goto(base + HERE);
  const both = await main(page);
  check(
    "after the link, only the other is paused",
    (both.match(/\bPaused\b/g) ?? []).length === 1 &&
      /mara-work@claim\.test.*nobody can sign in with it/.test(both) &&
      !/Check this one/.test(both),
    both.slice(0, 1200),
  );
  await four("after-the-link");
  const shut = await signInAsWork();
  check("and signs nobody in", shut.startsWith("out "), shut);
}
