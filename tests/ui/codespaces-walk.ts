// Codespaces of one's own (program#474), used signed in on a served githost with them open
// (PEOPLES_CODESPACES=open), at 390 and 1440, light and dark, on made-up people and repositories: an
// organization's owner chooses who may use them on its private repositories; a person finds New codespace
// in a repository's Code menu, sees what an hour costs before making two, finds them on their page, opens
// one's settings, and deletes one after reading what goes with it; somebody chosen makes one on the
// organization's private repository, and its owner sees it there and can stop it. Whether a machine comes
// up behind a codespace is the engine's: this walk is about the pages, and says what state each reached.
//
//   node tests/ui/codespaces-walk.ts [<folder for the pictures>]
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { chrome } from "./chrome.ts";
import { frame } from "./frame.ts";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const OUT = process.argv[2] ?? "";
if (OUT !== "") mkdirSync(OUT, { recursive: true });
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, ["mara", "ole"]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ACCEPTANCE_TOKEN: "t" + code,
    ADMIN_CLAIM: code,
    PEOPLES_CODESPACES: "open",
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
const check = (what: string, ok: boolean, saw?: unknown): void => {
  if (!ok) bad++;
  console.log(
    `${ok ? "ok   " : "FAIL "}${what}${saw === undefined ? "" : `  ${JSON.stringify(saw)}`}`,
  );
};
const note = (what: string): void => console.log(`     ${what}`);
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
      ...(token === "" ? {} : { authorization: `Bearer ${token}` }),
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
  await api("POST", "/api/v3/admin/users", mara.token, { login: "ole" });
  const link = await api<{ url: string }>(
    "POST",
    "/api/admin/signin/links",
    mara.session,
    { login: "ole" },
  );
  const ole = await signInByLink(BASE, link.url, "ole", "ole");
  const readme = async (repo: string, text: string): Promise<void> => {
    await api("PUT", `/api/v3/repos/${repo}/contents/README.md`, mara.token, {
      message: "Start",
      content: Buffer.from(text).toString("base64"),
    });
  };
  await api("POST", "/api/v3/user/repos", mara.token, {
    name: "harbor",
    description: "Berths, cranes and tugs: booking for one small harbor",
  });
  await readme("mara/harbor", "# harbor\n\nBooking for one small harbor.\n");
  await api("POST", "/api/v3/admin/organizations", mara.token, {
    login: "tidewater",
  });
  await api("POST", "/api/v3/orgs/tidewater/repos", mara.token, {
    name: "berths",
    description: "Which ship ties up where, and when",
    private: true,
  });
  await readme("tidewater/berths", "# berths\n\nWhich ship ties up where.\n");
  await api("PUT", "/api/v3/orgs/tidewater/memberships/ole", mara.token, {
    role: "member",
  });
  await api("PATCH", "/api/v3/user/memberships/orgs/tidewater", ole.token, {
    state: "active",
  });

  const people = { mara: mara.session, ole: ole.session };
  browser = await chrome();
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
    } = {},
  ): Promise<void> => {
    for (const w of [390, 1440])
      for (const scheme of ["light", "dark"] as const)
        await step(`${name} ${String(w)} ${scheme}`, async () => {
          const c = await context(opts.who ?? "mara", w, scheme);
          try {
            const page = await open(c, path);
            await opts.act?.(page, w);
            await page.waitForTimeout(300);
            const sw = await page.evaluate(
              () => document.documentElement.scrollWidth,
            );
            check(
              `${name} ${String(w)} ${scheme}: no sideways scroll`,
              sw <= w,
              sw,
            );
            const png = await frame(page, w);
            if (OUT !== "")
              writeFileSync(
                join(OUT, `${name}-${String(w)}-${scheme}.png`),
                png,
              );
          } finally {
            await c.close();
          }
        });
  };
  /** Acts once, at 1440 in light: what a press does is the same at every width. */
  const act = async (
    who: keyof typeof people,
    path: string,
    f: (p: Page) => Promise<void>,
  ): Promise<void> => {
    const c = await context(who, 1440, "light");
    try {
      await f(await open(c, path));
    } finally {
      await c.close();
    }
  };
  const submit = async (p: Page, button: string): Promise<void> => {
    await Promise.all([
      p.waitForNavigation({ waitUntil: "load" }),
      p.click(button),
    ]);
  };

  // An organization's owner chooses who may use codespaces on its private repositories: ole, and herself.
  const ORG = "/orgs/tidewater/settings/codespaces";
  await step("the owner chooses who may", async () => {
    await act("mara", ORG, async (p) => {
      await p.check('input[name=who][value="selected_members"]');
      await submit(p, 'button[name=action][value="who"]');
      check(
        "saving says who may now",
        (await p.content()).includes(
          "Only the people chosen may use codespaces on private repositories.",
        ),
      );
      await p.fill("#oc-login", "ole");
      await submit(p, 'button[name=action][value="add"]');
      check(
        "adding ole says so",
        (await p.content()).includes(
          "ole may use codespaces on private repositories.",
        ),
      );
    });
  });
  await look("org-chosen", ORG);

  // The Code menu offers New codespace once its read answers.
  await look("code-menu", "/mara/harbor/tree", {
    act: async (p) => {
      await p.click(".code-menu .menu-btn");
      const section = p.locator(".code-space");
      await section.waitFor({ state: "visible" });
      check(
        "the Code menu offers New codespace",
        (await section.innerText()).includes("New codespace"),
      );
    },
  });

  // What an hour costs, before making two.
  const NEW = "/codespaces/new?repo=mara/harbor";
  await look("new", NEW, {
    act: async (p) => {
      const text = await p.locator("main").innerText();
      check(
        "the new page says what an hour costs",
        /an hour/.test(text),
        text.slice(0, 400),
      );
    },
  });
  const made: string[] = [];
  await step("making two", async () => {
    await act("mara", NEW, async (p) => {
      await p.fill("[name=count]", "2");
      await submit(p, "form[data-cn] button[type=submit]");
      note(`after making two: ${p.url().replace(BASE, "")}`);
      const rows = await p.locator(".cs-row").count();
      check("both are on the list", rows >= 2, rows);
      for (const a of await p
        .locator(".cs-row a[href^='/codespaces/']")
        .all()) {
        const href = (await a.getAttribute("href")) ?? "";
        const name = /^\/codespaces\/([^/?#]+)/.exec(href)?.[1];
        if (name !== undefined && !made.includes(name)) made.push(name);
      }
      note(`made: ${made.join(", ")}`);
      note(
        `their states: ${(await p.locator(".cs-row").allInnerTexts()).map((t) => t.split("\n").slice(0, 2).join(" ")).join(" | ")}`,
      );
    });
  });
  await look("list", "/codespaces");
  const first = made[0];
  if (first !== undefined) {
    await look("settings", `/codespaces/${first}/settings`);
    await look("delete", `/codespaces?ask=delete&name=${first}`, {
      act: async (p) => {
        const said = await p.locator("main").innerText();
        // None ran here (no containers), so the question says nothing on it is lost, and offers no opening.
        check(
          "deleting one that never ran says nothing is lost",
          said.includes("It never started, so nothing on it is lost."),
          said.slice(0, 500),
        );
        check(
          "and offers no opening first",
          !said.includes("Open it to push first"),
        );
      },
    });
    await step("deleting one", async () => {
      await act("mara", `/codespaces?ask=delete&name=${first}`, async (p) => {
        await submit(
          p,
          "#delete-codespace button[value=delete], dialog button[value=delete]",
        );
        const left = await p.locator(".cs-row").count();
        check("one is gone from the list", left === made.length - 1, left);
      });
    });
  } else check("a codespace was made to look at", false);

  // Somebody chosen makes one on the organization's private repository; its owner sees it, and can stop it.
  await step("ole makes one on tidewater/berths", async () => {
    await act("ole", "/codespaces/new?repo=tidewater/berths", async (p) => {
      await submit(p, "form[data-cn] button[type=submit]");
      note(`after making one: ${p.url().replace(BASE, "")}`);
      // One made goes to its own page (workspace's); the list is where this walk reads it.
      await p.goto(BASE + "/codespaces", { waitUntil: "load" });
      const rows = await p.locator(".cs-row").count();
      check("ole's is on ole's list", rows === 1, {
        rows,
        at: p.url().replace(BASE, ""),
        said: (await p.locator("main").innerText()).slice(0, 500),
      });
    });
  });
  await look("org-list", ORG, {
    act: async (p) => {
      const text = await p.locator("main").innerText();
      check(
        "the owner sees ole's codespace",
        text.includes("ole"),
        text.slice(-600),
      );
    },
  });
  await step("the owner's Stop", async () => {
    await act("mara", ORG, async (p) => {
      const stop = p.locator("a", { hasText: "Stop…" }).first();
      if ((await stop.count()) === 0) {
        note("ole's codespace isn't up, so there's no Stop to press");
        return;
      }
      await Promise.all([p.waitForNavigation(), stop.click()]);
      note(`asks at ${p.url().replace(BASE, "")}`);
    });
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
console.log(bad === 0 ? "walk passed" : `walk: ${String(bad)} failed`);
process.exitCode = bad > 0 ? 1 : 0;
setTimeout(() => process.exit(), 8000).unref();
