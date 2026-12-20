// A repository with no README, and one with nothing pushed, signed in at 390 and 1440, light and dark, on made-up content.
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

// ---- yard (public), forked by the reader, then moved on; vault (private), forked by the reader, who's then removed.
const git = (dir: string, ...a: string[]): string =>
  execFileSync("git", a, {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
function commit(
  dir: string,
  message: string,
  files: Record<string, string>,
): void {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
}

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
  const clone = (who: "mara" | "reader", repo: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "fork-"));
    const token = who === "mara" ? mara.token : reader.token;
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.name", who);
    git(dir, "config", "user.email", `${who}@claim.test`);
    git(
      dir,
      "remote",
      "add",
      "origin",
      `${BASE.replace("://", `://${who}:${token}@`)}/${repo}.git`,
    );
    return dir;
  };
  const make = (name: string, description: string) =>
    api<{ node_id: string }>("POST", "/api/v3/user/repos", mara.token, {
      name,
      private: false,
      description,
    });
  const harbor = await make(
    "harbor",
    "Berths, cranes and tugs: booking for one small harbor",
  );
  await make("notes", "Field notes from the tide survey");
  // Nothing pushed, and no description: what each is offered shows.
  await api("POST", "/api/v3/user/repos", mara.token, {
    name: "bare",
    private: false,
  });
  const h = clone("mara", "mara/harbor");
  commit(h, "Start the harbor", {
    "README.md":
      "# Harbor\n\nBooking for berths, cranes and tugs, for a harbor small enough that everyone knows the crane driver.\n\n## Run it\n\n```sh\npnpm install\npnpm dev\n```\n\n## What it does\n\n- Finds a berth by length and draft, at the hour the tide allows.\n- Holds a crane for the boats that need one.\n- Tells the tugs an hour ahead.\n",
    "STATUS.md": "# Status\n\nThe tide tables are in, and cranes are next.\n",
    "PLAN.md": "# Plan\n\nBerths first, then cranes, then tugs.\n",
    "projects/maps/STATUS.md": "# Maps\n\nBuoys are drawn; depths are next.\n",
    "projects/maps/PLAN.md": "# Maps: plan\n\nBuoys, depths, then lights.\n",
    "src/berths.ts": "export const berths = 12;\n",
  });
  commit(h, "Say how many cranes are free", {
    "src/cranes.ts": "export const cranes = 4;\n",
  });
  git(h, "push", "-q", "origin", "main");
  git(h, "checkout", "-q", "-b", "tugs-an-hour-ahead");
  commit(h, "Tell the tugs an hour ahead", {
    "src/tugs.ts": "export const notice = 60;\n",
  });
  git(h, "push", "-q", "origin", "tugs-an-hour-ahead");
  await api("POST", "/api/v3/repos/mara/harbor/pulls", mara.token, {
    title: "Tell the tugs an hour ahead",
    head: "tugs-an-hour-ahead",
    base: "main",
    body: "So they're alongside when the boat is.",
  });
  const n = clone("mara", "mara/notes");
  commit(n, "Start the notes", {
    "STATUS.md": "# Status\n\nThree of nine beaches walked.\n",
    "PLAN.md": "# Plan\n\nNorth to south, at low water.\n",
  });
  git(n, "push", "-q", "origin", "main");
  const gql = async <T>(query: string): Promise<T> => {
    const r = await api<{ data: T | null; errors?: { message: string }[] }>(
      "POST",
      "/api/graphql",
      mara.token,
      { query },
    );
    if (r.data === null || r.errors !== undefined)
      throw new Error(`graphql: ${JSON.stringify(r.errors)}`);
    return r.data;
  };
  const q = JSON.stringify;
  const ids = await gql<{ viewer: { id: string }; repository: { id: string } }>(
    'query{viewer{id} repository(owner:"mara",name:"harbor"){id}}',
  );
  const made = await gql<{
    createProjectV2: { projectV2: { id: string; number: number } };
  }>(
    `mutation{createProjectV2(input:{ownerId:${q(ids.viewer.id)},title:"Opening week"}){projectV2{id number}}}`,
  );
  const project = made.createProjectV2.projectV2;
  await gql(
    `mutation{linkProjectV2ToRepository(input:{projectId:${q(project.id)},repositoryId:${q(ids.repository.id)}}){repository{id}}}`,
  );
  void harbor;
  const people = { mara: mara.session, reader: reader.session };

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

  const main = async (p: Page): Promise<string> =>
    await p.locator("main").innerText();
  await look("empty", "/mara/bare", {
    act: async (p) => {
      const said = await main(p);
      check(
        "an empty repository offers a README before a token",
        said.includes("Add a README") &&
          said.includes("Add a description") &&
          said.indexOf("Add a README") < said.indexOf("Make a token"),
      );
    },
  });
  await look("empty-reader", "/mara/bare", {
    who: "reader",
    act: async (p) => {
      check(
        "a reader is offered no README and no description",
        !/Add a (README|description)/.test(await main(p)),
      );
    },
  });
  await step("add a description", async () => {
    const c = await context("mara", 390, "light");
    const p = await open(c, "/mara/bare");
    await Promise.all([
      p.waitForNavigation(),
      p.getByRole("link", { name: "Add a description" }).click(),
    ]);
    await p.waitForTimeout(500);
    const field = p.locator("#about-description");
    const box = await field.boundingBox();
    check(
      "the link lands on the description field",
      box !== null && box.y >= 0 && box.y + box.height <= 900,
      { at: p.url().replace(BASE, ""), y: box?.y },
    );
    pictures.push([
      "describe-390-light",
      await p.screenshot({ type: "jpeg", quality: 60 }),
    ]);
    await c.close();
  });
  await look("first-editor", "/mara/bare/edit?ref=&new=1&filename=README.md");
  // Pressed, as a person would: the offer, the text, the commit, and the page it leads to.
  await step("write the first README", async () => {
    const c = await context("mara", 390, "dark");
    const p = await open(c, "/mara/bare");
    await Promise.all([
      p.waitForNavigation(),
      p.getByRole("link", { name: "Add a README" }).click(),
    ]);
    await p
      .locator("#fe-content")
      .fill("# Bare\n\nNothing to set up, and already a commit.\n");
    pictures.push([
      "first-written-390-dark",
      await p.screenshot({ type: "jpeg", quality: 60, fullPage: true }),
    ]);
    await Promise.all([
      p.waitForNavigation(),
      p.locator("[data-commit-go]").click(),
    ]);
    const said = await main(p);
    check("it says what was committed", said.includes("Committed"), p.url());
    pictures.push([
      "first-committed-390-dark",
      await p.screenshot({ type: "jpeg", quality: 60, fullPage: true }),
    ]);
    await c.close();
  });
  await look("after-first", "/mara/bare", {
    act: async (p) => {
      check(
        "the README leads the page",
        (await main(p)).includes("already a commit"),
      );
    },
  });
  // Settings › Watching, with a repository and a folder on it.
  await step("watch", async () => {
    await api("PUT", "/api/v3/repos/mara/harbor/subscription", reader.token, {
      subscribed: true,
    });
    const c = await context("reader", 1440, "light");
    const p = await open(c, "/mara/harbor/tree?ref=main&path=src");
    await Promise.all([p.waitForNavigation(), p.locator(".watch-btn").click()]);
    for (let i = 0; i < 40; i++) {
      await p.goto(`${BASE}/settings/watching`);
      const t = await main(p);
      if (t.includes("Repositories") && t.includes("src/")) break;
      await p.waitForTimeout(250);
    }
    await c.close();
  });
  await look("settings", "/settings/watching", { who: "reader" });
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
