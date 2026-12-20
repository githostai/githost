// A repository's topics (githost/githost#347), used signed in at 390 and 1440, light and dark, on
// made-up content: set beside About in Settings and over REST, shown under the description, in the
// repository's answer, and found with `topic:`, every public repository with it and the reader's own.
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
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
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
  // Ole has no part in mara's repositories: what search shows him is what it shows anyone.
  await api("POST", "/api/v3/admin/users", mara.token, { login: "ole" });
  const link = await api<{ url: string }>(
    "POST",
    "/api/admin/signin/links",
    // Made in a session she signed in to, never on a token.
    mara.session,
    { login: "ole" },
  );
  const ole = await signInByLink(BASE, link.url, "ole", "ole");
  const make = async (name: string, description: string, priv: boolean) => {
    await api("POST", "/api/v3/user/repos", mara.token, {
      name,
      description,
      private: priv,
    });
    await api(
      "PUT",
      `/api/v3/repos/mara/${name}/contents/README.md`,
      mara.token,
      {
        message: "Start",
        content: Buffer.from(`# ${name}\n\n${description}\n`).toString(
          "base64",
        ),
      },
    );
  };
  await make(
    "harbor",
    "Berths, cranes and tugs: booking for one small harbor",
    false,
  );
  await make("tide-tables", "High and low water for the next year", false);
  await make("ledger", "What the harbor charges, and who has paid", true);

  // Over REST: the whole list each time, lowercased, each once; one GitHub wouldn't take is a 422.
  interface Topics {
    names: string[];
  }
  const put = await api<Topics>(
    "PUT",
    "/api/v3/repos/mara/tide-tables/topics",
    mara.token,
    { names: ["Harbor", "tides", "harbor"] },
  );
  check(
    "PUT topics answers the list, lowercased, each once",
    JSON.stringify(put.names) === '["harbor","tides"]',
    put,
  );
  const got = await api<Topics>(
    "GET",
    "/api/v3/repos/mara/tide-tables/topics",
    "",
  );
  check(
    "GET topics answers it, signed out",
    JSON.stringify(got.names) === '["harbor","tides"]',
    got,
  );
  const shaped = await api<{ topics: string[] }>(
    "GET",
    "/api/v3/repos/mara/tide-tables",
    "",
  );
  check(
    "the repository's answer has its topics",
    JSON.stringify(shaped.topics) === '["harbor","tides"]',
    shaped.topics,
  );
  const refused = await fetch(BASE + "/api/v3/repos/mara/tide-tables/topics", {
    method: "PUT",
    headers: {
      authorization: `Bearer ${mara.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ names: ["-tides"] }),
  });
  check(
    "a topic GitHub wouldn't take is a 422",
    refused.status === 422,
    refused.status,
  );
  await api("PUT", "/api/v3/repos/mara/ledger/topics", mara.token, {
    names: ["harbor"],
  });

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
  /** Types `typed` into Topics beside About and saves it. */
  const save = async (p: Page, typed: string): Promise<void> => {
    await p.fill("#about-topics", typed);
    await Promise.all([
      p.waitForEvent("framenavigated"),
      p.locator('button[name="action"][value="about"]').click(),
    ]);
    await p.waitForLoadState("load");
  };
  // Beside About in Settings: typed in any case, separated by spaces or commas.
  await look("topics-set", `${S}#about-h`, {
    full: false,
    act: async (p) => {
      await save(p, "Harbor, booking  tides harbor");
      const value = await p.inputValue("#about-topics");
      check(
        "Settings keeps them, lowercased, each once",
        value === "harbor booking tides",
        value,
      );
      await p.locator("#about-topics").scrollIntoViewIfNeeded();
    },
  });
  // A topic it can't take is refused, saying why, and nothing changes.
  await look("topics-refused", `${S}#about-h`, {
    full: false,
    act: async (p) => {
      await save(p, "harbor -tides");
      const said = await p
        .locator(".flash")
        .first()
        .innerText()
        .catch(() => "");
      check(
        "a topic it can't take is refused, saying why",
        /-tides.{1,3}can.t be a topic/.test(said),
        said,
      );
    },
  });
  const after = await api<Topics>(
    "GET",
    "/api/v3/repos/mara/harbor/topics",
    "",
  );
  check(
    "the refused save changed nothing",
    JSON.stringify(after.names) === '["harbor","booking","tides"]',
    after,
  );

  // Under the description on its page, each a link to the search for it.
  await look("topics-about", "/mara/harbor", {
    act: async (p) => {
      const shown = await p.locator("#about-h ~ .topics a").allInnerTexts();
      check(
        "About shows them",
        JSON.stringify(shown) === '["harbor","booking","tides"]',
        shown,
      );
      const href = await p
        .locator("#about-h ~ .topics a")
        .first()
        .getAttribute("href");
      check(
        "each links to topic: in search",
        href === "/search?q=topic%3Aharbor&type=repositories",
        href,
      );
    },
  });

  // topic: finds every public repository with it (the fact stores, written a moment after the
  // edit) and the reader's own, private ones included.
  interface Found {
    total_count: number;
    items: { full_name: string; topics: string[] }[];
  }
  let anyone: Found | undefined;
  for (let i = 0; i < 60; i++) {
    anyone = await api<Found>(
      "GET",
      "/api/v3/search/repositories?q=topic:harbor",
      ole.token,
    );
    if (anyone.total_count >= 2) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  const names = (f: Found | undefined) =>
    (f?.items ?? []).map((r) => r.full_name).sort();
  check(
    "to someone else, topic:harbor finds the two public ones",
    JSON.stringify(names(anyone)) === '["mara/harbor","mara/tide-tables"]',
    anyone,
  );
  const mine = await api<Found>(
    "GET",
    "/api/v3/search/repositories?q=topic:harbor",
    mara.token,
  );
  check(
    "signed in, it finds her private one too",
    JSON.stringify(names(mine)) ===
      '["mara/harbor","mara/ledger","mara/tide-tables"]',
    names(mine),
  );
  const narrowed = await api<Found>(
    "GET",
    "/api/v3/search/repositories?q=berths+topic:harbor",
    ole.token,
  );
  check(
    "with words, topic: narrows them",
    JSON.stringify(names(narrowed)) === '["mara/harbor"]',
    names(narrowed),
  );
  check(
    "a result has its topics",
    JSON.stringify(
      anyone?.items.find((r) => r.full_name === "mara/tide-tables")?.topics,
    ) === '["harbor","tides"]',
    anyone?.items,
  );

  await look("topics-search", "/search?q=topic%3Aharbor&type=repositories", {
    act: async (p) => {
      const rows = await p.locator(".sr-hit .sr-title a").allInnerTexts();
      check("the search page lists all three", rows.length === 3, rows);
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
