// Moving a repository to an organization its person owns, signed in at 390 and 1440, light and dark, on made-up content.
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
  await api("POST", "/api/v3/admin/organizations", mara.token, {
    login: "tidewater",
  });
  await api("POST", "/api/v3/user/repos", mara.token, {
    name: "harbor",
    private: true,
    description: "Berths, cranes and tugs: booking for one small harbor",
  });
  await api("PUT", "/api/v3/repos/mara/harbor/contents/README.md", mara.token, {
    message: "Start the harbor",
    content: Buffer.from(
      "# Harbor\n\nBooking for berths, cranes and tugs.\n",
    ).toString("base64"),
  });
  // What the confirmation counts as staying behind: a webhook and two Actions variables.
  await api("POST", "/api/v3/repos/mara/harbor/hooks", mara.token, {
    config: { url: "https://hooks.example.com/harbor", content_type: "json" },
    events: ["push"],
  });
  for (const name of ["BERTHS", "CRANES"])
    await api(
      "POST",
      "/api/v3/repos/mara/harbor/actions/variables",
      mara.token,
      {
        name,
        value: "4",
      },
    );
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

  const S = "/mara/harbor/settings";
  const toDanger = async (p: Page): Promise<void> => {
    await p.locator("#danger").scrollIntoViewIfNeeded();
  };
  await look("danger", `${S}#danger`, { act: toDanger, full: false });
  await look("pick", `${S}?confirm=transfer#danger`, {
    act: async (p) => {
      await toDanger(p);
      check(
        "only tidewater is offered",
        (await p.locator("#move-to option").allInnerTexts()).join(",") ===
          "tidewater",
      );
    },
    full: false,
  });
  await look("confirm", `${S}?confirm=transfer&to=tidewater#danger`, {
    act: async (p) => {
      await p.locator("#transfer").scrollIntoViewIfNeeded();
      check(
        "it asks the act and the thing",
        (await p.locator("#transfer-t").innerText()) ===
          "Transfer mara/harbor to tidewater?",
      );
      const deleted = await p
        .locator(".confirm-facts li", { hasText: "Deleted:" })
        .innerText();
      check(
        "it counts what's deleted",
        deleted === "Deleted: 1 webhook and 2 Actions variables.",
        deleted,
      );
    },
    full: false,
  });
  await step("move it", async () => {
    const c = await context("mara", 390, "light");
    const p = await open(c, `${S}?confirm=transfer&to=tidewater#danger`);
    await p.locator("#verify-move").fill("mara/harbor");
    await Promise.all([
      p.waitForNavigation(),
      p.getByRole("button", { name: "Transfer mara/harbor" }).click(),
    ]);
    check(
      "it lands on the new address's settings, saying so",
      p.url().startsWith(BASE + "/tidewater/harbor/settings?done="),
      p.url(),
    );
    pictures.push([
      "moved-390-light",
      await p.screenshot({ type: "jpeg", quality: 60 }),
    ]);
    await p.goto(BASE + "/mara/harbor");
    check(
      "the old address leads to the new",
      p.url() === BASE + "/tidewater/harbor",
      p.url(),
    );
    await c.close();
  });
  await look("after", "/tidewater/harbor", { widths: [1440] });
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
