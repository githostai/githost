// Somebody pushes while a reviewer is writing: the page says so where they are, nothing they typed moves or goes,
// and an approval of the commit they read says that's what it is (docs/contributing/ui.md, "Presses that take a while").
//
//   node scripts/look.ts --walk scripts/walk-review-push.ts
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Page, webkit } from "playwright-core";
import type { Walk } from "./look.ts";

// tests/ui is checked under its own config, with the DOM lib: imported by a name tsc doesn't follow, as look.ts does.
interface Capture {
  capture: (page: Page) => Promise<Buffer>;
}
const captureModule = "../tests/ui/capture.ts";
const { capture } = (await import(captureModule)) as Capture;

const REPO = "harbor/host";

interface Pull {
  readonly number: number;
  readonly user: { readonly login: string };
  readonly head: { readonly sha: string; readonly ref: string };
  readonly draft: boolean;
}

export default async function walk(w: Walk): Promise<void> {
  const { base, check, seed } = w;
  w.page.setDefaultTimeout(20_000);
  const call = async <T>(method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return JSON.parse(text) as T;
  };
  const me = await call<{ login: string }>("GET", "/user");
  const pulls = await call<Pull[]>("GET", `/repos/${REPO}/pulls?state=open`);
  const theirs = pulls.filter((p) => p.user.login !== me.login && !p.draft);
  check(
    "there's a pull request of somebody else's for each view",
    theirs.length >= 4,
    pulls.map((p) => [p.number, p.user.login, p.head.ref]),
  );
  const push = (p: Pull, n: number): Promise<unknown> =>
    call(
      "PUT",
      `/repos/${REPO}/contents/pushed-${String(p.number)}-${String(n)}.md`,
      {
        message: `Push ${String(n)} while it's being read`,
        content: Buffer.from(`${String(n)}\n`).toString("base64"),
        branch: p.head.ref,
      },
    );
  const tip = async (p: Pull): Promise<string> =>
    (await call<Pull>("GET", `/repos/${REPO}/pulls/${String(p.number)}`)).head
      .sha;
  const session = seed.session;
  const views = [
    { engine: "chrome", width: 390, colorScheme: "light" },
    { engine: "chrome", width: 1440, colorScheme: "dark" },
    // Safari's engine doesn't hold a reader's place by itself, so it's where the page has to.
    ...(process.env.PROGRAM_WEBKIT === undefined
      ? []
      : ([
          { engine: "safari", width: 390, colorScheme: "light" },
          { engine: "safari", width: 1440, colorScheme: "dark" },
        ] as const)),
  ] as const;
  const safari =
    process.env.PROGRAM_WEBKIT === undefined
      ? undefined
      : await webkit.connect(process.env.PROGRAM_WEBKIT);
  try {
    for (const [i, view] of views.entries()) {
      const p = theirs[i];
      if (p === undefined) continue;
      if (view.engine === "chrome" || safari === undefined) {
        await w.page.emulateMedia({ colorScheme: view.colorScheme });
        await w.page.setViewportSize({ width: view.width, height: 844 });
        await review(
          p,
          w.page,
          `${String(view.width)}-${view.colorScheme}`,
          w.shot,
        );
        continue;
      }
      const context = await safari.newContext({
        viewport: { width: view.width, height: 844 },
        colorScheme: view.colorScheme,
      });
      await context.addCookies([
        { name: "githost_session", value: session, url: base },
      ]);
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      const dir = process.env.LOOK_OUT;
      await review(
        p,
        page,
        `safari-${String(view.width)}-${view.colorScheme}`,
        async (name) => {
          if (dir !== undefined)
            writeFileSync(join(dir, `${name}.png`), await capture(page));
        },
      );
      await context.close();
    }
  } finally {
    await safari?.close();
  }

  async function review(
    p: Pull,
    page: Page,
    name: string,
    shot: (name: string) => Promise<void>,
  ): Promise<void> {
    await page.goto(`${base}/${REPO}/pull/${String(p.number)}`);
    const box = page.locator(".review-form textarea[name=body]");
    const send = page.locator(".review-form .rf-send");
    // By keyboard throughout: a mouse press lands nowhere in this WebKit on macOS 26.4.
    // The box is folded until it's asked for, on a pull request of your own agent's (githost#1038).
    const folded = page.locator(
      ".review-form details.rf-again:not([open]) > summary",
    );
    if ((await folded.count()) > 0) await folded.press("Enter");
    await page.locator('.review-form input[value="APPROVE"]').press("Space");
    await box.focus();
    await box.fill("Reads well. One question about the tide table:");
    const where = (): Promise<string> =>
      page.evaluate<string>(
        `(() => { const b = document.activeElement; return [b.name, b.value, b.selectionStart, Math.round(b.getBoundingClientRect().top)].join(" | "); })()`,
      );
    const before = await where();
    await shot(`review-writing-${name}`);
    await push(p, 1);
    await push(p, 2);
    const note = page.locator(".rf-moved[data-live-gone-too]");
    const came = await note.waitFor({ state: "visible", timeout: 90_000 }).then(
      () => true,
      () => false,
    );
    await page.waitForTimeout(500);
    const after = await where();
    check(`${name}: a quiet page notices the push, by the button`, came);
    check(
      `${name}: nothing being typed moved or went, though the note came above it`,
      before === after && (await page.locator(".live-off").count()) === 1,
      { before, after },
    );
    await shot(`review-pushed-${name}`);
    await send.scrollIntoViewIfNeeded();
    await shot(`review-button-${name}`);
    // The first push alone may have been noticed: the link goes on to the second.
    const news = note.locator("a", { hasText: "See what's new" });
    const leadsTo = async (sha: string): Promise<boolean> => {
      for (let i = 0; i < 120; i++) {
        if ((await news.getAttribute("href"))?.endsWith(sha) === true)
          return true;
        await page.waitForTimeout(500);
      }
      return false;
    };
    check(
      `${name}: what's new leads to the second push, not the first`,
      await leadsTo(await tip(p)),
    );
    const early = await news.getAttribute("href");
    check(
      `${name}: with what's new to see before pressing, and Reload`,
      early !== null &&
        /head=[0-9a-f]{40}$/.test(early) &&
        (await note.locator("button", { hasText: "Reload" }).isVisible()),
      early,
    );
    await send.press("Enter");
    await page.waitForURL(/did=|done=|\?/, { timeout: 30_000 });
    await page.waitForLoadState("load");
    await page.waitForTimeout(800);
    const said = await page.locator("main").innerText();
    check(
      `${name}: the answer says it's an earlier commit`,
      /Approved, but at an earlier commit, [0-9a-f]{8}: 2 pushes since/.test(
        said,
      ),
      said.slice(0, 700),
    );
    await shot(`review-answer-${name}`);
    check(
      `${name}: so does the merge box, above Merge`,
      /You approved an earlier commit, [0-9a-f]{8}: 2 pushes since\. Merging takes those too/.test(
        await page.locator(".station").innerText(),
      ),
    );
    // Not green while there's something to know first, so it's found by its name.
    await page
      .locator(".station button", { hasText: "Merge into" })
      .scrollIntoViewIfNeeded();
    await shot(`review-merge-${name}`);
    const line = page.locator(".review-form", {
      hasText: "You approved an earlier commit",
    });
    check(
      `${name}: and the review form, with what's new`,
      (await line.count()) === 1 &&
        (await line
          .locator(".rf-pending a", { hasText: "See what's new" })
          .getAttribute("href")) === early,
    );
    const compared = await page.goto(new URL(early ?? "/", base).href);
    check(
      `${name}: and that opens on what was pushed`,
      compared?.status() === 200 &&
        /pushed-/.test(await page.locator("main").innerText()),
      early,
    );

    // Pushed past, they look at what's new, somebody pushes again, and they come back: nothing was typed.
    await page.goto(`${base}/${REPO}/pull/${String(p.number)}`);
    const began = await tip(p);
    await page
      .locator('.review-form input[value="REQUEST_CHANGES"]')
      .press("Space");
    await push(p, 3);
    await news.waitFor({ state: "visible", timeout: 90_000 });
    await news.press("Enter");
    await page.waitForURL(/compare/);
    await push(p, 4);
    const now = await tip(p);
    await page.goBack({ waitUntil: "load" });
    await page.waitForTimeout(800);
    const moved = page.locator(".rf-moved[data-keep-moved]");
    const since = await moved.locator("a").getAttribute("href");
    check(
      `${name}: back on the page, the review says it's of a newer commit than it was begun on`,
      (await moved.isVisible()) &&
        (await moved.innerText()).includes(now.slice(0, 8)) &&
        since?.includes(`head=${now}`) === true &&
        since.endsWith(`base=${began}`) &&
        (await page
          .locator('.review-form input[value="REQUEST_CHANGES"]')
          .isChecked()),
      { since, began, now, said: await moved.innerText() },
    );
    await moved.scrollIntoViewIfNeeded();
    await shot(`review-back-${name}`);
    await page.goto(new URL(since ?? "/", base).href);
    const both = await page.locator("main").innerText();
    check(
      `${name}: and leads to both pushes`,
      ["3", "4"].every((n) =>
        both.includes(`pushed-${String(p.number)}-${n}.md`),
      ),
      both.slice(0, 700),
    );
  }
}
