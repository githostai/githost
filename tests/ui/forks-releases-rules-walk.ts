// Forks, drafting releases and the rules pages, from the parity inventory's repository rows, used
// signed in at 390 and 1440, light and dark, on made-up content: ole forks mara's repository and syncs
// it, mara drafts and publishes releases from the page, and a ruleset's html link opens its page.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type Browser, type BrowserContext, type Page } from "playwright-core";
import { chrome } from "./chrome.ts";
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
  // Ole has no part in mara's repositories: he forks hers, as anyone who reads it may.
  await api("POST", "/api/v3/admin/users", mara.token, { login: "ole" });
  const link = await api<{ url: string }>(
    "POST",
    "/api/admin/signin/links",
    // Made in a session she signed in to, never on a token.
    mara.session,
    { login: "ole" },
  );
  const ole = await signInByLink(BASE, link.url, "ole", "ole");
  await api("POST", "/api/v3/user/repos", mara.token, {
    name: "harbor",
    description: "Berths, cranes and tugs: booking for one small harbor",
    private: false,
  });
  const put = (path: string, message: string, text: string) =>
    api("PUT", `/api/v3/repos/mara/harbor/contents/${path}`, mara.token, {
      message,
      content: Buffer.from(text).toString("base64"),
    });
  await put(
    "README.md",
    "Start the harbor",
    "# Harbor\n\nBooking for berths, cranes and tugs.\n",
  );
  await put("berths.csv", "List the berths", "berth,length_m\nA1,120\nA2,90\n");
  const rule = await api<{ id: number }>(
    "POST",
    "/api/v3/repos/mara/harbor/rulesets",
    mara.token,
    {
      name: "Releases",
      target: "branch",
      enforcement: "active",
      conditions: {
        ref_name: { include: ["refs/heads/release/*"], exclude: [] },
      },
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
        { type: "creation" },
      ],
    },
  );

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

  /** One page at 1440 light that does `act`, for a change made once. */
  const once = async (
    what: string,
    who: keyof typeof people,
    path: string,
    act: (p: Page) => Promise<void>,
  ): Promise<void> =>
    step(what, async () => {
      const c = await context(who, 1440, "light");
      const page = await open(c, path);
      await act(page);
      await c.close();
    });
  const submit = async (p: Page, button: ReturnType<Page["locator"]>) => {
    await Promise.all([p.waitForEvent("framenavigated"), button.click()]);
    await p.waitForLoadState("load");
  };

  // Forks. The Fork button is on every repository's header for someone signed in.
  await look("fork-button", "/mara/harbor", {
    who: "ole",
    full: false,
    act: async (p) => {
      check(
        "ole sees a Fork button on mara/harbor",
        (await p.getByRole("link", { name: "Fork", exact: true }).count()) > 0,
      );
    },
  });
  await look("fork-form", "/mara/harbor/fork", { who: "ole" });
  await once(
    "ole forks mara/harbor from its page",
    "ole",
    "/mara/harbor/fork",
    async (p) => {
      await submit(p, p.getByRole("button", { name: "Create fork" }));
      check(
        "the fork opens at ole/harbor",
        new URL(p.url()).pathname.startsWith("/ole/harbor"),
        p.url(),
      );
    },
  );
  for (let i = 0; i < 40; i++) {
    const r = await fetch(`${BASE}/api/v3/repos/ole/harbor`, {
      headers: { authorization: `Bearer ${ole.token}` },
    });
    if (r.ok) break;
    await new Promise((d) => setTimeout(d, 500));
  }
  // mara goes on: ole's fork is one commit behind, and its page says so.
  await put("cranes.csv", "List the cranes", "crane,tonnes\nC1,40\n");
  await look("fork-behind", "/ole/harbor", {
    who: "ole",
    act: async (p) => {
      const head = await p
        .locator(".repo-forked")
        .innerText()
        .catch(() => "");
      check(
        "the fork's header says forked from mara/harbor",
        head.includes("forked from mara/harbor"),
        head,
      );
      const recent = await p
        .locator("#activity-h")
        .locator("xpath=../..")
        .innerText()
        .then((x) => x.replace(/\s+/g, " "))
        .catch(() => "");
      check(
        "the fork's Recent activity says what ole did as You, and how",
        recent.includes("You created main") &&
          recent.includes("when forked from mara/harbor") &&
          !recent.includes("by fork"),
        recent,
      );
      check(
        "the fork offers Sync fork",
        (await p.getByRole("button", { name: "Sync fork" }).count()) > 0,
      );
    },
  });
  await once("ole syncs his fork", "ole", "/ole/harbor", async (p) => {
    await submit(p, p.getByRole("button", { name: "Sync fork" }));
    const r = await fetch(
      `${BASE}/api/v3/repos/ole/harbor/contents/cranes.csv`,
      { headers: { authorization: `Bearer ${ole.token}` } },
    );
    check("after Sync fork, cranes.csv is in ole/harbor", r.ok, r.status);
  });
  await look("fork-synced", "/ole/harbor", {
    who: "ole",
    full: false,
    act: async (p) => {
      check(
        "a synced fork offers no Sync fork",
        (await p.getByRole("button", { name: "Sync fork" }).count()) === 0,
      );
    },
  });
  await look("fork-list", "/mara/harbor/forks", {
    act: async (p) => {
      const t = await p.locator("main").innerText();
      check(
        "mara/harbor's forks list ole/harbor",
        t.includes("ole/harbor"),
        t.slice(0, 300),
      );
    },
  });

  // Releases, drafted and published from the page.
  await look("release-empty", "/mara/harbor/releases", {
    act: async (p) => {
      check(
        "an empty Releases page offers Draft a new release",
        (await p.getByRole("link", { name: "Draft a new release" }).count()) >
          0,
      );
    },
  });
  const draftForm = async (p: Page, tag: string, title: string) => {
    await p.fill("#rel-tag", tag);
    await p.fill("#rel-name", title);
    await p.fill(
      "#rel-body",
      "Berths A1 and A2 can be booked, by the hour or the day.",
    );
  };
  await look("release-new", "/mara/harbor/releases/new", {
    act: (p) => draftForm(p, "v1.0.0", "Harbor 1.0"),
  });
  await once(
    "mara publishes v1.0.0 from the page",
    "mara",
    "/mara/harbor/releases/new",
    async (p) => {
      await draftForm(p, "v1.0.0", "Harbor 1.0");
      await submit(p, p.getByRole("button", { name: "Publish release" }));
      check(
        "publishing opens the release",
        new URL(p.url()).pathname === "/mara/harbor/releases/tag/v1.0.0",
        p.url(),
      );
    },
  );
  await once(
    "mara saves v1.1.0 as a draft",
    "mara",
    "/mara/harbor/releases/new",
    async (p) => {
      await draftForm(p, "v1.1.0", "Harbor 1.1");
      await p.getByRole("button", { name: "Generate release notes" }).click();
      await p.waitForFunction(() =>
        document
          .querySelector<HTMLTextAreaElement>("#rel-body")
          ?.value.includes("Full Changelog"),
      );
      const written = await p.inputValue("#rel-body");
      check(
        "generated notes go under what she typed, and compare with the last release",
        written.startsWith("Berths A1 and A2") &&
          written.includes("/mara/harbor/compare/v1.0.0...v1.1.0"),
        written,
      );
      await p.fill("#rel-tag", "v1.1.1");
      await p.getByRole("button", { name: "Generate release notes" }).click();
      await p.waitForFunction(() =>
        document
          .querySelector<HTMLTextAreaElement>("#rel-body")
          ?.value.includes("v1.1.1"),
      );
      const again = await p.inputValue("#rel-body");
      check(
        "asked again for another tag, the new notes take the old ones' place",
        again.split("Full Changelog").length === 2 &&
          !again.includes("...v1.1.0") &&
          (await p.inputValue("#rel-name")) === "Harbor 1.1",
        again,
      );
      check(
        "it says when nothing merged",
        (await p.locator("[data-rel-wrote]").innerText()).startsWith(
          "No pull requests merged since v1.0.0",
        ),
      );
      await p.fill("#rel-tag", "v1.1.0");
      await submit(p, p.getByRole("button", { name: "Save draft" }));
      check("saving a draft says Done", p.url().includes("done="), p.url());
    },
  );
  const tags = await api<{ name: string }[]>(
    "GET",
    "/api/v3/repos/mara/harbor/tags",
    mara.token,
  );
  check(
    "publishing made the tag v1.0.0, and the draft made none",
    tags.some((t) => t.name === "v1.0.0") &&
      !tags.some((t) => t.name === "v1.1.0"),
    tags.map((t) => t.name),
  );
  // Three changes merged by pull request since v1.0.0: what the notes list, as most releases' do.
  const merged = [
    [
      "tugs",
      "Tugs can be booked by the hour",
      "booking/tugs.csv",
      "tug,power_kw\nMolly,1200\n",
    ],
    [
      "cranes",
      "Cranes show their lifting limit",
      "booking/cranes.csv",
      "crane,limit_t\nC1,40\n",
    ],
    [
      "fees",
      "Berth fees are listed per metre",
      "booking/fees.csv",
      "berth,eur_per_m\nA1,3\nA2,2\n",
    ],
  ] as const;
  for (const [branch, title, path, text] of merged) {
    const head = await api<{ object: { sha: string } }>(
      "GET",
      "/api/v3/repos/mara/harbor/git/ref/heads/main",
      mara.token,
    );
    await api("POST", "/api/v3/repos/mara/harbor/git/refs", mara.token, {
      ref: `refs/heads/${branch}`,
      sha: head.object.sha,
    });
    await api("PUT", `/api/v3/repos/mara/harbor/contents/${path}`, mara.token, {
      message: title,
      content: Buffer.from(text).toString("base64"),
      branch,
    });
    const pull = await api<{ number: number }>(
      "POST",
      "/api/v3/repos/mara/harbor/pulls",
      mara.token,
      { title, head: branch, base: "main" },
    );
    await api(
      "PUT",
      `/api/v3/repos/mara/harbor/pulls/${String(pull.number)}/merge`,
      mara.token,
      {},
    );
  }
  await look("release-notes-written", "/mara/harbor/releases/new", {
    act: async (p) => {
      await p.fill("#rel-tag", "v1.2.0");
      await p.fill("#rel-body", "Harbor 1.2 is the booking season's release.");
      await p.getByRole("button", { name: "Generate release notes" }).click();
      await p.waitForFunction(() =>
        document
          .querySelector<HTMLTextAreaElement>("#rel-body")
          ?.value.includes("Full Changelog"),
      );
      const notes = await p.inputValue("#rel-body");
      check(
        "what she typed stays first, and the notes list each pull request merged since v1.0.0, newest first, by who opened it",
        notes.startsWith("Harbor 1.2 is the booking season's release.\n") &&
          notes.includes("## What's Changed") &&
          notes.indexOf("Berth fees") < notes.indexOf("Tugs can be booked") &&
          merged.every(([, title]) =>
            notes.includes(`* ${title} by @mara in `),
          ),
        notes,
      );
    },
  });
  await look("release-published", "/mara/harbor/releases/tag/v1.0.0");
  await look("release-list", "/mara/harbor/releases", {
    act: async (p) => {
      const t = await p.locator("main").innerText();
      check(
        "mara reads her own releases as You",
        t.replace(/\s+/g, " ").includes("You drafted") &&
          t.replace(/\s+/g, " ").includes("You released"),
        t.slice(0, 600),
      );
      check(
        "the list has the release and the draft, marked Draft",
        t.includes("Harbor 1.0") &&
          t.includes("Harbor 1.1") &&
          t.includes("Draft"),
        t.slice(0, 400),
      );
    },
  });
  await look("release-list-reader", "/mara/harbor/releases", {
    who: "ole",
    act: async (p) => {
      const t = await p.locator("main").innerText();
      check(
        "a reader sees the release and not the draft",
        t.includes("Harbor 1.0") && !t.includes("Harbor 1.1"),
        t.slice(0, 400),
      );
    },
  });

  // Rules: the page REST's html link names, to anyone who reads the repository.
  const set = await api<{ _links?: { html?: { href?: string } } }>(
    "GET",
    `/api/v3/repos/mara/harbor/rulesets/${String(rule.id)}`,
    mara.token,
  );
  const html = set._links?.html?.href ?? "";
  const rulePage = URL.canParse(html) ? new URL(html).pathname : "";
  check(
    "a ruleset's html link is its page here",
    rulePage === `/mara/harbor/rules/${String(rule.id)}`,
    html,
  );
  await look("rules-one", rulePage, {
    act: async (p) => {
      const t = await p.locator("main").innerText();
      check(
        "the rule's page names its branches",
        t.includes("release/*"),
        t.slice(0, 300),
      );
      check(
        "the rule's page is headed with what it covers",
        (await p.locator("h1").innerText()).trim() === "release/*",
      );
      check(
        "the rule's page marks Code › Branches",
        (await p.locator('[aria-current="page"]').allInnerTexts()).some((x) =>
          x.includes("Branches"),
        ),
      );
    },
  });
  await look("rules-reader", "/mara/harbor/rules", {
    who: "ole",
    act: async (p) => {
      check(
        "a reader sees the rules with no Edit",
        (await p.getByRole("link", { name: /Edit the rule/ }).count()) === 0,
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
