// Walk the secrets Settings pages (parity row #5) in a real browser on a running githost, as each kind of
// person: ines, at their own level (Codespaces); olga, owner of the org lumen (Codespaces and Actions); remy,
// an admin of ines/orbit who doesn't own it (Actions and Codespaces). Each adds a secret, refuses a bad one
// (the value is asked for again), updates it (new value and a selection), and deletes it. An agent's prefill
// link is followed, and saving from it replies on the issue. Every request the browser sends, and every answer,
// is searched for the made-up values: a value must leave the browser sealed. Screenshots per step,
// at 1440 light, 1440 dark and 390 (narrow) light and dark.
//
//   GITHOST=<githost clone> node walk.ts             (starts githost with serve:system and a mock IdP)
//
// On a GitHub machine: put this file at .walk/walk.ts in a commit on no branch, on top of the one to walk, and
//   node $CARGO_HOME/../away.ts --ref <it> -- 'GITHOST=$PWD SHOTS=$PWD/.web-logs/shots node .walk/walk.ts; echo "walk exit $?"; exit 1'
// It ends in 1 so that suites.yml uploads .web-logs/, which it does for a failure alone: "walk exit" is the result.
//
// On GitHub's machines (away.ts) it starts the Chrome installed there; here, $PROGRAM_BROWSER. Needs playwright-core where Node resolves it (GITHOST's node_modules).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";

const ROOT = process.env.GITHOST!;
const PORT = Number(process.env.PORT ?? 8961);
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.SHOTS ?? join(process.env.TMPDIR!, "secrets-shots");
mkdirSync(SHOTS, { recursive: true });
const CLAIM = randomBytes(24).toString("base64url");
const { claimIdp, claimFirstAdminSession, signInByLink } = (await import(join(ROOT, "tests/signin/claim.ts"))) as typeof import("../../../../githost/tests/signin/claim.ts");
const { chromium } = createRequire(join(ROOT, "apps/web/package.json"))("playwright-core") as typeof import("playwright-core");

console.log("starting the mock IdP");
const idp = await claimIdp(BASE, ["ada", "ines", "olga", "remy", "mia", "wes", "rae"]);
console.log("starting serve:system on", PORT);
const child = spawn("pnpm", ["serve:system"], {
  cwd: ROOT,
  env: { ...process.env, ...idp.env, GITHOST_RUNNER_ALLOW_UNISOLATED: "1", GITHOST_RUNNER_NETWORK: "1", PORT: String(PORT), ADMIN_CLAIM: CLAIM, ACCEPTANCE_TOKEN: "walk" },
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
const stop = () => {
  try {
    process.kill(-child.pid!, "SIGTERM");
  } catch {}
  void idp.close();
};
process.on("exit", stop);
const { createWriteStream } = await import("node:fs");
const serveLog = createWriteStream(join(SHOTS, "serve.log"));
child.stderr!.pipe(serveLog);
await new Promise<void>((ok, no) => {
  const t = setTimeout(() => no(new Error("serve: no ready line")), 7_000_000);
  createInterface({ input: child.stdout! }).on("line", (l) => {
    serveLog.write(l + "\n");
    if (l.includes("ready")) {
      clearTimeout(t);
      ok();
    }
  });
  child.on("exit", (c) => no(new Error(`serve exited ${c}`)));
});
console.log("serve ready at", BASE);

async function api<T>(method: string, path: string, token: string, body?: unknown): Promise<T> {
  const r = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${t}`);
  return (t === "" ? null : JSON.parse(t)) as T;
}

// ---- Seed: ada claims the instance; ines, olga and remy sign in by ada's links.
const ada = await claimFirstAdminSession(BASE, CLAIM, "ada");
async function person(login: string) {
  await api("POST", "/api/v3/admin/users", ada.session, { login });
  const { url } = await api<{ url: string }>("POST", "/api/admin/signin/links", ada.session, { login });
  return signInByLink(BASE, url, login, login);
}
const ines = await person("ines");
const olga = await person("olga");
const remy = await person("remy");
const mia = await person("mia");
const wes = await person("wes");
const rae = await person("rae");
await api("POST", "/api/v3/user/repos", ines.token, { name: "orbit", private: true, auto_init: true });
await api("POST", "/api/v3/user/repos", ines.token, { name: "notes", auto_init: true });
const agent = await api<{ login: string; token: string }>("POST", "/api/v3/user/agents", ines.token, { name: "deployer" });
const issue = await api<{ number: number }>("POST", "/api/v3/repos/ines/orbit/issues", ines.token, { title: "Needs the Cloudflare token to deploy" });
await api("POST", "/api/orgs", olga.session, { login: "lumen", fullName: "Lumen", baseRole: "read", owners: ["olga"] });
await api("POST", "/api/v3/orgs/lumen/repos", olga.token, { name: "site", private: true, auto_init: true });
await api("POST", "/api/v3/orgs/lumen/repos", olga.token, { name: "docs", auto_init: true });
await api("PUT", "/api/v3/repos/ines/orbit/collaborators/remy", ines.token, { permission: "admin" });
for (const [who, permission] of [[wes, "push"], [rae, "pull"]] as const) await api("PUT", `/api/v3/repos/ines/orbit/collaborators/${who === wes ? "wes" : "rae"}`, ines.token, { permission });
for (const who of [remy, wes, rae]) {
  const invites = await api<{ id: number }[]>("GET", "/api/v3/user/repository_invitations", who.token);
  for (const i of invites) await api("PATCH", `/api/v3/user/repository_invitations/${i.id}`, who.token);
}
await api("PUT", "/api/v3/orgs/lumen/memberships/mia", olga.token, { role: "member" });
await api("PATCH", "/api/v3/user/memberships/orgs/lumen", mia.token, { state: "active" });
console.log("seeded: ines (agent", agent.login + "), olga (lumen), remy (admin of ines/orbit), issue #" + issue.number);

// ---- The walk.
const at = process.env.PROGRAM_BROWSER;
const browser = at === undefined ? await chromium.launch({ channel: "chrome" }) : await chromium.connectOverCDP(at);
const report: string[] = [];
let leaks = 0;
let problems = 0;
const note = (s: string) => {
  console.log(s);
  report.push(s);
};
const expect = (ok: boolean, what: string) => {
  if (!ok) problems++;
  note(`${ok ? "ok  " : "FAIL"} ${what}`);
};

async function walk(who: string, session: string, width: number, scheme: "light" | "dark", pages: { path: string; level: "user" | "organization" | "repository" }[]) {
  const tag = `${width}-${scheme}`;
  const ctx = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 }, colorScheme: scheme });
  await ctx.addCookies([{ name: "githost_session", value: session, url: BASE, httpOnly: true }]);
  const p = await ctx.newPage();
  const values: string[] = [];
  const seen: Promise<void>[] = [];
  p.on("request", (r) => {
    const body = r.postData() ?? "";
    for (const v of values) if ((r.url() + body).includes(v)) (leaks++, note(`LEAK in request ${r.method()} ${r.url()}`));
  });
  p.on("response", (r) =>
    seen.push(
      (async () => {
        const body = await r.text().catch(() => "");
        for (const v of values) if (body.includes(v)) (leaks++, note(`LEAK in answer ${r.url()}`));
      })(),
    ),
  );
  p.on("pageerror", (e) => note(`pageerror ${e.message}`));
  const shot = async (name: string) => {
    await p.evaluate(() => document.fonts.ready.then(() => undefined));
    // The whole page in one frame: the window as tall as the page while it's taken.
    const tall = await p.evaluate(() => document.documentElement.scrollHeight);
    await p.setViewportSize({ width, height: Math.max(width < 600 ? 844 : 900, tall) });
    const c = await ctx.newCDPSession(p);
    const got = new Promise<string>((ok) => c.once("Page.screencastFrame", (e) => ok(e.data)));
    await c.send("Page.startScreencast", { format: "png" });
    writeFileSync(join(SHOTS, `${who}-${name}-${tag}.png`), Buffer.from(await got, "base64"));
    await c.send("Page.stopScreencast");
    await p.setViewportSize({ width, height: width < 600 ? 844 : 900 });
    await c.detach();
    const over = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (over > 0) note(`     ${who} ${name} ${tag}: ${over}px wider than the window`);
  };
  /** The form, once the island that seals the value runs: what's typed before then is never sent. */
  const form = async (path: string) => {
    await p.goto(BASE + path);
    await p.locator('input[name="sealing"]').waitFor({ state: "attached" });
  };
  const flash = async () => (await p.locator(".flash").first().textContent().catch(() => ""))?.replace(/\s+/g, " ").trim() ?? "";

  for (const page of pages) {
    const kind = page.path.includes("actions") ? "actions" : "codespaces";
    const label = `${who} ${page.path} ${tag}`;
    const name = `DEPLOY_TOKEN_${kind.toUpperCase()}`;
    const v1 = `made-up-${who}-${kind}-${tag}-one-${randomBytes(4).toString("hex")}`;
    const v2 = `made-up-${who}-${kind}-${tag}-two-${randomBytes(4).toString("hex")}`;
    const bad = `made-up-${who}-${kind}-${tag}-bad-${randomBytes(4).toString("hex")}`;
    values.push(v1, v2, bad);
    const list = page.path;
    const newPath = page.level === "user" ? `${list}/secrets/new` : `${list}/new`;
    const editPath = page.level === "user" ? `${list}/secrets/${name}/edit` : `${list}/${name}`;
    const slug = kind + "-" + page.level;

    await p.goto(BASE + list);
    await shot(`${slug}-01-empty`);
    // New, refused: a name GitHub's rule refuses, with a value: the value is asked for again.
    await form(newPath);
    await p.fill("#secret-name", "1_BAD");
    await p.fill("#secret-value", bad);
    await Promise.all([p.waitForNavigation(), p.click('button[value="save"]')]);
    await p.locator('input[name="sealing"]').waitFor({ state: "attached" });
    const valueWhy = (await p.locator("#secret-value-why").textContent().catch(() => "")) ?? "";
    expect(/again/i.test(valueWhy) && (await p.inputValue("#secret-value")) === "", `${label}: refused name, value asked again ("${valueWhy.trim()}")`);
    await shot(`${slug}-02-refused`);
    // New, saved.
    await p.fill("#secret-name", name.toLowerCase());
    await p.fill("#secret-value", v1);
    if (page.level === "organization") await p.check('input[name="visibility"][value="selected"]');
    if (page.level !== "repository") await p.locator('input[name="repo"]').first().check();
    // githost's own: which agents, on a person's; held back, on a Codespaces secret.
    if (page.level === "user") {
      await p.check('input[name="agents"][value="selected"]');
      await p.locator('input[name="agent"]').first().check();
    }
    // Held back is offered on a Codespaces secret once lib/secrets/held.ts says so.
    const offers = (await p.locator('input[name="held"][type="radio"]').count()) > 0;
    if (kind === "actions") expect(!offers, `${label}: an Actions secret isn't offered held back`);
    if (offers) {
      await p.check('input[name="held"][value="1"]');
      await p.fill("#secret-hosts", "api.cloudflare.com");
    }
    await shot(`${slug}-03-new-filled`);
    await p.click('button[value="save"]');
    await p.waitForURL((u) => u.pathname === list);
    expect((await flash()).includes(`${name} added`), `${label}: added (${await flash()})`);
    await shot(`${slug}-04-added`);
    // Update: a new value and another selection.
    const kept = await api<{ total_count: number }>("GET", `${apiOf(page.path)}/${name}/repositories`, session).catch(() => undefined);
    if (page.level !== "repository") expect(kept?.total_count === 1, `${label}: the API has it for one selected repository (${kept?.total_count})`);
    type Kept = { held_back?: { hosts: string[] } | null; agents?: string };
    const read = () => api<Kept>("GET", `${apiOf(page.path)}/${name}`, session);
    const heldIs = async (hosts: string) => (await read()).held_back?.hosts.join(" ") === hosts;
    if (offers) expect(await heldIs("api.cloudflare.com"), `${label}: the API has it held back to its host`);
    if (page.level === "user") {
      const chosen = await api<{ total_count: number }>("GET", `${apiOf(page.path)}/${name}/agents`, session);
      expect((await read()).agents === "selected" && chosen.total_count === 1, `${label}: the API has it for one selected agent (${chosen.total_count})`);
    }
    await form(editPath);
    await shot(`${slug}-05-update`);
    if (offers) await p.fill("#secret-hosts", "api.cloudflare.com\n*.example.com");
    await p.fill("#secret-value", v2);
    if (page.level !== "repository") {
      const boxes = p.locator('input[name="repo"]');
      if ((await boxes.count()) > 1) await boxes.nth(1).check();
    }
    await p.click('button[value="save"]');
    await p.waitForURL((u) => u.pathname === list);
    expect((await flash()).includes(`${name} updated`), `${label}: updated (${await flash()})`);
    if (offers) expect(await heldIs("api.cloudflare.com *.example.com"), `${label}: the API has its two hosts after the update`);
    // Delete, confirmed in place.
    await p.click(`a[aria-label="Delete ${name}"]`);
    await shot(`${slug}-06-confirm-delete`);
    await p.click('#delete button[type="submit"]');
    await p.waitForURL((u) => u.pathname === list);
    expect((await flash()).includes(`${name} deleted`), `${label}: deleted (${await flash()})`);
    await shot(`${slug}-07-deleted`);
  }
  await Promise.all(seen);
  await ctx.close();
}

/** The REST base a page's secrets are at. */
function apiOf(path: string): string {
  if (path === "/settings/codespaces") return "/api/v3/user/codespaces/secrets";
  const org = /^\/orgs\/([^/]+)\/settings\/secrets\/(\w+)$/.exec(path);
  if (org !== null) return `/api/v3/orgs/${org[1]}/${org[2]}/secrets`;
  const repo = /^\/([^/]+\/[^/]+)\/settings\/secrets\/(\w+)$/.exec(path)!;
  return `/api/v3/repos/${repo[1]}/${repo[2]}/secrets`;
}

// API checks between steps would race the walk; the walk's flashes come from the API's own answers.
const sizes: [number, "light" | "dark"][] = [
  [1440, "light"],
  [1440, "dark"],
  [390, "light"],
  [390, "dark"],
];
/** The window in one screencast frame, which doesn't hold the display awake as a screenshot does. */
async function frameOf(ctx: import("playwright-core").BrowserContext, p: import("playwright-core").Page, name: string) {
  const c = await ctx.newCDPSession(p);
  const got = new Promise<string>((ok) => c.once("Page.screencastFrame", (e) => ok(e.data)));
  await c.send("Page.startScreencast", { format: "png" });
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(await got, "base64"));
  await c.send("Page.stopScreencast");
  await c.detach();
}
for (const [w, s] of sizes) {
  await walk("ines", ines.session, w, s, [{ path: "/settings/codespaces", level: "user" }]);
  await walk("olga", olga.session, w, s, [
    { path: "/orgs/lumen/settings/secrets/codespaces", level: "organization" },
    { path: "/orgs/lumen/settings/secrets/actions", level: "organization" },
  ]);
  await walk("remy", remy.session, w, s, [
    { path: "/ines/orbit/settings/secrets/actions", level: "repository" },
    { path: "/ines/orbit/settings/secrets/codespaces", level: "repository" },
  ]);
}

// A repository's Actions secrets take write access, so a writer who doesn't administer it does all of it too.
await walk("wes", wes.session, 1440, "light", [{ path: "/ines/orbit/settings/secrets/actions", level: "repository" }]);

// Who may not, at each level: no page, and a whole, rightly sealed form posted anyway keeps nothing. Each form is
// posted by someone who may as well, so a refusal is about who asked and never a form that was wrong.
{
  const { sealValue } = (await import(join(ROOT, "apps/web/src/lib/secrets/seal.ts"))) as typeof import("../../../../githost/apps/web/src/lib/secrets/seal.ts");
  const signIn = await fetch(`${BASE}/signin`, {
    method: "POST",
    redirect: "manual",
    headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ name: agent.login, token: agent.token }),
  });
  const bot = /githost_session=([^;]+)/.exec(signIn.headers.getSetCookie().join("; "))?.[1];
  if (bot === undefined) throw new Error(`the agent didn't sign in: ${signIn.status}`);
  const post = async (session: string, path: string, name: string) => {
    const owner = path.startsWith("/orgs") ? olga : ines;
    const key = await api<{ key_id: string; key: string }>("GET", `${apiOf(path)}/public-key`, owner.token);
    const r = await fetch(`${BASE}${path === "/settings/codespaces" ? `${path}/secrets` : path}/new`, {
      method: "POST",
      redirect: "manual",
      headers: { origin: BASE, cookie: `githost_session=${session}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ action: "save", name, sealing: "1", encrypted_value: sealValue("made-up-refused", key.key), key_id: key.key_id, visibility: "all", agents: "all", held: "0" }),
    });
    const kept = await api<{ secrets: { name: string }[] }>("GET", apiOf(path), owner.token);
    return { status: r.status, kept: kept.secrets.some((x) => x.name === name) };
  };
  const refuse = async (who: string, session: string, path: string, page: number | undefined) => {
    const got = await fetch(BASE + path, { redirect: "manual", headers: { cookie: `githost_session=${session}` } });
    const r = await post(session, path, "REFUSED");
    expect((page === undefined || got.status === page) && (r.status === 403 || r.status === 404) && !r.kept, `${who} is refused at ${path}: page ${got.status}, post ${r.status}, kept ${r.kept}`);
  };
  for (const path of ["/orgs/lumen/settings/secrets/actions", "/orgs/lumen/settings/secrets/codespaces"]) {
    const may = await post(olga.session, path, "CONTROL");
    expect(may.status === 303 && may.kept, `the same form from an owner is kept at ${path} (${may.status})`);
    await refuse("a member who isn't an owner", mia.session, path, 404);
    await refuse("an agent", bot, path, 404);
  }
  for (const path of ["/ines/orbit/settings/secrets/actions", "/ines/orbit/settings/secrets/codespaces"]) {
    const may = await post(remy.session, path, "CONTROL");
    expect(may.status === 303 && may.kept, `the same form from an administrator is kept at ${path} (${may.status})`);
    await refuse("someone who only reads", rae.session, path, 404);
  }
  // An agent of the repository's owner may write there, but a Codespaces secret takes a person who signed in.
  await refuse("an agent", bot, "/ines/orbit/settings/secrets/codespaces", undefined);
  const may = await post(ines.session, "/settings/codespaces", "CONTROL");
  expect(may.status === 303 && may.kept, `the same form from its person is kept at /settings/codespaces (${may.status})`);
  await refuse("an agent", bot, "/settings/codespaces", 404);
}

// The prefill link an agent asks with, and the reply on the issue.
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addCookies([{ name: "githost_session", value: ines.session, url: BASE, httpOnly: true }]);
  const p = await ctx.newPage();
  const link = `/settings/codespaces/secrets/new?name=CLOUDFLARE_API_TOKEN&held=1&hosts=api.cloudflare.com&repo=ines/orbit&thread=ines/orbit%23${issue.number}`;
  await p.goto(BASE + link);
  await p.locator('input[name="sealing"]').waitFor({ state: "attached" });
  const held = p.locator('input[name="held"][value="1"]');
  const offers = (await held.count()) > 0;
  const heldSaid = offers ? await held.isChecked() : (await p.getByText("can’t be held back here yet").count()) === 1;
  if (!offers) {
    // Refused once, the form still says it.
    await p.fill("#secret-name", "1_BAD");
    await p.click('button[value="save"]');
    await p.locator("#secret-name-why").waitFor();
    await p.locator('input[name="sealing"]').waitFor({ state: "attached" });
    expect((await p.getByText("can’t be held back here yet").count()) === 1, "a refused save from that link still says it can't be held back here yet");
    await p.fill("#secret-name", "CLOUDFLARE_API_TOKEN");
  }
  const picked = await p.locator('input[name="repo"]:checked').count();
  expect((await p.inputValue("#secret-name")) === "CLOUDFLARE_API_TOKEN" && heldSaid && picked === 1, `prefill link fills the name and the repository (${picked}), and chooses held back, or says it can't be yet (${heldSaid}, offered ${offers})`);
  await frameOf(ctx, p, "ines-ask-link-1440-light");
  await p.fill("#secret-value", "made-up-asked-" + randomBytes(4).toString("hex"));
  await p.click('button[value="save"]');
  await p.waitForURL((u) => u.pathname === "/settings/codespaces");
  const f = (await p.locator(".flash").first().textContent())?.replace(/\s+/g, " ") ?? "";
  expect(f.includes("Replied on"), `saved from the link, replied (${f.trim()})`);
  const comments = await api<{ body: string; user: { login: string } }[]>("GET", `/api/v3/repos/ines/orbit/issues/${issue.number}/comments`, ines.token);
  expect(comments.some((c) => c.body.includes("CLOUDFLARE_API_TOKEN") && c.user.login === "ines"), `the issue has the reply: ${JSON.stringify(comments.map((c) => c.body))}`);
  // Asked again for a name that's set: the link opens that secret's form, which keeps its value when left empty,
  // and the person may save without replying.
  {
    const at = "/api/v3/user/codespaces/secrets/CLOUDFLARE_API_TOKEN";
    const count = async () => (await api<unknown[]>("GET", `/api/v3/repos/ines/orbit/issues/${issue.number}/comments`, ines.token)).length;
    const said = await count();
    await p.goto(BASE + link);
    await p.locator('input[name="sealing"]').waitFor({ state: "attached" });
    expect(p.url().includes("/secrets/CLOUDFLARE_API_TOKEN/edit") && (await p.getByText("CLOUDFLARE_API_TOKEN is already set.").count()) === 1, `asked again, the link opens the secret's own form (${new URL(p.url()).pathname})`);
    await frameOf(ctx, p, "ines-asked-again-1440-light");
    await p.uncheck('input[name="reply"]');
    await p.click('button[value="save"]');
    await p.waitForURL((u) => u.pathname === "/settings/codespaces");
    expect((await count()) === said, "saved without replying, the issue has no new comment");
    // New secret with that name typed by hand is refused, and what's kept isn't touched.
    const before = JSON.stringify(await api("GET", at, ines.token));
    await p.goto(`${BASE}/settings/codespaces/secrets/new`);
    await p.locator('input[name="sealing"]').waitFor({ state: "attached" });
    await p.fill("#secret-name", "cloudflare_api_token");
    await p.fill("#secret-value", "made-up-would-replace");
    await p.click('button[value="save"]');
    await p.locator("#secret-name-why").waitFor();
    const why = (await p.locator("#secret-name-why").textContent())?.replace(/\s+/g, " ").trim() ?? "";
    expect(why.includes("already set") && JSON.stringify(await api("GET", at, ines.token)) === before, `a new secret doesn't replace one of its name ("${why}")`);
    await frameOf(ctx, p, "ines-name-taken-1440-light");
    await p.click("#secret-name-why a");
    await p.waitForURL((u) => u.pathname.endsWith("/CLOUDFLARE_API_TOKEN/edit"));
  }
  // The choices follow a model login's name typed by hand, until someone makes the choice themselves.
  {
    const chosen = () => p.locator('input[name="agents"]:checked').getAttribute("value");
    await p.goto(`${BASE}/settings/codespaces/secrets/new`);
    await p.locator('input[name="sealing"]').waitFor({ state: "attached" });
    const before = await chosen();
    await p.fill("#secret-name", "anthropic_api_key");
    const named = await chosen();
    await p.fill("#secret-name", "OTHER_KEY");
    const other = await chosen();
    await p.fill("#secret-name", "");
    await p.check('input[name="agents"][value="all"]');
    await p.check('input[name="agents"][value="selected"]');
    await p.fill("#secret-name", "ANTHROPIC_API_KEY");
    const mine = await chosen();
    expect(before === "selected" && named === "all" && other === "selected" && mine === "selected", `typed by hand, the choice follows the name until it's made (${before}, ${named}, ${other}, ${mine})`);
    // And what's shown is what's saved: selected, none ticked, is no agent.
    await p.fill("#secret-value", "made-up-shown");
    await p.click('button[value="save"]');
    await p.waitForURL((u) => u.pathname === "/settings/codespaces");
    const at = "/api/v3/user/codespaces/secrets/ANTHROPIC_API_KEY";
    const kept = await api<{ agents: string; held_back: unknown }>("GET", at, ines.token);
    const agents = await api<{ total_count: number }>("GET", `${at}/agents`, ines.token);
    expect(kept.agents === "selected" && agents.total_count === 0 && kept.held_back !== null, `a model login saved for no agents is for none, and still held back (${JSON.stringify(kept)})`);
    await api("DELETE", at, ines.token);
  }
  // A secret that's already held back, set through the API, then updated on the page at each level: it stays so.
  for (const [path, person, edit] of [
    ["/settings/codespaces", ines, "/settings/codespaces/secrets/KEPT_BACK/edit"],
    ["/orgs/lumen/settings/secrets/codespaces", olga, "/orgs/lumen/settings/secrets/codespaces/KEPT_BACK"],
    ["/ines/orbit/settings/secrets/codespaces", ines, "/ines/orbit/settings/secrets/codespaces/KEPT_BACK"],
  ] as const) {
    const at = `${apiOf(path)}/KEPT_BACK`;
    const place = async () => JSON.stringify((await api<{ held_back: unknown }>("GET", at, person.token)).held_back);
    await api("PUT", at, person.token, { value: "made-up-kept", held_back: { hosts: ["api.example.com"] } });
    const before = await place();
    const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await c.addCookies([{ name: "githost_session", value: person.session, url: BASE, httpOnly: true }]);
    const q = await c.newPage();
    for (const value of ["", "made-up-kept-two"]) {
      await q.goto(BASE + edit);
      await q.locator('input[name="sealing"]').waitFor({ state: "attached" });
      if (value === "") await frameOf(c, q, `held-already-${path.split("/")[1]}-1440-light`);
      if (value !== "") await q.fill("#secret-value", value);
      if (path.startsWith("/orgs")) await q.check('input[name="visibility"][value="all"]');
      await q.click('button[value="save"]');
      await q.waitForURL((u) => u.pathname === path);
      const after = await place();
      expect(before !== "null" && after === before, `${path}: updated ${value === "" ? "without" : "with"} a value, what was held back still is (${after})`);
    }
    await c.close();
  }
  // The model login with its choices as a link opens them: all their agents, held back to Anthropic's API.
  await p.goto(`${BASE}/settings/codespaces/secrets/new?name=ANTHROPIC_API_KEY&repo=ines/orbit`);
  await p.locator('input[name="sealing"]').waitFor({ state: "attached" });
  expect((await p.getByText("they never see it").count()) === 1, "the form says, where the key is added, that agents use it without seeing it");
  const chosen = () => p.locator('input[name="agents"]:checked').getAttribute("value");
  expect((await chosen()) === "all", "opened with the model login's name, the form shows all their agents chosen");
  await frameOf(ctx, p, "ines-model-login-1440-light");
  await p.fill("#secret-value", "made-up-model-" + randomBytes(4).toString("hex"));
  await p.click('button[value="save"]');
  await p.waitForURL((u) => u.pathname === "/settings/codespaces");
  const login = await api<{ agents: string; held_back: { hosts: string[] } | null }>("GET", "/api/v3/user/codespaces/secrets/ANTHROPIC_API_KEY", ines.session);
  expect(login.agents === "all" && login.held_back?.hosts.join(" ") === "api.anthropic.com", `the model login starts for all their agents, held back (${JSON.stringify(login)})`);
  await frameOf(ctx, p, "ines-list-1440-light");
  await ctx.close();
}

// An organization's Actions secret, set on its page for lumen/site alone, reaches that repository's jobs and
// no other's, masked; then the repository's own of the same name, set on its page, wins. A hash says which.
{
  const { createHash } = await import("node:crypto");
  const sha = (x: string) => createHash("sha256").update(x).digest("hex");
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addCookies([{ name: "githost_session", value: olga.session, url: BASE, httpOnly: true }]);
  const p = await ctx.newPage();
  const set = async (list: string, value: string, repo?: string) => {
    await p.goto(`${BASE}${list}/new`);
    await p.locator('input[name="sealing"]').waitFor({ state: "attached" });
    await p.fill("#secret-name", "GREETING");
    await p.fill("#secret-value", value);
    if (repo !== undefined) {
      await p.check('input[name="visibility"][value="selected"]');
      await p.locator(".secret-picks label", { hasText: repo }).locator("input").check();
    }
    await p.click('button[value="save"]');
    await p.waitForURL((u) => u.pathname === list);
  };
  let runs = 0;
  const job = async (repo: string): Promise<string> => {
    const file = `.github/workflows/greeting-${++runs}.yml`;
    const yml = `name: greeting-${runs}\non: push\njobs:\n  say:\n    runs-on: ubuntu-latest\n    steps:\n      - env:\n          GREETING: \${{ secrets.GREETING }}\n        run: |\n          echo "it says [$GREETING]"\n          node -e 'console.log("hash " + require("crypto").createHash("sha256").update(process.env.GREETING).digest("hex"))'\n`;
    const made = await api<{ commit: { sha: string } }>("PUT", `/api/v3/repos/${repo}/contents/${file}`, olga.token, { message: `greeting ${runs}`, content: Buffer.from(yml).toString("base64") });
    for (let i = 0; i < 180; i++) {
      const { workflow_runs } = await api<{ workflow_runs: { id: number; path: string; status: string }[] }>("GET", `/api/v3/repos/${repo}/actions/runs?head_sha=${made.commit.sha}`, olga.token);
      const run = workflow_runs.find((r) => r.path.startsWith(file));
      if (run?.status === "completed") {
        const { jobs } = await api<{ jobs: { id: number; conclusion: string }[] }>("GET", `/api/v3/repos/${repo}/actions/runs/${run.id}/jobs`, olga.token);
        const r = await fetch(`${BASE}/api/v3/repos/${repo}/actions/jobs/${jobs[0]!.id}/logs`, { headers: { authorization: `Bearer ${olga.token}` } });
        const log = await r.text();
        writeFileSync(join(SHOTS, `job-${runs}.log`), `${repo} ${jobs[0]!.conclusion}\n${log}`);
        return log;
      }
      await new Promise((ok) => setTimeout(ok, 1000));
    }
    throw new Error(`no finished run for ${file} in ${repo}`);
  };
  const orgValue = "made-up-org-" + randomBytes(8).toString("hex");
  const repoValue = "made-up-repo-" + randomBytes(8).toString("hex");
  await set("/orgs/lumen/settings/secrets/actions", orgValue, "lumen/site");
  const one = await job("lumen/site");
  expect(one.includes(`hash ${sha(orgValue)}`), "a job in the selected repository gets the organization's secret");
  expect(one.includes("it says [***]") && !one.includes(orgValue), "its log masks it");
  const other = await job("lumen/docs");
  expect(other.includes(`hash ${sha("")}`), "a job in a repository that isn't selected gets nothing");
  await set("/lumen/site/settings/secrets/actions", repoValue);
  const two = await job("lumen/site");
  expect(two.includes(`hash ${sha(repoValue)}`), "the repository's own secret of the same name wins");
  expect(!two.includes(repoValue) && !two.includes(orgValue), "its log shows neither value");
  await ctx.close();
}

note(`leaks: ${leaks}; problems: ${problems}; shots in ${SHOTS}`);
writeFileSync(join(SHOTS, "walk.txt"), report.join("\n") + "\n");
await browser.close().catch(() => {});
stop();
process.exit(leaks + problems > 0 ? 1 : 0);
