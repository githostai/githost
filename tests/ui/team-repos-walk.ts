// A team's repositories, from its page, signed in as an organization's owner at 390 and 1440, light
// and dark, on made-up content: each has Remove…, a Confirm says what goes, and the team loses it.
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
  // An organization whose team is given two of its repositories; mara owns it.
  await api("POST", "/api/v3/admin/organizations", mara.token, {
    login: "tidewater",
  });
  for (const [name, description] of [
    ["berths", "Which ship ties up where, and when"],
    ["cranes", "Crane bookings by the hour"],
  ] as const)
    await api("POST", "/api/v3/orgs/tidewater/repos", mara.token, {
      name,
      description,
      private: true,
    });
  await api("POST", "/api/v3/orgs/tidewater/teams", mara.token, {
    name: "Crew",
  });
  const grant = (repo: string, permission: string) =>
    api(
      "PUT",
      `/api/v3/orgs/tidewater/teams/crew/repos/tidewater/${repo}`,
      mara.token,
      { permission },
    );
  await grant("berths", "push");
  await grant("cranes", "pull");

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

  const T = "/orgs/tidewater/teams/crew";
  await look("team-repos", `${T}#team-repos-h`, {
    act: async (p) => {
      check(
        "an owner sees Remove… beside each of the team's repositories",
        (await p
          .getByRole("link", { name: /^Remove (berths|cranes) from Crew$/ })
          .count()) === 2,
      );
    },
  });
  await look(
    "team-repo-confirm",
    `${T}?confirm=remove-team-repo&repo=berths#remove-team-repo`,
    {
      act: async (p) => {
        const t = (await p.locator("#remove-team-repo").innerText()).replace(
          /\s+/g,
          " ",
        );
        check(
          "the Confirm names the repository, the team and the role it loses",
          t.includes("Remove tidewater/berths from Crew?") &&
            t.includes("Write role"),
          t,
        );
      },
    },
  );
  await step("mara removes berths from Crew", async () => {
    const c = await context("mara", 1440, "light");
    const p = await open(
      c,
      `${T}?confirm=remove-team-repo&repo=berths#remove-team-repo`,
    );
    await Promise.all([
      p.waitForEvent("framenavigated"),
      p.getByRole("button", { name: "Remove berths" }).click(),
    ]);
    await p.waitForLoadState("load");
    const said = (await p.locator("main").innerText()).replace(/\s+/g, " ");
    check(
      "the page says Crew no longer has it",
      said.includes("Crew no longer has tidewater/berths"),
      said.slice(0, 400),
    );
    pictures.push([
      "team-repo-removed-1440-light",
      await p.screenshot({ type: "jpeg", quality: 60 }),
    ]);
    await c.close();
  });
  const left = await fetch(
    `${BASE}/api/v3/orgs/tidewater/teams/crew/repos/tidewater/berths`,
    { headers: { authorization: `Bearer ${mara.token}` } },
  );
  check(
    "over REST, the team no longer has berths",
    left.status === 404,
    left.status,
  );
  await look("team-repos-after", `${T}#team-repos-h`, {
    act: async (p) => {
      const t = await p.locator("main").innerText();
      check(
        "the team's list keeps cranes and not berths",
        t.includes("tidewater/cranes") && !t.includes("tidewater/berths"),
        t.slice(0, 400),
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
