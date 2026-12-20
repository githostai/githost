// A repository's rows from the parity inventory, used signed in at 390 and 1440, light and dark, on
// made-up content: a branch rule stops a matching branch being made only when it asks to, and a
// release's files are attached, replaced and removed from its page; a mirror that can't push says so.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright-core";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, ["mara"]);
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

let browser: Browser | undefined;
try {
  if (!ready)
    throw new Error("serve didn't start: " + errs.slice(-30).join("\n"));
  const mara = await claimFirstAdminSession(BASE, code, "mara");
  await api("POST", "/api/v3/user/repos", mara.token, {
    name: "harbor",
    description: "Berths, cranes and tugs: booking for one small harbor",
    private: false,
  });
  await api("PUT", "/api/v3/repos/mara/harbor/contents/README.md", mara.token, {
    message: "Start the harbor",
    content: Buffer.from(
      "# Harbor\n\nBooking for berths, cranes and tugs.\n",
    ).toString("base64"),
  });
  // A rule that asks for pull requests, and one that also stops a matching branch being made.
  const ruleset = (name: string, pattern: string, creation: boolean) =>
    api("POST", "/api/v3/repos/mara/harbor/rulesets", mara.token, {
      name,
      target: "branch",
      enforcement: "active",
      conditions: { ref_name: { include: [pattern], exclude: [] } },
      rules: [
        {
          type: "pull_request",
          parameters: {
            required_approving_review_count: 1,
            dismiss_stale_reviews_on_push: false,
            require_code_owner_review: false,
            require_last_push_approval: false,
            required_review_thread_resolution: false,
          },
        },
        ...(creation ? [{ type: "creation" }] : []),
      ],
    });
  await ruleset("Releases", "refs/heads/release/*", false);
  await ruleset("Frozen", "refs/heads/frozen/*", true);
  const people = { mara: mara.session };

  browser = await chromium.launch({ channel: "chrome" });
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
      act?: (p: Page, width: number) => Promise<void>;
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
            await opts.act?.(page, w);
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

  const B = "/mara/harbor/branches";
  /** Fills New branch and submits it, from main. */
  const make = async (p: Page, branch: string): Promise<void> => {
    await p.fill("#nb-name", branch);
    await p.fill("#nb-from", "main");
    await Promise.all([
      p.waitForEvent("framenavigated"),
      p.getByRole("button", { name: "Create branch" }).click(),
    ]);
    await p.waitForLoadState("load");
  };
  // A rule that asks for pull requests lets a matching branch be made: each view makes its own.
  await look("branch-made", `${B}?new=1`, {
    act: async (p, w) => {
      const scheme = await p.evaluate(() =>
        matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
      );
      const branch = `release/${String(w)}-${scheme}`;
      await make(p, branch);
      check(
        `${branch}: made, under a rule that asks only for pull requests`,
        (await p.locator(".nb-error").count()) === 0 &&
          (await p.getByText(branch, { exact: true }).count()) > 0,
        p.url(),
      );
    },
  });
  // One that stops matching branches being made says so, in the form.
  await look("branch-refused", `${B}?new=1`, {
    act: async (p) => {
      await make(p, "frozen/1");
      const said = await p
        .locator(".nb-error")
        .innerText()
        .catch(() => "");
      check(
        "frozen/1: refused, saying the rule stops it",
        said.startsWith(
          "A branch rule stops it: new branches named frozen/* aren't allowed here.",
        ),
        said,
      );
    },
    full: false,
  });

  // A release's files, attached, replaced and removed from its page: each view its own release.
  const file = (name: string, text: string) => ({
    name,
    mimeType: "text/plain",
    buffer: Buffer.from(text),
  });
  const save = async (p: Page): Promise<void> => {
    await Promise.all([
      p.waitForURL(/\/releases\/tag\//, { timeout: 60_000 }),
      p.getByRole("button", { name: "Update release" }).click(),
    ]);
    await p.waitForLoadState("load");
  };
  const listed = (p: Page): Promise<string[]> =>
    p.locator("a[download]").allInnerTexts();
  interface Release {
    assets: { name: string; size: number }[];
  }
  const replaced = "berth,length\n1,40\n2,55\n3,70\n";
  for (const w of [390, 1440])
    for (const scheme of ["light", "dark"] as const)
      await step(`release files ${String(w)} ${scheme}`, async () => {
        const tag = `v1.${String(w)}-${scheme}`;
        await api("POST", "/api/v3/repos/mara/harbor/releases", mara.token, {
          tag_name: tag,
          target_commitish: "main",
          name: `Harbor ${tag}`,
          body: "Berths for the spring.",
        });
        const c = await context("mara", w, scheme);
        const edit = `/mara/harbor/releases/edit/${tag}`;
        const p = await open(c, edit);
        await p.setInputFiles("#rel-add", [
          file("berths.csv", "berth,length\n1,40\n"),
          file("tide-table.txt", "high 06:12\n"),
        ]);
        await save(p);
        const attached = await listed(p);
        check(
          `${tag}: both files attached`,
          attached.some((t) => t.includes("berths.csv")) &&
            attached.some((t) => t.includes("tide-table.txt")),
          attached,
        );
        pictures.push([
          `release-attached-${String(w)}-${scheme}`,
          await p.screenshot({ type: "jpeg", quality: 60, fullPage: true }),
        ]);
        // The same name again replaces it; a box ticked removes the other.
        await p.goto(BASE + edit, { waitUntil: "load" });
        await p.setInputFiles("#rel-add", [file("berths.csv", replaced)]);
        await p
          .locator('li[data-name="tide-table.txt"] input[name="remove"]')
          .check();
        pictures.push([
          `release-editing-${String(w)}-${scheme}`,
          await p.screenshot({ type: "jpeg", quality: 60, fullPage: true }),
        ]);
        await save(p);
        const after = await listed(p);
        check(
          `${tag}: berths.csv replaced, tide-table.txt removed`,
          after.length === 1 && after[0]?.includes("berths.csv") === true,
          after,
        );
        const { assets } = await api<Release>(
          "GET",
          `/api/v3/repos/mara/harbor/releases/tags/${tag}`,
          mara.token,
        );
        check(
          `${tag}: the file there now is the new one`,
          assets.length === 1 &&
            assets[0]?.name === "berths.csv" &&
            assets[0].size === Buffer.byteLength(replaced),
          assets,
        );
        pictures.push([
          `release-after-${String(w)}-${scheme}`,
          await p.screenshot({ type: "jpeg", quality: 60, fullPage: true }),
        ]);
        await c.close();
      });

  // A mirror that can't push says so on its page. Here the engine is a native process, which never
  // pushes a mirror (only a Container does, through the key door), so every push fails as one would.
  const HOST = "git.harbor-mirror.example.org";
  const M = "/mara/harbor/settings/mirror";
  await api("PUT", "/api/repos/mara/harbor/keys/MIRROR_TOKEN", mara.token, {
    value: "made-up-" + "m".repeat(32),
    where: {
      hosts: [HOST],
      headers: [{ header: "authorization", how: "basic" }],
      calls: null,
    },
  });
  await api(
    "PUT",
    "/api/repos/mara/harbor/keys/MIRROR_TOKEN/mirror",
    mara.token,
    {},
  );
  await api("PUT", "/api/repos/mara/harbor/mirror", mara.token, {
    remote: `${HOST}/mara/harbor`,
    key: "MIRROR_TOKEN",
  });
  await api("POST", "/api/repos/mara/harbor/mirror/push", mara.token);
  interface Mirror {
    pending: boolean;
    lastPush: { ok: boolean; error: string | null } | null;
  }
  let tried: Mirror | undefined;
  for (let i = 0; i < 60; i++) {
    const m = await api<Mirror>(
      "GET",
      "/api/repos/mara/harbor/mirror",
      mara.token,
    );
    if (!m.pending && m.lastPush !== null) {
      tried = m;
      break;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  check(
    "the mirror tried a push, and it didn't go",
    tried?.lastPush?.ok === false,
    tried,
  );
  await look("mirror-failed", M, {
    act: async (p) => {
      const said = await p.locator(".flash").first().innerText();
      check(
        "its page warns that the last push failed, why in plain words, and when it tries again",
        /^Last push failed/.test(said) &&
          /doesn.t push to other hosts/.test(said) &&
          /tries again in/.test(said),
        said,
      );
      check(
        "Push now is beside it",
        (await p.locator(".flash button", { hasText: "Push now" }).count()) ===
          1,
      );
      await p.locator(".mi-details summary").click();
    },
  });
  // The key taken back: the page says no push starts until it's given again.
  await api(
    "DELETE",
    "/api/repos/mara/harbor/keys/MIRROR_TOKEN/mirror",
    mara.token,
  );
  await look("mirror-key-taken", M, {
    act: async (p) => {
      const said = await p.locator(".flash").first().innerText();
      check(
        "its page says it can't push now, and what would let it",
        /can.t push now/i.test(said),
        said,
      );
      const page = await p.locator("main").innerText();
      check(
        "while the key is gone, it offers no push and promises no retry",
        !/tries again/.test(page) &&
          (await p.getByRole("button", { name: "Push now" }).count()) === 0,
        page.slice(0, 600),
      );
    },
  });
  // Set up again toward a host the key isn't for: the form says so beside the key.
  await api("DELETE", "/api/repos/mara/harbor/mirror", mara.token);
  await api(
    "PUT",
    "/api/repos/mara/harbor/keys/MIRROR_TOKEN/mirror",
    mara.token,
    {},
  );
  await look("mirror-wrong-host", M, {
    act: async (p) => {
      await p.fill("#mi-remote", "git.elsewhere.example.net/mara/harbor");
      await Promise.all([
        p.waitForEvent("framenavigated"),
        p.getByRole("button", { name: "Mirror it" }).click(),
      ]);
      await p.waitForLoadState("load");
      const said = await p
        .locator("#mi-key-why")
        .innerText()
        .catch(() => "");
      check(
        "a host the key isn't for is refused beside the key",
        said !== "",
        said,
      );
    },
  });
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
if (bad > 0) console.log("serve's last words:\n" + errs.slice(-60).join("\n"));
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
