// A merge queue puts a pull request out over its checks: its page names the one that failed on the queued merge and
// leads to it, apart from its own, which passed; and what the page answered as it went in line is gone. Then one whose
// check nothing ever reports there, which takes a minute, the queue's shortest wait. The conversation says each too, with
// no reload, and whoever is reading or writing below it when it does stays where they are, in Chrome and WebKit.
//
//   node scripts/look.ts --walk scripts/walk-queue-out.ts
import { type Page, webkit } from "playwright-core";
import type { Walk } from "./look.ts";

const NAME = "walk-queue-out";
const CHECK = "tide-tables";
const LOG = "https://ci.example/tide-tables/41";

export default async function walk(w: Walk): Promise<void> {
  const { base, check, page, seed } = w;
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
  const { full_name } = await call<{ full_name: string }>(
    "POST",
    "/user/repos",
    { name: NAME, auto_init: true },
  );
  const at = `/repos/${full_name}`;
  const main = await call<{ object: { sha: string } }>(
    "GET",
    `${at}/git/ref/heads/main`,
  );
  await call("POST", `${at}/git/refs`, {
    ref: "refs/heads/tides",
    sha: main.object.sha,
  });
  await call("PUT", `${at}/contents/tides.md`, {
    message: "Add the tide table",
    content: Buffer.from("High water\n").toString("base64"),
    branch: "tides",
  });
  const pull = await call<{ number: number; head: { sha: string } }>(
    "POST",
    `${at}/pulls`,
    { title: "Add the tide table", head: "tides", base: "main" },
  );
  await call("POST", `${at}/rulesets`, {
    name: "queue",
    target: "branch",
    enforcement: "active",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    rules: [
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: false,
          required_status_checks: [{ context: CHECK }],
        },
      },
      {
        type: "merge_queue",
        parameters: {
          check_response_timeout_minutes: 1,
          grouping_strategy: "ALLGREEN",
          max_entries_to_build: 5,
          max_entries_to_merge: 1,
          merge_method: "MERGE",
          min_entries_to_merge: 1,
          min_entries_to_merge_wait_minutes: 0,
        },
      },
    ],
  });
  const report = (sha: string, state: "success" | "failure") =>
    call("POST", `${at}/statuses/${sha}`, {
      state,
      context: CHECK,
      target_url: LOG,
    });
  await report(pull.head.sha, "success");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/${full_name}/pull/${String(pull.number)}`);
  await page.locator('button:has-text("Add to merge queue")').first().click();
  const box = page.locator("#merge");
  await box.getByText("1st in line.").first().waitFor();
  check(
    "first in line, it isn't said to wait for others",
    !/ahead of it when|ones ahead/.test(await box.innerText()),
    await box.innerText(),
  );
  await w.shot("queue-first-390-light");
  const groups = () =>
    call<{ object: { sha: string } }[]>(
      "GET",
      `${at}/git/matching-refs/heads/gh-readonly-queue`,
    );
  let group = (await groups())[0];
  for (let i = 0; i < 60 && group === undefined; i++) {
    await page.waitForTimeout(1_000);
    group = (await groups())[0];
  }
  if (group === undefined) throw new Error("its queued merge was never built");

  // Four who have it open below the conversation: two writing a comment, two only reading.
  const COMPOSER = "#comment-body";
  const safari =
    process.env.PROGRAM_WEBKIT === undefined
      ? undefined
      : await webkit.connect(process.env.PROGRAM_WEBKIT);
  const chrome = page.context().browser();
  const below: { who: string; page: Page; before: string }[] = [];
  const where = (p: Page): Promise<string> =>
    p.evaluate<string>(
      `(() => { const t = document.querySelector(${JSON.stringify(COMPOSER)}); return [Math.round(t.getBoundingClientRect().top), t.value, t.selectionStart, document.activeElement === t].join(" | "); })()`,
    );
  for (const [engine, browser] of [
    ["chrome", chrome],
    ["safari", safari],
  ] as const) {
    if (browser === undefined || browser === null) continue;
    for (const doing of ["writing", "reading"] as const) {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
      });
      await context.addCookies([
        { name: "githost_session", value: seed.session, url: base },
      ]);
      const p = await context.newPage();
      p.setDefaultTimeout(20_000);
      await p.goto(`${base}/${full_name}/pull/${String(pull.number)}`);
      const write = p.locator(COMPOSER).first();
      if (doing === "writing") {
        await write.focus();
        await write.fill("One question about the tide table:");
      }
      await p.evaluate(
        `document.querySelector(${JSON.stringify(COMPOSER)}).scrollIntoView({ block: "center" })`,
      );
      await p.waitForTimeout(500);
      below.push({
        who: `${engine}, ${doing}`,
        page: p,
        before: await where(p),
      });
    }
  }
  await report(group.object.sha, "failure");
  await box
    .getByText("Taken out of the merge queue")
    .waitFor({ timeout: 60_000 });

  for (const b of below) {
    const line = b.page.getByText(/took this out of/);
    const came = await line.waitFor({ timeout: 60_000 }).then(
      () => true,
      () => false,
    );
    await b.page.waitForTimeout(500);
    const after = await where(b.page);
    check(
      `${b.who}: the conversation says it with no reload, and nothing below slides`,
      came && after === b.before,
      { came, before: b.before, after },
    );
    await b.page.context().close();
  }
  await safari?.close();

  const said = await box.innerText();
  check("what it answered going in line is gone", !/1st in line/.test(said), {
    said,
  });
  const lost = box.locator('[data-queue="REMOVED"]');
  check(
    "the check that failed on its queued merge is named",
    /Required check failed\s+tide-tables/.test(await lost.innerText()),
    { said },
  );
  check(
    "and leads to what reported it",
    (await lost.locator("a").getAttribute("href")) === LOG,
    await lost.innerHTML(),
  );
  check(
    "its own checks are said to be the pull request's",
    /Queued merge[\s\S]*This pull request[\s\S]*1 successful/i.test(said),
    { said },
  );
  const line = page.getByText(/took this out of/);
  check(
    "the conversation names it too, with no reload",
    /queued merge \(tide-tables\)/.test(await line.first().innerText()),
    await line.first().innerText(),
  );
  // The page's address still holds what it answered.
  await page.reload();
  check(
    "nor does the old answer come back with a reload",
    !/1st in line/.test(await box.innerText()),
    await box.innerText(),
  );
  check(
    "and says it once",
    (await line.count()) === 1,
    await line.allInnerTexts(),
  );
  const shots = async (name: string): Promise<void> => {
    for (const [width, colorScheme] of [
      [1440, "light"],
      [1440, "dark"],
      [390, "dark"],
      [390, "light"],
    ] as const) {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width, height: 844 });
      await box.scrollIntoViewIfNeeded();
      await w.shot(`${name}-${String(width)}-${colorScheme}`);
    }
  };
  await shots("queue-out");

  await page.locator('button:has-text("Add to merge queue")').first().click();
  await box.getByText("1st in line.").first().waitFor();
  await box.getByText("Required check never reported").waitFor({
    timeout: 180_000,
  });
  check(
    "a check nothing reported there is said to be that, with what to look at",
    /tide-tables\. A workflow runs on a queued merge only with merge_group/.test(
      await lost.innerText(),
    ) && (await lost.locator("a.mono").count()) === 0,
    await lost.innerHTML(),
  );
  await shots("queue-silent");
}
