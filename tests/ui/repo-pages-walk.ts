// A signed-in walk of the repository pages, on a githost of its own with a made-up repository: what
// each page is for, done as the person it's for, and its pictures at 390 and 1440, light and dark.
// The pictures go into the log as lines starting SHOT (base64 of a JPEG). Everything in it is invented.
//
//   node tests/ui/repo-pages-walk.ts      (after pnpm build)
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright-core";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const R = "/mara/yard";
const idp = await claimIdp(BASE, ["mara", "reader"]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ACCEPTANCE_TOKEN: "t" + code,
    ADMIN_CLAIM: code,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const errs: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => errs.push(l));
const ready = await new Promise<boolean>((done) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    if (l.includes("ready")) done(true);
  });
  serve.on("exit", () => done(false));
});

let bad = 0;
const pictures: [string, Buffer][] = [];
const check = (what: string, ok: boolean, saw?: unknown): void => {
  if (!ok) bad++;
  console.log(
    `${ok ? "ok   " : "FAIL "}${what}${saw === undefined ? "" : `  ${JSON.stringify(saw)}`}`,
  );
};
async function step(what: string, f: () => Promise<void>): Promise<void> {
  try {
    await f();
  } catch (e) {
    check(`${what} (stopped)`, false, String(e).slice(0, 700));
  }
}
async function api<T>(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<T> {
  const r = await fetch(BASE + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const t = await r.text();
  if (!r.ok)
    throw new Error(`${method} ${path} ${String(r.status)} ${t.slice(0, 300)}`);
  return (t === "" ? null : JSON.parse(t)) as T;
}

// ---- The repository: 130 old branches, one pushed last, a merged pull request, a commit too long to open whole.
const DIR = mkdtempSync(join(tmpdir(), "yard-"));
const git = (...a: string[]): string =>
  execFileSync("git", a, {
    cwd: DIR,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1 << 26,
  }).trim();
function commit(
  message: string,
  files: Record<string, string>,
  daysAgo: number,
): string {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(DIR, p)), { recursive: true });
    writeFileSync(join(DIR, p), c);
  }
  git("add", "-A");
  const at = new Date(Date.now() - daysAgo * 864e5).toISOString();
  execFileSync("git", ["commit", "-qm", message], {
    cwd: DIR,
    env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
  });
  return git("rev-parse", "HEAD");
}
const rows = (n: number, f: (i: number) => string): string =>
  Array.from({ length: n }, (_, i) => f(i + 1)).join("\n") + "\n";
const README = `# Yard\n\nBooking for berths, cranes and tugs in one small harbor.\n\n${Array.from(
  { length: 14 },
  (_, i) =>
    `## Part ${String(i + 1)}\n\nWhat this part of the yard does, who keeps it, and how to run it on your own machine. It has enough words in it to fill a paragraph on a phone and on a desk.\n\n- one thing to know\n- another thing to know\n`,
).join("\n")}`;
const LAST = "fix/berth-clock-shows-the-wrong-day-after-midnight";

let browser: Browser | undefined;
try {
  if (!ready)
    throw new Error("serve didn't start: " + errs.slice(-30).join("\n"));
  const mara = await claimFirstAdminSession(BASE, code, "mara");
  await api("POST", "/api/v3/admin/users", mara.token, { login: "reader" });
  const link = await api<{ url: string }>(
    "POST",
    "/api/admin/signin/links",
    mara.session,
    { login: "reader" },
  );
  const reader = await signInByLink(BASE, link.url, "reader", "reader");
  await api("POST", "/api/v3/user/repos", mara.token, {
    name: "yard",
    private: true,
    description: "Berths, cranes and tugs: booking for one small harbor",
  });
  await api("POST", "/api/v3/user/repos", mara.token, {
    name: "charts",
    description: "Depth charts, redrawn each spring",
  });
  await step("the reader is added", async () => {
    await api(
      "PUT",
      "/api/v3/repos/mara/yard/collaborators/reader",
      mara.token,
      { permission: "pull" },
    );
    const asked = await api<{ id: number }[]>(
      "GET",
      "/api/v3/user/repository_invitations",
      reader.token,
    );
    for (const i of asked)
      await api(
        "PATCH",
        `/api/v3/user/repository_invitations/${String(i.id)}`,
        reader.token,
      );
  });

  git("init", "-q", "-b", "main");
  git("config", "user.name", "mara");
  git("config", "user.email", "mara@claim.test");
  git(
    "remote",
    "add",
    "origin",
    BASE.replace("://", `://mara:${mara.token}@`) + "/mara/yard.git",
  );
  commit(
    "Start the yard",
    { "README.md": README, "package.json": '{ "name": "yard" }\n' },
    40,
  );
  const old = commit(
    "Say where the yard stands",
    {
      "STATUS.md":
        "# Status\n\nBerth booking is open to the pilot group. Cranes come next.\n\n## Open questions\n\n- Does a tug need its own calendar, or does it follow the berth's?\n- Who answers the phone on public holidays?\n",
      "projects/berths/STATUS.md":
        "# Berths\n\nThe pilot group books berths; two bugs left before it opens to everyone.\n",
      "projects/berths/PLAN.md":
        "# Berths: the plan\n\nOpen to the pilot group, then everyone.\n",
      "projects/cranes/STATUS.md":
        "# Cranes\n\nWaiting on the maker's answer about the load sensor.\n",
      "src/berth.ts": rows(
        40,
        (i) => `export const berth${String(i)} = ${String(i)};`,
      ),
    },
    20,
  );
  git("push", "-q", "origin", "main");
  git(
    "push",
    "-q",
    "origin",
    ...Array.from(
      { length: 130 },
      (_, i) =>
        `${old}:refs/heads/archive/${String(i + 1).padStart(3, "0")}-old-trial`,
    ),
  );
  for (const [n, title] of [
    ["tides", "Show the tide on each berth"],
    ["names", "Let a skipper name their boat"],
  ] as const) {
    await step(`merge ${n}`, async () => {
      git("checkout", "-q", "-B", `feat/${n}`, "main");
      commit(
        title,
        {
          [`src/${n}.ts`]: rows(
            12,
            (i) => `export const ${n}${String(i)} = "${n}";`,
          ),
        },
        3,
      );
      git("push", "-q", "origin", `feat/${n}`);
      const pr = await api<{ number: number }>(
        "POST",
        "/api/v3/repos/mara/yard/pulls",
        mara.token,
        { title, head: `feat/${n}`, base: "main" },
      );
      await api(
        "PUT",
        `/api/v3/repos/mara/yard/pulls/${String(pr.number)}/merge`,
        mara.token,
        { merge_method: "merge" },
      );
      git("fetch", "-q", "origin");
      git("checkout", "-q", "-B", "main", "origin/main");
    });
  }
  const nested = rows(
    60,
    (i) =>
      `${" ".repeat((i % 6) * 4)}if (berth.isOpen(${String(i)}) && tide.isHighEnough(${String(i)}, vessel.draft)) return schedule.bookTheNextFreeSlotFor(vessel);`,
  );
  const big = commit(
    "Rebuild the schedule from the harbor's old tables",
    {
      "data/tides.csv": rows(900, (i) => `${String(i)},high,${String(i * 3)}`),
      "pnpm-lock.yaml": rows(
        300,
        (i) => `  pkg-${String(i)}: 1.0.${String(i)}`,
      ),
      "src/schedule.ts": nested,
      ...Object.fromEntries(
        Array.from({ length: 6 }, (_, k) => [
          `src/slots/slot-${String(k + 1)}.ts`,
          rows(120, (i) => `export const slot${String(i)} = ${String(i * k)};`),
        ]),
      ),
    },
    1,
  );
  git("push", "-q", "origin", "main");
  git("checkout", "-q", "-B", LAST, "main");
  commit(
    "Count the day in the harbor's own time",
    { "src/clock.ts": rows(8, (i) => `export const c${String(i)} = 1;`) },
    0,
  );
  git("push", "-q", "origin", LAST);
  commit(
    "Count the day in the harbor's own time, at midnight too",
    { "src/clock.ts": rows(9, (i) => `export const c${String(i)} = 2;`) },
    0,
  );
  execFileSync(
    "git",
    [
      "commit",
      "-q",
      "--amend",
      "-m",
      "Count the day in the harbor's own time, midnight included",
    ],
    { cwd: DIR },
  );
  git("push", "-q", "origin", LAST);
  git("reset", "-q", "--hard", "HEAD~1");
  commit(
    "Use the harbor's clock everywhere",
    { "src/clock.ts": rows(9, (i) => `export const c${String(i)} = 3;`) },
    0,
  );
  git("push", "-q", "-f", "origin", LAST);
  await step("an issue for mara", async () => {
    const m = await api<{ number: number }>(
      "POST",
      "/api/v3/repos/mara/yard/milestones",
      mara.token,
      {
        title: "Open to everyone",
        due_on: new Date(Date.now() + 5 * 864e5).toISOString(),
      },
    );
    await api("POST", "/api/v3/repos/mara/yard/issues", mara.token, {
      title: "Berth 4 is bookable while the crane is on it",
      assignees: ["mara"],
      milestone: m.number,
    });
  });
  const WF =
    "name: CI\non:\n  workflow_dispatch:\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo building; sleep 240\n";
  await step("a workflow", async () => {
    git("checkout", "-q", "main");
    commit("Build on every change", { ".github/workflows/ci.yml": WF }, 0);
    git("push", "-q", "origin", "main");
    await api(
      "POST",
      "/api/v3/repos/mara/yard/actions/workflows/ci.yml/dispatches",
      mara.token,
      { ref: "main" },
    );
  });

  // ---- The walk
  browser = await chromium.launch({ channel: "chrome" });
  const people = { mara: mara.session, reader: reader.session };
  const context = async (
    who: keyof typeof people,
    width: number,
    scheme: "light" | "dark",
  ): Promise<BrowserContext> => {
    const c = await browser!.newContext({
      viewport: { width, height: 900 },
      colorScheme: scheme,
      isMobile: width < 500,
      hasTouch: width < 500,
    });
    await c.addCookies([
      { name: "githost_session", value: people[who], url: BASE },
    ]);
    c.setDefaultTimeout(20_000);
    return c;
  };
  const open = async (c: BrowserContext, path: string): Promise<Page> => {
    const page = await c.newPage();
    page.on("pageerror", (e) =>
      check(`no script error at ${path}`, false, e.message),
    );
    const r = await page.goto(BASE + path, { waitUntil: "load" });
    check(`${path} answers 200`, r?.status() === 200, r?.status());
    return page;
  };
  /** One picture at each width and theme, after `act`; a page never scrolls sideways. */
  const look = async (
    name: string,
    path: string,
    opts: {
      who?: keyof typeof people;
      act?: (p: Page) => Promise<void>;
      full?: boolean;
      widths?: readonly number[];
    } = {},
  ): Promise<void> => {
    await Promise.all(
      (opts.widths ?? [390, 1440]).flatMap((w) =>
        (["light", "dark"] as const).map((scheme) =>
          step(`${name} ${String(w)} ${scheme}`, async () => {
            const c = await context(opts.who ?? "mara", w, scheme);
            const page = await open(c, path);
            await opts.act?.(page);
            await page.waitForTimeout(400);
            const [sw, h] = await page.evaluate(
              () =>
                [
                  document.documentElement.scrollWidth,
                  document.documentElement.scrollHeight,
                ] as const,
            );
            check(
              `${name} ${String(w)} ${scheme}: no sideways scroll`,
              sw <= w,
              { sw, h },
            );
            const full = opts.full !== false;
            pictures.push([
              `${name}-${String(w)}-${scheme}`,
              await page.screenshot({
                type: "jpeg",
                quality: 60,
                ...(full
                  ? {
                      fullPage: true,
                      clip: {
                        x: 0,
                        y: 0,
                        width: w,
                        height: Math.min(h, w < 500 ? 3200 : 2000),
                      },
                    }
                  : {}),
              }),
            ]);
            await c.close();
          }),
        ),
      ),
    );
  };

  // A queued run, canceled from its own page.
  let run = "";
  await step("cancel a queued run", async () => {
    const c = await context("mara", 1440, "light");
    const runs = await api<{ workflow_runs: { id: number; status: string }[] }>(
      "GET",
      "/api/v3/repos/mara/yard/actions/runs",
      mara.token,
    );
    run = `${R}/actions/runs/${String(runs.workflow_runs[0]?.id)}`;
    console.log("note  the run is", runs.workflow_runs[0]?.status);
    const page = await open(c, run);
    await page.waitForTimeout(3000);
    await page
      .locator('form:has(input[value="cancel"]) button')
      .first()
      .click();
    await page.waitForLoadState("load");
    for (let i = 0; i < 20; i++) {
      const now = await api<{ status: string }>(
        "GET",
        `/api/v3/repos/mara/yard${run.slice(R.length)}`,
        mara.token,
      );
      if (now.status === "completed") break;
      await page.waitForTimeout(1500);
    }
    await page.goto(BASE + run);
    const text = await page.locator("main").innerText();
    check(
      "the canceled run says who canceled it",
      /cancel/i.test(text) && /mara/.test(text),
      text.slice(0, 700),
    );
    await c.close();
  });

  await step("what's offered as a pull request", async () => {
    const c = await context("mara", 1440, "light");
    const page = await open(c, R);
    const offers = await page
      .locator('a:has-text("Compare & pull request")')
      .evaluateAll((l) =>
        l.map((x) => decodeURIComponent(x.getAttribute("href") ?? "")),
      );
    check(
      "only the branch nobody has proposed",
      offers.length === 1 && offers[0]?.includes(LAST) === true,
      offers,
    );
    check(
      "and none counted past it",
      !/more recently pushed/.test(await page.locator("main").innerText()),
    );
    await page.goto(`${BASE}/repos`);
    const recent = await page.locator(".rp-recent").innerText();
    check(
      "Repositories shows the pushes as recent activity",
      !/No activity yet/.test(recent),
      recent.slice(0, 300),
    );
    await page.goto(`${BASE}/activity`);
    console.log(
      "note  Activity reads",
      JSON.stringify((await page.locator("main").innerText()).slice(0, 500)),
    );
    await c.close();
  });

  await step("the pickers", async () => {
    const c = await context("mara", 1440, "light");
    const page = await open(c, `${R}/tree?ref=main&path=src`);
    await page.locator("[data-bpick] button").first().click();
    const names = await page
      .locator(".bpick-lists .bpick-name")
      .allInnerTexts();
    check(
      "main leads, then the branch pushed last",
      names[0] === "main" && names[1] === LAST,
      names.slice(0, 4),
    );
    check(
      "the foot says what's left out",
      /Showing 100/.test(await page.locator(".bpick-panel").innerText()),
    );
    await page.locator(".bpick-q").fill("130-old");
    const every = page.locator("[data-bpick-all]");
    check(
      "typing turns the foot into a search of every branch",
      /Search all branches for/.test(await every.innerText()),
      await every.getAttribute("href"),
    );
    await page.locator(".bpick-q").press("Enter");
    await page.waitForURL(/branches\?q=/);
    check(
      "and finds one the list left out",
      (await page.locator("main").innerText()).includes(
        "archive/130-old-trial",
      ),
    );
    await c.close();
  });

  await step("Load diff", async () => {
    const c = await context("mara", 1440, "light");
    const page = await open(c, `${R}/commit/${big}`);
    const html = await (
      await c.request.get(`${BASE}${R}/commit/${big}`)
    ).text();
    check(
      "a folded file's lines aren't sent",
      !html.includes("700,high,2100"),
      { bytes: html.length },
    );
    const a = page.locator('a[data-load-diff="data/tides.csv"]');
    await a.click();
    await page.locator('.file[data-path="data/tides.csv"] table').waitFor();
    check(
      "Load diff fills it in place",
      page.url().endsWith(big) &&
        (
          await page.locator('.file[data-path="data/tides.csv"]').innerText()
        ).includes("700,high,2100"),
      page.url(),
    );
    check(
      "and focus goes to it",
      await page.evaluate(
        () =>
          document.activeElement
            ?.closest(".file")
            ?.getAttribute("data-path") === "data/tides.csv",
      ),
    );
    await page.evaluate(async () => {
      for (let y = 0; y < 60; y++) {
        scrollBy(0, 600);
        await new Promise((r) => setTimeout(r, 100));
      }
    });
    await page.waitForTimeout(2500);
    check(
      "files folded for room load as they're reached",
      (await page.locator("a[data-load-diff][data-auto]").count()) === 0,
      await page
        .locator("a[data-load-diff]")
        .evaluateAll((l) => l.map((x) => x.getAttribute("data-load-diff"))),
    );
    check(
      "a lockfile still waits to be asked for",
      (await page.locator('a[data-load-diff="pnpm-lock.yaml"]').count()) === 1,
    );
    await c.close();
  });

  await step("Commits", async () => {
    const c = await context("mara", 1440, "light");
    const page = await open(c, `${R}/commits`);
    const text = await page.locator("main").innerText();
    check(
      "merges are left out, and a landed commit names its pull request",
      !/Merge pull request/.test(text) && /#\d/.test(text),
      text.slice(0, 900),
    );
    await page.goto(`${BASE}${R}/commits?merges=1`);
    check(
      "and shown when asked for",
      /Merge/.test(await page.locator("main").innerText()),
    );
    await c.close();
  });

  await step("Activity", async () => {
    const c = await context("mara", 1440, "light");
    const page = await open(
      c,
      `${R}/log?ref=${encodeURIComponent(`refs/heads/${LAST}`)}`,
    );
    check(
      "/log goes on to Activity, its branch kept",
      page.url().includes("/activity?ref="),
      page.url(),
    );
    const text = await page.locator("main").innerText();
    check(
      "the replaced tip can be restored",
      /Restore/.test(text),
      text.slice(0, 600),
    );
    await c.close();
    const r = await context("reader", 1440, "light");
    const seen = await open(r, `${R}/activity`);
    check(
      "someone who may only read is offered no Restore or removal",
      !/Restore…|Remove|removed for good/.test(
        await seen.locator("main").innerText(),
      ),
    );
    await r.close();
  });

  const openPicker = async (p: Page): Promise<void> => {
    await p.locator("[data-bpick] button").first().click();
  };
  await look("overview", R);
  await look("overview-reader", R, { who: "reader" });
  await look("repos", "/repos");
  await look("code-menu", `${R}/commits`, {
    widths: [390],
    full: false,
    act: async (p) => p.locator(".code-pick button").click(),
  });
  await look("picker", `${R}/tree?ref=main&path=src`, {
    full: false,
    act: openPicker,
  });
  await look("picker-search", `${R}/tree?ref=main&path=src`, {
    full: false,
    act: async (p) => {
      await openPicker(p);
      await p.locator(".bpick-q").fill("130-old");
    },
  });
  await look("commits", `${R}/commits`);
  await look("commits-merges", `${R}/commits?merges=1`);
  await look("branches", `${R}/branches`);
  await look("branches-none", `${R}/branches?q=nothing-like-this`);
  await look("commit", `${R}/commit/${big}`);
  await look("activity", `${R}/activity`);
  await look(
    "activity-branch",
    `${R}/activity?ref=${encodeURIComponent(`refs/heads/${LAST}`)}`,
  );
  await look("activity-reader", `${R}/activity`, { who: "reader" });
  if (run !== "") await look("run-canceled", run);
  await look("actions", `${R}/actions`);
  await look("releases-empty", `${R}/releases`);
  await look("releases-reader", `${R}/releases`, { who: "reader" });
} catch (e) {
  check(
    "the walk ran to its end",
    false,
    String((e as Error).stack).slice(0, 1500),
  );
} finally {
  await browser?.close().catch(() => undefined);
  serve.kill("SIGTERM");
  await idp.close().catch(() => undefined);
}
for (const [name, jpeg] of pictures) {
  const b = jpeg.toString("base64");
  for (let i = 0; i < b.length; i += 4000)
    console.log(`SHOT ${name} ${b.slice(i, i + 4000)}`);
}
console.log(
  bad === 0
    ? `walk passed, ${String(pictures.length)} pictures`
    : `walk: ${String(bad)} failed`,
);
// away.ts keeps only a failed command's log, and the pictures are in it.
process.exitCode = process.env.WALK_KEEP_LOG === "1" || bad > 0 ? 1 : 0;
setTimeout(() => process.exit(), 8000).unref();
