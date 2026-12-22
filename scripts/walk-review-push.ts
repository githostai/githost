// Somebody pushes while a reviewer is writing: the page says so where they are, nothing they typed moves or goes,
// and an approval of the commit they read says that's what it is (docs/contributing/ui.md, "Presses that take a while").
//
//   node scripts/look.ts --walk scripts/walk-review-push.ts
import type { Walk } from "./look.ts";

const REPO = "harbor/host";

interface Pull {
  readonly number: number;
  readonly user: { readonly login: string };
  readonly head: { readonly sha: string; readonly ref: string };
  readonly draft: boolean;
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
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
    "there's a pull request of somebody else's for each width",
    theirs.length >= 2,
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
  const views = [
    { width: 390, colorScheme: "light" },
    { width: 1440, colorScheme: "dark" },
  ] as const;
  for (const [i, { width, colorScheme }] of views.entries()) {
    const p = theirs[i];
    if (p === undefined) continue;
    const name = `${String(width)}-${colorScheme}`;
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${base}/${REPO}/pull/${String(p.number)}`);
    const box = page.locator(".review-form textarea[name=body]");
    const send = page.locator(".review-form .rf-send");
    await page.locator('.review-form input[value="APPROVE"]').check();
    await box.click();
    await box.fill("Reads well. One question about the tide table:");
    const where = (): Promise<string> =>
      page.evaluate<string>(
        `(() => { const b = document.activeElement; return [b.name, b.value, b.selectionStart, Math.round(b.getBoundingClientRect().top)].join(" | "); })()`,
      );
    const before = await where();
    await shot(`review-writing-${name}`);
    await push(p, 1);
    await push(p, 2);
    const note = page.locator(".rf-moved");
    const came = await note.waitFor({ state: "visible", timeout: 90_000 }).then(
      () => true,
      () => false,
    );
    await page.waitForTimeout(500);
    const after = await where();
    check(`${name}: a quiet page notices the push, by the button`, came);
    check(`${name}: nothing being typed moved or went`, before === after, {
      before,
      after,
    });
    await shot(`review-pushed-${name}`);
    await send.scrollIntoViewIfNeeded();
    await shot(`review-button-${name}`);
    await send.click();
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
    const line = page.locator(".review-form", {
      hasText: "You approved an earlier commit",
    });
    check(
      `${name}: the review form goes on saying which, with what's new`,
      (await line.count()) === 1,
    );
    await line.scrollIntoViewIfNeeded().catch(() => undefined);
    await shot(`review-after-${name}`);
    const href = await line
      .locator("a", { hasText: "See what's new" })
      .getAttribute("href");
    const compared = await page.goto(new URL(href ?? "/", base).href);
    check(
      `${name}: and that opens`,
      compared?.status() === 200 &&
        /pushed-/.test(await page.locator("main").innerText()),
      href,
    );
  }
}
