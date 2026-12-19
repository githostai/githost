// Walk: the agent page's Start form, as its person uses it in a browser, for each state of the Claude credential:
// none kept (set it in the tab the form opens, come back, start), kept (just start), and kept but not for this agent
// (choose it in the tab the form opens, come back, start). What was typed has to be there on coming back, with no reload.
// Every value is made up, and no container runs: a start is the session auth answers, not a Claude that replies.
//
//   PORT=8799 node start-form.ts <githost clone> <output folder>
//
// It starts a githost from the clone, signs in through the mock provider, and drives Chrome (or $PROGRAM_BROWSER).
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import type { Page } from "playwright-core";

interface Claim {
  claimIdp(base: string, logins: readonly string[]): Promise<{ env: Record<string, string>; close: () => Promise<unknown> }>;
  claimFirstAdminSession(base: string, code: string, login: string): Promise<{ token: string; session: string }>;
}

const clone = resolve(process.argv[2] ?? ".");
const out = resolve(process.argv[3] ?? "walk-out");
const port = Number(process.env["PORT"] ?? 8799);
const base = `http://127.0.0.1:${String(port)}`;
const code = randomBytes(16).toString("hex");
const KEY = `sk-ant-stand-in-${randomBytes(8).toString("hex")}`;
const TYPED = { message: "Tidy the changelog, newest first", goal: "Keep the changelog readable", amount: "7.50" };
const state = join(out, "state");
rmSync(state, { recursive: true, force: true });
mkdirSync(state, { recursive: true });

const { claimIdp, claimFirstAdminSession } = (await import(pathToFileURL(join(clone, "tests/signin/claim.ts")).href)) as Claim;
const { chromium } = createRequire(join(clone, "package.json"))("playwright-core") as typeof import("playwright-core");

let failed = 0;
function check(what: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail === "" ? "" : `: ${detail.replaceAll(/\s+/g, " ").slice(0, 300)}`}`);
}

const idp = await claimIdp(base, ["ines"]);
let serve: ChildProcess | undefined;
const stop = (): void => {
  try {
    if (serve?.pid !== undefined) process.kill(-serve.pid, "SIGTERM");
  } catch {
    // Gone already.
  }
};
process.on("exit", stop);
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, () => process.exit(1));

try {
  const child = spawn("pnpm", ["-s", "serve:system"], {
    cwd: clone,
    env: { ...process.env, PORT: String(port), ADMIN_CLAIM: code, GITHOST_STATE_DIR: state, ...idp.env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  serve = child;
  const log = createWriteStream(join(out, "serve.log"), { flags: "a" });
  child.stderr.pipe(log);
  await new Promise<void>((ready, gone) => {
    child.once("exit", (c) => gone(new Error(`githost stopped (${String(c)}) before it was ready`)));
    createInterface({ input: child.stdout }).on("line", (l) => {
      log.write(l + "\n");
      if (l.includes("githost ready on")) ready();
    });
  });
  const { token, session } = await claimFirstAdminSession(base, code, "ines");
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> => {
    const r = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? null : JSON.stringify(body),
    });
    return { status: r.status, text: await r.text() };
  };
  for (const name of ["ines/helper", "ines/other"]) {
    const made = await call("POST", "/api/principals", { name, kind: "agent", owner: "ines" });
    check(`an agent of hers, ${name}`, made.status === 201, String(made.status));
  }

  const endpoint = process.env["PROGRAM_BROWSER"];
  const browser = endpoint === undefined ? await chromium.launch({ channel: "chrome" }) : await chromium.connectOverCDP(endpoint);
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  await context.addCookies([{ name: "githost_session", value: session, url: base, httpOnly: true }]);
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  let shot = 0;
  const look = async (p: Page, what: string): Promise<void> => {
    shot++;
    await p.screenshot({ path: join(out, `${String(shot).padStart(2, "0")}-${what}.png`), fullPage: true });
  };
  const FORM = `${base}/agents/ines/helper?tab=sessions&start`;
  const said = async (p: Page): Promise<string> => (await p.locator("form[data-start-form]").innerText()).replaceAll(/\s+/g, " ");
  const type = async (): Promise<void> => {
    await page.fill("#start-message", TYPED.message);
    await page.locator("details.sf-goal").evaluate((d) => d.setAttribute("open", ""));
    await page.fill("#start-goal", TYPED.goal);
    await page.fill("#start-amount", TYPED.amount);
  };
  const typed = async (): Promise<string> =>
    JSON.stringify({ message: await page.inputValue("#start-message"), goal: await page.inputValue("#start-goal"), amount: await page.inputValue("#start-amount") });
  /** The tab a link of the form opens, once it's loaded. */
  const beside = async (link: string): Promise<Page> => {
    const [tab] = await Promise.all([context.waitForEvent("page"), page.locator("form[data-start-form] a", { hasText: link }).click()]);
    await tab.waitForLoadState("networkidle");
    return tab;
  };
  const begin = async (what: string): Promise<void> => {
    await page.locator("[data-sf-go]").click();
    await page.waitForLoadState("networkidle");
    const at = new URL(page.url());
    const refused = await page.locator(".sf-said, .sf-why").allInnerTexts();
    check(what, /\/sessions\/[0-9a-f]{20}$/.test(at.pathname) && (at.searchParams.get("done") ?? "").startsWith("Started."), `${at.pathname} ${refused.join(" ")}`);
    await look(page, "started");
  };
  /** Stopped, and the stop lifted, so it can be started again. */
  const rest = async (): Promise<void> => {
    const a = await call("PUT", "/api/v3/users/ines/helper/suspended", {});
    const b = await call("DELETE", "/api/v3/users/ines/helper/suspended");
    if (a.status !== 202 || b.status !== 204) check("the agent is stopped and may start again", false, `${String(a.status)} ${String(b.status)}`);
  };

  // None kept: the way someone new to it goes.
  await page.goto(FORM);
  await look(page, "none");
  check("none kept: no key is asked for in the form", (await page.locator("#start-key, [name=key]").count()) === 0);
  check("none kept: it says what's needed, and where to set it", (await said(page)).includes("needs your Claude API key"), await said(page));
  await type();
  const set = await beside("Set it");
  await look(set, "new-secret");
  check("the link opens the new secret's form, its name filled in", (await set.inputValue("#secret-name")) === "ANTHROPIC_API_KEY", set.url());
  check("the form there says agents never see it", (await set.locator("form.secret-form").innerText()).includes("they never see it"));
  check("it shows what saving will do: all her agents", await set.getByLabel("All your agents").isChecked());
  const value = set.locator("form.secret-form textarea:visible, form.secret-form input[type=password]:visible, form.secret-form input:not([name]):visible").first();
  await value.fill(KEY);
  await set.getByRole("button", { name: "Add secret" }).click();
  await set.waitForURL(/did=added/);
  await look(set, "secret-added");
  const kept = await call("GET", "/api/v3/user/codespaces/secrets/ANTHROPIC_API_KEY");
  check("it's held back to Anthropic, for all her agents", kept.text.includes("api.anthropic.com") && /"agents":\s*"all"/.test(kept.text), kept.text);
  await page.bringToFront();
  check("back on the first tab, what was typed is there", (await typed()) === JSON.stringify(TYPED), await typed());
  await begin("and it starts, with no reload");
  await rest();

  // Kept.
  await page.goto(FORM);
  await look(page, "kept");
  check("kept: the form asks for nothing more", !/API key|Set it|isn’t for it/.test(await said(page)), await said(page));
  await type();
  await begin("kept: it starts");
  await rest();

  // The same link once it's set, from a form left open since before.
  await page.goto(`${base}/settings/codespaces/secrets/new?name=ANTHROPIC_API_KEY&held=1&hosts=api.anthropic.com`);
  check("the link for a key that's set opens that secret instead", new URL(page.url()).pathname === "/settings/codespaces/secrets/ANTHROPIC_API_KEY/edit", page.url());
  await look(page, "link-when-set");

  // Kept, for another agent only.
  const others = await call("GET", "/api/v3/users/ines/other");
  const otherId = (JSON.parse(others.text) as { id: number }).id;
  const chosen = await call("PUT", "/api/v3/user/codespaces/secrets/ANTHROPIC_API_KEY/agents", { agents: "selected", selected_agent_ids: [otherId] });
  console.log(`note: for the other agent only: ${String(chosen.status)} ${chosen.text.slice(0, 160)}`);
  await page.goto(FORM);
  await look(page, "not-for-it");
  check("not for it: the form says so, naming the secret", (await said(page)).includes("ANTHROPIC_API_KEY isn’t for it"), await said(page));
  await type();
  await page.locator("[data-sf-go]").click();
  await page.waitForLoadState("networkidle");
  await look(page, "not-for-it-refused");
  check("started anyway, it's refused in words, and what was typed is kept", (await said(page)).includes("ANTHROPIC_API_KEY isn't for this agent") && (await typed()) === JSON.stringify(TYPED), `${await said(page)} ${await typed()}`);
  const edit = await beside("Which of your agents");
  await look(edit, "secret-edit");
  check("the link opens that secret", edit.url().endsWith("/settings/codespaces/secrets/ANTHROPIC_API_KEY/edit"), edit.url());
  await edit.getByLabel("ines/helper").check();
  await edit.getByRole("button", { name: "Update secret" }).click();
  await edit.waitForURL(/did=updated/);
  const after = await call("GET", "/api/v3/user/codespaces/secrets/ANTHROPIC_API_KEY");
  check("choosing it leaves the key held back", after.text.includes("api.anthropic.com"), after.text);
  await page.bringToFront();
  check("back on the first tab, what was typed is there", (await typed()) === JSON.stringify(TYPED), await typed());
  await begin("chosen for it: it starts, with no reload");

  // An organization's agent, with none kept, as an owner starts it.
  const org = await call("POST", "/api/orgs", { login: "lumen", fullName: "Lumen" });
  const theirs = await call("POST", "/api/principals", { name: "lumen/keeper", kind: "agent", owner: "lumen" });
  check("an organization of hers, and its agent", org.status < 300 && theirs.status === 201, `${String(org.status)} ${org.text} ${String(theirs.status)} ${theirs.text}`);
  await page.goto(`${base}/agents/lumen/keeper?tab=sessions&start`);
  await look(page, "org-none");
  check("an organization's: it says whose key it needs", (await said(page)).includes("needs lumen’s Claude API key"), await said(page));
  await type();
  const orgSet = await beside("Set it");
  await look(orgSet, "org-new-secret");
  check("the link opens the organization's new secret", new URL(orgSet.url()).pathname === "/orgs/lumen/settings/secrets/codespaces/new" && (await orgSet.inputValue("#secret-name")) === "ANTHROPIC_API_KEY", orgSet.url());
  const words = await orgSet.locator("form.secret-form").innerText();
  check("its form doesn't say agents can read the key", !/can’t be held back|so they can read it/.test(words), words);
  await orgSet.locator("form.secret-form textarea:visible").first().fill(KEY);
  await orgSet.getByRole("button", { name: "Add secret" }).click();
  await orgSet.waitForURL(/did=added/);
  const orgKept = await call("GET", "/api/v3/orgs/lumen/codespaces/secrets/ANTHROPIC_API_KEY");
  check("the organization's key is held back to Anthropic", /"held_back":\s*\{[^}]*api\.anthropic\.com/.test(orgKept.text), orgKept.text);
  await page.bringToFront();
  check("back on the first tab, what was typed is there", (await typed()) === JSON.stringify(TYPED), await typed());
  await begin("the organization's agent starts, with no reload");

  // On a phone's width, with none kept.
  await rest();
  await call("DELETE", "/api/v3/user/codespaces/secrets/ANTHROPIC_API_KEY");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(FORM);
  await look(page, "none-narrow");
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check("on a phone, nothing runs off the side", over <= 0, String(over));
  await browser.close();
} catch (error) {
  check("the walk ran to its end", false, error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  stop();
  await idp.close();
}
console.log(failed === 0 ? "walk: all ok" : `walk: ${String(failed)} failed`);
process.exit(failed === 0 ? 0 : 1);
