// A press whose effect comes later, on the page it was made on (docs/contributing/ui.md, "Presses that take a
// while"): the page shows it land with nothing reloaded, and what somebody is about to press stays what they read.
//
//   node scripts/look.ts --walk scripts/walk-press-follows.ts
import type { Walk } from "./look.ts";

const REPO = "harbor/host";
/** Set on the window, so a reload shows as its absence. */
const MARK = "window.stayed = true";
const STAYED = "window.stayed === true";
/** Past two asks at an open page's quickest (LIVE_MS), and the slowing after them. */
const SOON = 25_000;

interface Made {
  readonly number: number;
  readonly head: { readonly sha: string };
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const call = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(`${base}/api/v3/repos/${REPO}/${path}`, {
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
    return (text === "" ? {} : JSON.parse(text)) as T;
  };
  const appears = async (what: string, words: RegExp): Promise<void> => {
    const seen = await page
      .locator("main")
      .getByText(words)
      .first()
      .waitFor({ timeout: SOON })
      .then(
        () => true,
        () => false,
      );
    const stayed = await page.evaluate<boolean>(STAYED);
    check(`${what}, with nothing reloaded`, seen && stayed, { seen, stayed });
  };
  const everywhere = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1440, height: 900 });
  };

  for (const path of [
    `/${REPO}/settings/mirror`,
    `/${REPO}/actions`,
    `/${REPO}/queue/main`,
    "/orgs/harbor/settings",
    "/orgs/harbor/settings/codespaces",
    "/settings/runners",
    "/agents/stop-all",
    ...(seed.laptop === undefined ? [] : [`/settings/runners/${seed.laptop}`]),
  ]) {
    const r = await page.goto(base + path);
    check(`${path} answers`, r !== null && r.status() < 500, r?.status());
  }

  // A pull request whose checks are running.
  const main = await call<{ object: { sha: string } }>(
    "GET",
    "git/ref/heads/main",
  );
  await call("POST", "git/refs", {
    ref: "refs/heads/follow-me",
    sha: main.object.sha,
  });
  const write = (
    text: string,
    path = `follow-${text}.md`,
    branch = "follow-me",
  ) =>
    call("PUT", `contents/${path}`, {
      message: `Write ${text}`,
      content: Buffer.from(`${text}\n`).toString("base64"),
      branch,
    });
  await write("one");
  const pull = await call<Made>("POST", "pulls", {
    title: "Follow the checks",
    head: "follow-me",
    base: "main",
  });
  const status = (sha: string, state: string): Promise<unknown> =>
    call("POST", `statuses/${sha}`, { state, context: "tides" });
  await status(pull.head.sha, "pending");
  await page.goto(`${base}/${REPO}/pull/${String(pull.number)}`);
  await page.evaluate(MARK);
  const station = page.locator(".station");
  const before = await station.innerText();
  check(
    "its checks are running",
    /running|pending|waiting/i.test(before),
    before,
  );
  await everywhere("checks-running");
  // Somebody is writing a comment while the checks finish, and a screen reader hears the outcome once.
  const box = page.locator(".composer textarea").first();
  await box.fill("Half a thought");
  await page.evaluate(`window.heard = [];
    new MutationObserver(() => window.heard.push(document.querySelector("[data-live-say]").textContent))
      .observe(document.querySelector("[data-live-say]"), { childList: true, characterData: true, subtree: true });`);
  // Where the box is on their screen: what's above it may grow or shrink, and the page scrolls to make up for it.
  const HELD =
    "[Math.round(document.activeElement.getBoundingClientRect().top), document.activeElement.localName, document.activeElement.value].join(' ')";
  const held = await page.evaluate<string>(HELD);
  await status(pull.head.sha, "success");
  for (let i = 0; i < SOON / 1000; i++) {
    if ((await station.innerText()) !== before) break;
    await page.waitForTimeout(1000);
  }
  const after = await station.innerText();
  check(
    "its merge box says they passed, with nothing reloaded",
    after !== before && (await page.evaluate<boolean>(STAYED)),
    after,
  );
  const holds = await page.evaluate<string>(HELD);
  check(
    "whoever was writing keeps their words, focus and place",
    holds === held,
    {
      held,
      holds,
    },
  );
  await page.waitForTimeout(11_000);
  const heard = await page.evaluate<string[]>("window.heard");
  check(
    "a screen reader is told once",
    heard.join("|") === "Checks passed.",
    heard,
  );
  await everywhere("checks-passed");

  // Somebody pushes while its merge box is open: Merge stays the merge that was read.
  await status(pull.head.sha, "pending");
  await page.reload();
  await page.evaluate(MARK);
  const heads = "form.mb-form input[name=head]";
  const drawnFor =
    (await page.locator(heads).count()) > 0
      ? await page.locator(heads).first().inputValue()
      : "none";
  await write("two");
  await page.waitForTimeout(12_000);
  const stillFor =
    (await page.locator(heads).count()) > 0
      ? await page.locator(heads).first().inputValue()
      : "none";
  check(
    "a push doesn't change what Merge would merge",
    drawnFor === pull.head.sha && stillFor === drawnFor,
    { drawnFor, stillFor },
  );

  await appears(
    "and the page says it has changed",
    /has changed since you opened it/,
  );
  const past = await station.innerText();
  check(
    "its merge box reads as past, in one line of words",
    /When you opened this: Some checks haven't finished/.test(past),
    past.slice(0, 200),
  );
  const pressable = await station
    .locator("button[type=submit]:enabled")
    .allInnerTexts();
  check("with nothing there to press", pressable.length === 0, pressable);
  await page.locator(".live-off").scrollIntoViewIfNeeded();
  await everywhere("pushed-to");

  const box2 = page.locator(".composer textarea").first();
  await box2.fill("Kept through it");
  await station.locator("summary", { hasText: "Change…" }).click();
  await station.locator("#commit-title").fill("Tides, squashed");
  await station.locator("#commit-message").fill("Five minutes of care.");
  await page.locator(".live-off button", { hasText: "Reload" }).click();
  await page.waitForFunction("window.stayed !== true");
  await page.waitForTimeout(1500);
  check(
    "Reload shows the newer commit, and keeps what was being written",
    (await page.locator(heads).first().inputValue()) !== drawnFor &&
      (await box2.inputValue()) === "Kept through it",
    await box2.inputValue(),
  );
  const message = station.locator("#commit-message");
  await message.waitFor({ state: "visible", timeout: SOON }).catch(() => null);
  check(
    "a commit message being written is there too, unfolded, though its form comes later",
    (await message.isVisible()) &&
      (await message.inputValue()) === "Five minutes of care." &&
      (await station.locator("#commit-title").inputValue()) ===
        "Tides, squashed",
  );
  await station.scrollIntoViewIfNeeded();
  await everywhere("reloaded");
  // Merged elsewhere next: the box waits for whoever is writing in it, so its words are cleared first.
  await station.locator("#commit-title").fill("");
  await message.fill("");
  await page.locator("h1").click();

  // Merged by somebody else while it's open.
  const newest = await call<Made>("GET", `pulls/${String(pull.number)}`);
  await status(newest.head.sha, "pending");
  await page.reload();
  await page.evaluate(MARK);
  await box.fill("Half a thought");
  await call("PUT", `pulls/${String(pull.number)}/merge`, {
    sha: newest.head.sha,
  });
  await appears("a merge made elsewhere shows", /^\s*Merged\s*$/);
  const left = await page.locator("main").innerText();
  check(
    "nothing beside it is still an open one's",
    !/Merge into|Request a review|Convert to draft|Close pull request/.test(
      left,
    ),
    left.slice(-900),
  );
  check(
    "and what somebody was writing is still there",
    (await box.inputValue()) === "Half a thought",
  );
  await everywhere("merged");

  // A workflow run by hand.
  await write("hand", ".github/workflows/hand.yml", "main").catch(() => null);
  const file =
    "name: Tide tables\non:\n  workflow_dispatch:\njobs:\n  tides:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo high\n";
  await call("PUT", "contents/.github/workflows/tides.yml", {
    message: "Run the tide tables by hand",
    content: Buffer.from(file).toString("base64"),
    branch: "main",
  });
  for (let i = 0; i < 20; i++) {
    await page.goto(`${base}/${REPO}/actions`);
    const link = page.locator(".wf-nav a", { hasText: "Tide tables" });
    if ((await link.count()) > 0) {
      await link.first().click();
      break;
    }
    await page.waitForTimeout(1000);
  }
  await page
    .locator("summary, button", { hasText: "Run workflow" })
    .first()
    .click();
  await page
    .locator("form button[type=submit]", { hasText: "Run workflow" })
    .last()
    .click();
  await page.waitForURL(/since=/);
  await page.evaluate(MARK);
  await shot("workflow-pressed");
  await appears("a run started by hand is listed", /is listed below/);
  await everywhere("workflow-listed");

  // A webhook's ping.
  await page.goto(`${base}/${REPO}/settings/hooks/new`);
  await page
    .getByLabel("Payload URL")
    .fill("https://deploy.harbor.invalid/hooks");
  await page.getByRole("button", { name: "Add webhook" }).click();
  await page.waitForURL(/did=added/);
  await page.locator("button", { hasText: /^Ping$/ }).click();
  await page.waitForURL(/did=pinged/);
  await page.evaluate(MARK);
  await appears("a ping's answer is listed", /It arrived|It didn't arrive/);
  await everywhere("hook-pinged");
}
