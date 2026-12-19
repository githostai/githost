/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// A signed-in walk of a repository's pages: branches, editing files, archiving, and a run watched live.
// Its own githost, made-up people, and a picture of each page at both widths in both themes, as SHOT lines.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright-core";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp, signInByLink } from "../signin/claim.ts";
import { type FakeJob, startFakeRunner } from "../web/fake-runner.ts";

const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, ["rhea", "tomas", "ines", "orla"]);
const runner = await startFakeRunner();
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: join(import.meta.dirname, "../.."),
  env: { ...process.env, ...idp.env, PORT: new URL(BASE).port, ACCEPTANCE_TOKEN: "t" + code, ADMIN_CLAIM: code, RUNNER_URL: runner.url, RUNNER_SECRET: runner.secret },
  stdio: ["ignore", "pipe", "pipe"],
});
const errs: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  errs.push(l);
});
const ready = await new Promise<boolean>((r) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    if (l.includes("ready")) r(true);
  });
  serve.on("exit", () => {
    r(false);
  });
});
if (!ready) {
  console.log(errs.slice(-30).join("\n"));
  process.exit(1);
}

let bad = 0;
const check = (what: string, ok: boolean, saw?: unknown): void => {
  if (!ok) bad++;
  console.log((ok ? "ok   " : "FAIL ") + what + (ok || saw === undefined ? "" : "  " + JSON.stringify(saw).slice(0, 600)));
};
const shots = new Map<string, Buffer>();
type Person = { name: string; token: string; session: string };
const asking = async (who: Person, m: string, p: string, body?: unknown): Promise<{ status: number; d: any }> => {
  const r = await fetch(BASE + (p.startsWith("/api/") ? p : "/api/v3" + p), { method: m, headers: { authorization: "Bearer " + who.token, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const t = await r.text();
  let d: any = t;
  try {
    d = JSON.parse(t);
  } catch {
    // not JSON: the text itself
  }
  return { status: r.status, d };
};
const api = async (who: Person, m: string, p: string, body?: unknown): Promise<any> => {
  const r = await asking(who, m, p, body);
  if (r.status >= 300) throw new Error(`${m} ${p} ${String(r.status)} ${JSON.stringify(r.d).slice(0, 300)}`);
  return r.d;
};
const put = (who: Person, repo: string, path: string, text: string, branch = "main") => api(who, "PUT", `/repos/${repo}/contents/${path}`, { message: `Add ${path}`, content: Buffer.from(text).toString("base64"), branch });
const until = async <X>(what: string, f: () => X | undefined | Promise<X | undefined>, ms = 40_000): Promise<X> => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; ) {
    const x = await f();
    if (x !== undefined) return x;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("never: " + what);
};

type View = { ctx: BrowserContext; page: Page; tag: string };
let chrome: Browser | undefined;
const VIEWS = [[1440, "light"], [1440, "dark"], [390, "light"], [390, "dark"]] as const;
const view = async (who: Person | undefined, width: number, scheme: "light" | "dark"): Promise<View> => {
  const phone = width < 600;
  const ctx = await chrome!.newContext({ viewport: { width, height: phone ? 844 : 900 }, colorScheme: scheme, isMobile: phone, hasTouch: phone });
  if (who !== undefined) await ctx.addCookies([{ name: "githost_session", value: who.session, url: BASE }]);
  const page = await ctx.newPage();
  page.setDefaultTimeout(20_000);
  const tag = `${String(width)}-${scheme}`;
  page.on("pageerror", (e) => {
    check(`no script error (${tag}, ${page.url()})`, false, e.message);
  });
  // An editor asks before it's left; here the answer is to leave, as a person who means it.
  page.on("dialog", (d) => {
    console.log(`note  ${tag} was asked: ${d.type()}`);
    void d.accept();
  });
  return { ctx, page, tag };
};
const shot = async (v: View, name: string): Promise<void> => {
  shots.set(`${name}-${v.tag}`, await v.page.screenshot({ type: "jpeg", quality: 60, fullPage: true }));
  const over = await v.page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  check(`${name} ${v.tag} fits its width`, over <= 0, over);
};
const words = (p: Page): Promise<string> => p.locator("main").innerText();
// Another address of the same page, its hash alone different, loads nothing: 200 as it stood.
const go = async (p: Page, path: string): Promise<number> => (await p.goto(BASE + path))?.status() ?? 200;

const section = async (name: string, f: () => Promise<void>): Promise<void> => {
  console.log(`---- ${name}`);
  try {
    await f();
  } catch (e) {
    check(`${name} went through`, false, String((e as Error).stack).slice(0, 900));
    for (const c of chrome?.contexts() ?? [])
      for (const p of c.pages()) {
        if (p.url() === "about:blank") continue;
        console.log(`STOPPED at ${p.url()} ${(await words(p).catch(() => "")).slice(0, 500).replace(/\n+/g, " | ")}`);
        shots.set(`stopped-${name.replace(/\W+/g, "-")}-${String(shots.size)}`, await p.screenshot({ type: "jpeg", quality: 60 }).catch(() => Buffer.alloc(0)));
      }
  }
  for (const c of chrome?.contexts() ?? []) await c.close();
};

try {
  const rhea: Person = { name: "rhea", ...(await claimFirstAdminSession(BASE, code, "rhea")) };
  const join2 = async (name: string): Promise<Person> => {
    await api({ ...rhea, token: rhea.session }, "POST", "/admin/users", { login: name });
    const { url } = await api({ ...rhea, token: rhea.session }, "POST", "/api/admin/signin/links", { login: name });
    return { name, ...(await signInByLink(BASE, url as string, name, name)) };
  };
  const tomas = await join2("tomas");
  const ines = await join2("ines");
  // Signed out partway: her session is used for nothing else.
  const orla = await join2("orla");
  const grant = async (repo: string, who: Person, permission: string): Promise<void> => {
    await api(rhea, "PUT", `/repos/${repo}/collaborators/${who.name}`, { permission });
    for (const i of await api(who, "GET", "/user/repository_invitations")) await api(who, "PATCH", `/user/repository_invitations/${String(i.id)}`);
  };
  chrome = await chromium.launch({ channel: "chrome" });
  const four = (who: Person) => Promise.all(VIEWS.map(([w, s]) => view(who, w, s)));

  const H = "rhea/harbor";
  await api(rhea, "POST", "/user/repos", { name: "harbor", private: true, auto_init: true, description: "Berths, tides and the pilot rota" });
  await put(rhea, H, "docs/tides.md", "# Tides\n\nHigh water is posted at the gate.\n\n## Springs\n\nEvery two weeks, after the full and the new moon.\n\n## Neaps\n\nA week after each spring.\n");
  await put(rhea, H, "src/berths.ts", "export const berths = [\n  { name: \"North 1\", length: 24 },\n  { name: \"North 2\", length: 18 },\n  { name: \"South 1\", length: 40 },\n];\n\nexport const free = (length: number) => berths.filter((b) => b.length >= length);\n");
  await grant(H, tomas, "push");
  await grant(H, orla, "push");
  await grant(H, ines, "pull");

  await section("branches", async () => {
    const vs = await four(rhea);
    const a = vs[0]!;
    for (const v of vs) {
      await go(v.page, `/${H}/tree?ref=main`);
      await v.page.locator(".bpick-btn").first().click();
      await v.page.locator(".bpick-q").first().fill("ferries");
      await shot(v, "branches-1-picker");
    }
    await a.page.locator(".bpick-create").first().click();
    check("the typed name comes along", (await a.page.locator("#nb-name").inputValue()) === "ferries", a.page.url());
    for (const v of vs) {
      if (v !== a) await go(v.page, `/${H}/branches?new=1&next=files&from=main&name=ferries`);
      await shot(v, "branches-2-form");
    }
    await a.page.locator("#nb-name").fill("two words");
    await a.page.getByRole("button", { name: "Create branch" }).click();
    check("a bad name is refused and kept", (await a.page.locator("#nb-name").inputValue()) === "two words" && (await words(a.page)).includes("can't be a branch name"));
    await shot(a, "branches-3-refused");
    await a.page.locator("#nb-name").fill("ferries");
    await a.page.getByRole("button", { name: "Create branch" }).click();
    await a.page.waitForURL(/\/tree\?/);
    check("the new branch's files open", a.page.url().includes("ref=ferries"), a.page.url());
    await put(tomas, H, "ferries.md", "# Ferries\n", "ferries");
    const pull = await api(tomas, "POST", `/repos/${H}/pulls`, { title: "Let ferries book a berth", head: "ferries", base: "main" });
    const tip = (await api(rhea, "GET", `/repos/${H}/git/ref/heads/main`)).object.sha;
    await api(rhea, "POST", `/repos/${H}/git/refs`, { ref: "refs/heads/paint-the-long-quay-before-winter", sha: tip });
    for (const v of vs) {
      await go(v.page, `/${H}/branches`);
      await shot(v, "branches-4-page");
    }
    const quiet = await a.page.locator("tr", { hasText: "paint-the-long-quay-before-winter" }).innerText();
    check("a branch level with main, without a pull request, says neither", !quiet.includes("no PR") && !quiet.includes("0 behind"), quiet);
    await a.page.getByRole("button", { name: "Delete paint-the-long-quay-before-winter" }).click();
    await a.page.waitForURL(/done=/);
    check("deleted, and it says how to get it back", (await words(a.page)).includes("Deleted branch paint-the-long-quay-before-winter"));
    await shot(a, "branches-5-deleted");
    await a.page.getByRole("link", { name: "Delete ferries" }).click();
    for (const v of vs) {
      if (v !== a) await go(v.page, `/${H}/branches?confirm=delete&branch=ferries#delete`);
      await shot(v, "branches-6-ask");
    }
    check("it names the pull request", (await words(a.page)).includes(`#${String(pull.number)}`));
    await a.page.getByRole("button", { name: "Delete branch" }).click();
    await a.page.waitForURL(/done=/);
    check("both are gone", (await api(rhea, "GET", `/repos/${H}/branches`)).length === 1);
    await a.page.getByRole("link", { name: "Restore ferries" }).click();
    await a.page.locator("#restore button[type=submit], form:has(button:text('Restore')) button[type=submit]").first().click();
    await until("ferries back", async () => ((await api(rhea, "GET", `/repos/${H}/branches`)).length === 2 ? true : undefined));
    check("restored", true);
    const r = await view(ines, 390, "light");
    await go(r.page, `/${H}/branches`);
    check("a reader isn't offered New branch or Delete", (await r.page.locator(".br-new, [aria-label^='Delete ']").count()) === 0);
    await shot(r, "branches-7-reader");
    await go(r.page, `/${H}/tree?ref=main`);
    check("nor New branch in the picker, nor Add file", (await r.page.locator(".bpick-create").count()) === 0 && (await r.page.getByRole("button", { name: "Add file" }).count()) === 0);
  });

  await section("editing", async () => {
    const vs = await four(rhea);
    const a = vs[0]!;
    const T = `/${H}/edit?ref=main&path=docs%2Ftides.md`;
    for (const v of vs) {
      await go(v.page, `/${H}/blob?ref=main&path=docs%2Ftides.md`);
      await shot(v, "edit-1-file");
      await v.page.getByLabel("Edit this file").first().click();
      await v.page.waitForURL(/\/edit\?/);
      await shot(v, "edit-2-editor");
    }
    for (const v of vs.filter((x) => x.tag.startsWith("390"))) {
      const fits = await v.page.locator("#fe-content").evaluate((t) => !t.hasAttribute("wrap") && t.scrollWidth <= t.clientWidth + 1);
      check(`Markdown wraps in the editor (${v.tag})`, fits);
    }
    const text = a.page.locator("#fe-content");
    const was = await text.inputValue();
    await text.fill(was.replace("at the gate", "at the gate and on the quay"));
    await a.page.getByRole("button", { name: "Preview", exact: true }).click();
    await a.page.locator(".pt-preview").waitFor();
    check("Preview renders what was typed", (await a.page.locator(".pt-preview").innerText()).includes("and on the quay"));
    await shot(a, "edit-3-preview");
    await a.page.getByRole("button", { name: "Edit", exact: true }).click();
    check("and Edit has it still", (await text.inputValue()).includes("and on the quay"));
    // Closed by accident, and opened again.
    await a.page.waitForTimeout(600);
    await go(a.page, T);
    check("typed text is back after leaving the page", (await text.inputValue()).includes("and on the quay"), await text.inputValue());
    await shot(a, "edit-4-kept");
    // tomas commits another line first: both are kept.
    const other = await view(tomas, 1440, "light");
    await go(other.page, T);
    const ot = other.page.locator("#fe-content");
    await ot.fill((await ot.inputValue()).replace("A week after each spring.", "A week after each spring, and the quietest days."));
    await other.page.locator("#summary").fill("Say the neaps are quiet");
    await other.page.locator("[data-commit-go]").click();
    await other.page.waitForURL(/committed=1|\/blob\?/);
    await shot(other, "edit-5-committed");
    await a.page.locator("[data-commit-go]").click();
    await a.page.waitForURL(/\/blob\?/);
    check("it says the file has both", (await words(a.page)).includes("it has both edits"));
    await shot(a, "edit-6-merged");
    const now = async () => Buffer.from((await api(rhea, "GET", `/repos/${H}/contents/docs/tides.md?ref=main`)).content as string, "base64").toString();
    const kept = () => a.page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("githost:edit:")));
    check("once committed, nothing of it is kept in the tab", (await kept()).length === 0, await kept());
    await go(a.page, T);
    await text.fill("thrown away");
    await a.page.waitForTimeout(600);
    await go(a.page, T);
    check("the notice says it's back", await a.page.locator("[data-draft-notice]").isVisible() && (await text.inputValue()) === "thrown away");
    await a.page.locator("[data-draft-discard]").click();
    await until("the stored text", async () => ((await text.inputValue().catch(() => "")).startsWith("# Tides") ? true : undefined));
    check("Discard removes it", (await kept()).length === 0, await kept());
    const asked = a.page.waitForEvent("dialog", { timeout: 1500 }).then(() => true, () => false);
    await go(a.page, T);
    check("leaving an untouched file doesn't ask", !(await asked));
    const both = await now();
    check("and it does", both.includes("and on the quay") && both.includes("quietest days"), both);
    // The same line, on a phone and on a desk.
    const p = vs[3]!;
    await go(p.page, T);
    await go(other.page, T);
    await ot.fill((await ot.inputValue()).replace("# Tides", "# Tide tables"));
    const pt = p.page.locator("#fe-content");
    await pt.fill((await pt.inputValue()).replace("# Tides", "# Tides and currents"));
    await other.page.locator("[data-commit-go]").click();
    await other.page.waitForURL(/\/blob\?/);
    await p.page.locator("[data-commit-go]").click();
    await p.page.locator(".overlap").waitFor();
    check("the overlap shows both, and whose", (await p.page.locator(".overlap").innerText()).includes("tomas") && (await p.page.locator(".overlap").innerText()).includes("Tide tables") && (await pt.inputValue()).includes("Tides and currents"), await p.page.locator(".overlap").innerText());
    check("nothing was written over", (await now()).includes("# Tide tables"));
    await shot(p, "edit-7-overlap");
    await p.page.locator("[data-commit-go]").click();
    await p.page.waitForURL(/\/blob\?/);
    check("committed once reviewed", (await now()).includes("# Tides and currents"), await now());
    // A new file in a new folder, proposed on a new branch.
    for (const v of vs) {
      await go(v.page, `/${H}/tree?ref=main&path=docs`);
      await v.page.getByRole("button", { name: "Add file" }).first().click();
      await shot(v, "edit-8-menu");
      await v.page.getByRole("link", { name: "Create new file" }).click();
      await v.page.waitForURL(/new=1/);
    }
    await a.page.locator("#fe-name").fill("pilots/rota.md");
    await a.page.locator("#fe-content").fill("# Pilot rota\n\n- Monday: Odile\n- Tuesday: Bram\n");
    await a.page.locator("input[name=target][value=branch]").check();
    await a.page.locator("#new_branch").fill("pilot-rota");
    check("the message offered names the file", (await a.page.locator("#summary").getAttribute("placeholder")) === "Create docs/pilots/rota.md", await a.page.locator("#summary").getAttribute("placeholder"));
    check("a .md name brings Preview", await a.page.locator("[data-text-tabs]").isVisible());
    await a.page.locator("#fe-name").fill("pilots/rota.txt");
    check("a .txt name takes it away", !(await a.page.locator("[data-text-tabs]").isVisible()));
    await a.page.locator("#fe-name").fill("pilots/rota.md");
    await a.page.getByRole("button", { name: "Preview", exact: true }).click();
    await a.page.locator(".pt-preview").waitFor();
    await shot(a, "edit-9-new-preview");
    await a.page.getByRole("button", { name: "Edit", exact: true }).click();
    await a.page.locator("#fe-content").waitFor({ state: "visible" });
    check("the new branch's name is still there", (await a.page.locator("#new_branch").inputValue()) === "pilot-rota");
    await shot(a, "edit-9-new");
    await a.page.getByRole("button", { name: "Propose changes" }).click();
    await a.page.waitForURL(/compare/);
    await shot(a, "edit-10-proposed");
    check("the file is on the new branch", (await asking(rhea, "GET", `/repos/${H}/contents/docs/pilots/rota.md?ref=pilot-rota`)).status === 200);
    // Signing out clears what was typed; the next person in this browser doesn't see it.
    const o = await view(orla, 1440, "light");
    await go(o.page, T);
    await o.page.locator("#fe-content").fill("not for anyone else");
    await o.page.waitForTimeout(600);
    await o.page.locator("[data-signout]").evaluate((f) => {
      (f as HTMLFormElement).requestSubmit();
    });
    await o.page.waitForURL((u) => !u.pathname.endsWith("/edit"));
    check("signing out leaves no draft", !(await o.page.evaluate(() => JSON.stringify({ ...sessionStorage }))).includes("not for anyone else"));
    const r = await view(ines, 1440, "light");
    await go(r.page, `/${H}/blob?ref=main&path=docs%2Ftides.md`);
    check("a reader has no pencil", (await r.page.getByLabel("Edit this file").count()) === 0);
    const st = await go(r.page, T);
    check("nor the editor", st === 404 || st === 403, st);
    await shot(r, "edit-11-reader");
  });

  await section("upload", async () => {
    const vs = await four(rhea);
    const a = vs[0]!;
    const file = (name: string, text: string) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
    for (const v of vs) {
      await go(v.page, `/${H}/tree?ref=main&path=docs`);
      await v.page.getByRole("button", { name: "Add file" }).first().click();
      await v.page.getByRole("link", { name: "Upload files" }).click();
      await v.page.waitForURL(/\/upload\?/);
      await shot(v, "upload-1-empty");
      await v.page.locator("#up-files").setInputFiles([file("tides.md", "# Tides, again\n"), file("a-very-long-name-for-the-harbor-masters-log-of-winter-storms.txt", "Gale, north.\n")]);
      await v.page.locator("#up-files").setInputFiles([file("bell.txt", "Ding.\n")]);
      await shot(v, "upload-2-chosen");
    }
    check("files gather, and it says which is replaced", (await a.page.locator(".up-list li").count()) === 3 && (await a.page.locator(".up-replaces:visible").count()) === 1);
    await a.page.getByRole("button", { name: "Remove bell.txt" }).click();
    check("one comes off", (await a.page.locator(".up-list li").count()) === 2);
    const at = (await api(rhea, "GET", `/repos/${H}/contents/docs/tides.md?ref=main`)).sha;
    await api(tomas, "PUT", `/repos/${H}/contents/docs/tides.md`, { message: "Tides, as posted", content: Buffer.from("# Tides, as posted\n").toString("base64"), branch: "main", sha: at });
    await a.page.locator("[data-commit-go]").click();
    await a.page.locator("[data-up-top] .flash").waitFor();
    const told = a.page.locator("[data-up-top] .flash");
    check("it says who changed it, and links the file", (await told.innerText()).includes("tomas") && (await told.locator('a[href*="docs%2Ftides.md"]').count()) === 1, await told.innerText());
    check("a file changed meanwhile is named, and the files are still chosen", (await a.page.locator("[data-up-top] .flash").innerText()).includes("docs/tides.md") && (await a.page.locator(".up-list li").count()) === 2, await a.page.locator("[data-up-top] .flash").innerText());
    await shot(a, "upload-3-changed");
    await a.page.locator("[data-commit-go]").click();
    await a.page.waitForURL(/\/tree\?/);
    await shot(a, "upload-4-committed");
    check("then it commits", (await words(a.page)).includes("2 files") && Buffer.from((await api(rhea, "GET", `/repos/${H}/contents/docs/tides.md?ref=main`)).content as string, "base64").toString() === "# Tides, again\n");
    const p = vs[2]!;
    await p.page.route("**/upload?**", (r) => (r.request().method() === "POST" ? r.abort() : r.continue()));
    await p.page.locator("[data-commit-go]").click();
    await p.page.locator("[data-up-lost] .flash").waitFor();
    check("offline, it says so and keeps the files", (await p.page.locator(".up-list li").count()) === 3);
    await shot(p, "upload-5-offline");
  });

  await section("upload-large", async () => {
    // Files of 3 and 12 MiB, each sent on its own and stored as it arrives (#286): their ids are git's.
    // The same at 390 in dark, into its own folder, so a phone shows its sending line and its result.
    const phone = await view(rhea, 390, "dark");
    const a = await view(rhea, 1440, "light");
    const bin = (name: string, n: number) => {
      const buffer = Buffer.alloc(n);
      for (let i = 0; i < n; i += 4096) randomBytes(4096).copy(buffer, i);
      return { name, mimeType: "application/octet-stream", buffer };
    };
    const oid = (b: Buffer) => createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
    const files = [bin("chart.bin", 3 * 2 ** 20 + 17), bin("survey.tif", 12 * 2 ** 20)];
    await go(a.page, `/${H}/upload?ref=main&path=charts`);
    await a.page.locator("#up-files").setInputFiles([bin("too-big.bin", 26 * 2 ** 20)]);
    check("a file past 25 MiB is said so before anything is sent", (await a.page.locator(".up-sum[data-over]").innerText()).includes("25 MiB"));
    check("its row is marked, and Commit waits with the reason", (await a.page.locator(".up-list li[data-over] .up-over:visible").count()) === 1 && (await a.page.locator("[data-commit-go]").isDisabled()) && (await a.page.locator("#up-blocked").innerText()).includes("25 MiB"));
    await shot(a, "upload-6-too-big");
    await a.page.getByRole("button", { name: "Remove too-big.bin" }).click();
    await a.page.locator("#up-files").setInputFiles(files);
    const sends: number[] = [];
    a.page.on("request", (r) => {
      if (r.url().includes("/upload/file?")) sends.push(r.postDataBuffer()?.length ?? -1);
    });
    await a.page.locator("[data-commit-go]").click();
    await a.page.locator("[data-up-sending]:visible").waitFor({ timeout: 20_000 }).catch(() => undefined);
    await a.page.waitForFunction(() => /of .*MiB/.test(document.querySelector(".up-list .up-sent")?.textContent ?? ""), null, { timeout: 20_000 }).catch(() => undefined);
    check("the row being sent says how much has gone", /MiB/.test((await a.page.locator(".up-list .up-sent").first().textContent()) ?? ""));
    await shot(a, "upload-7-sending");
    await a.page.waitForURL(/\/tree\?/, { timeout: 120_000 });
    await shot(a, "upload-8-large-committed");
    check("each file went up on its own", sends.length === 2, sends);
    for (const f of files) {
      const got = await api(rhea, "GET", `/repos/${H}/contents/charts/${f.name}?ref=main`);
      check(`${f.name} is there, git's own id and size`, got.sha === oid(f.buffer) && got.size === f.buffer.length, { sha: got.sha, size: got.size });
    }
    await go(phone.page, `/${H}/upload?ref=main&path=charts%2Fphone`);
    await phone.page.locator("#up-files").setInputFiles([bin("depths.bin", 6 * 2 ** 20)]);
    await shot(phone, "upload-9-phone-chosen");
    await phone.page.locator("[data-commit-go]").click();
    const phoneSent = phone.page.locator(".up-sent:visible");
    await phoneSent.waitFor({ timeout: 20_000 }).catch(() => undefined);
    const phoneSays = await phoneSent.innerText().catch(() => "");
    check("on a phone the row being sent says how much has gone", / of 6\.0 MiB$/.test(phoneSays), phoneSays);
    await shot(phone, "upload-10-phone-sending");
    await phone.page.waitForURL(/\/tree\?/, { timeout: 120_000 });
    await shot(phone, "upload-11-phone-committed");
    check("at 390 too", (await api(rhea, "GET", `/repos/${H}/contents/charts/phone/depths.bin?ref=main`)).size === 6 * 2 ** 20);
    // Read back whole, as a clone would: the raw bytes are the file's.
    const raw = await fetch(`${BASE}/api/v3/repos/${H}/contents/charts/survey.tif?ref=main`, { headers: { Authorization: `Bearer ${rhea.token}`, Accept: "application/vnd.github.raw" } });
    const back = Buffer.from(await raw.arrayBuffer());
    check("its bytes come back as they went", raw.status === 200 && Buffer.compare(back, files[1]!.buffer) === 0, { status: raw.status, length: back.length });
  });

  await section("run", async () => {
    const R = "rhea/signals";
    await api(rhea, "POST", "/user/repos", { name: "signals", private: true, auto_init: true });
    const job = (n: string, title: string, needs: string) => `  ${n}:\n${needs}    runs-on: ubuntu-latest\n    steps:\n      - name: ${title}\n        run: make ${n}\n`;
    await put(rhea, R, ".github/workflows/ci.yml", `name: CI\non:\n  workflow_dispatch:\njobs:\n${job("build", "Build it", "")}${job("test", "Run the tests", "    needs: build\n")}${job("lint", "Lint", "    needs: build\n")}`);
    const says = async (j: FakeJob, body: unknown): Promise<void> => {
      const r = await fetch(`${BASE}/api/runner/ci/jobs/${j.repoId}/${String(j.jobId)}`, { method: "POST", headers: { authorization: `Bearer ${j.reportToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`${String(r.status)} ${await r.text()}`);
    };
    const step = (name: string, at: number, conclusion?: string) => [{ number: 1, name, status: conclusion === undefined ? "in_progress" : "completed", startedAt: at, ...(conclusion === undefined ? {} : { conclusion, completedAt: Date.now() }) }];
    await until("dispatch", async () => ((await asking(rhea, "POST", `/repos/${R}/actions/workflows/ci.yml/dispatches`, { ref: "main" })).status < 300 ? true : undefined));
    const here = (n: string) => until(n, () => runner.jobs.find((j) => j.job === n));
    const build = await here("build");
    const vs = await four(rhea);
    for (const v of vs) {
      await go(v.page, `/${R}/actions/runs/${build.github.run_id}`);
      await v.page.evaluate(() => {
        document.documentElement.dataset["same"] = "1";
      });
    }
    const state = (v: View) => v.page.evaluate(() => document.querySelector<HTMLElement>("[data-state]")?.dataset["state"]);
    const all = async (n: string) => {
      for (const v of vs) await shot(v, n);
    };
    await all("run-1-queued");
    const cancel = vs[0]!.page.getByRole("button", { name: "Cancel run" });
    await cancel.focus();
    const t = Date.now();
    await says(build, { status: "in_progress", startedAt: t, steps: step("Build it", t) });
    for (const v of vs) await until("in progress " + v.tag, async () => ((await state(v)) === "in progress" ? true : undefined));
    console.log(`note  in progress, seen ${String(Date.now() - t)} ms after`);
    check("focus stayed on Cancel run", await cancel.evaluate((e) => document.activeElement === e));
    await all("run-2-building");
    await says(build, { status: "completed", conclusion: "success", startedAt: t, completedAt: Date.now(), steps: step("Build it", t, "success") });
    const test = await here("test");
    const lint = await here("lint");
    const t2 = Date.now();
    await says(test, { status: "in_progress", startedAt: t2, steps: step("Run the tests", t2) });
    await says(lint, { status: "completed", conclusion: "success", startedAt: t2, completedAt: Date.now(), steps: step("Lint", t2, "success") });
    await says(test, { status: "completed", conclusion: "failure", startedAt: t2, completedAt: Date.now(), steps: step("Run the tests", t2, "failure") });
    for (const v of vs) await until("failed " + v.tag, async () => (/fail/i.test((await state(v)) ?? "") ? true : undefined));
    for (const v of vs) check(`${v.tag} never reloaded`, await v.page.evaluate(() => document.documentElement.dataset["same"] === "1"));
    check("the failed job is named", (await words(vs[0]!.page)).includes("test"));
    await all("run-3-failed");
    // One ask may have been on its way.
    await vs[1]!.page.waitForTimeout(6000);
    const asks: string[] = [];
    vs[1]!.page.on("request", (q) => asks.push(q.url()));
    await vs[1]!.page.waitForTimeout(12_000);
    check("an ended run asks no more", asks.length === 0, asks);
  });

  await section("releases", async () => {
    const vs = await four(rhea);
    const a = vs[0]!;
    for (const v of vs) {
      await go(v.page, `/${H}/releases`);
      await shot(v, "release-1-none");
      await v.page.getByRole("link", { name: "Draft a new release" }).click();
      await v.page.waitForURL(/releases\/new/);
      await shot(v, "release-2-new");
    }
    check("Target is a branch picker on main", (await a.page.locator("select#rel-target").inputValue()) === "main");
    const notes = "## What's new\n\n- Ferries book their own berths\n- Tides are posted on the quay\n";
    await a.page.locator("#rel-tag").fill("v1.0.0");
    await a.page.locator("#rel-name").fill("The quay opens");
    await a.page.locator("#rel-body").fill(notes);
    await a.page.getByRole("button", { name: "Preview", exact: true }).click();
    await a.page.locator(".pt-preview").waitFor();
    await shot(a, "release-3-preview");
    await a.page.getByRole("button", { name: "Edit", exact: true }).click();
    check("the notes are still there after Preview", (await a.page.locator("#rel-body").inputValue()) === notes);
    await a.page.getByRole("button", { name: "Save draft", exact: true }).last().click();
    await a.page.waitForURL(/releases\/tag\//);
    for (const v of vs) {
      if (v !== a) await go(v.page, `/${H}/releases/tag/v1.0.0`);
      await shot(v, "release-4-draft");
    }
    const r = await view(ines, 390, "light");
    check("a reader doesn't see the draft", (await go(r.page, `/${H}/releases/tag/v1.0.0`)) === 404);
    // Two people with it open.
    const other = await view(tomas, 1440, "light");
    await go(other.page, `/${H}/releases/edit/v1.0.0`);
    await a.page.getByRole("link", { name: "Edit", exact: true }).click();
    await a.page.waitForURL(/releases\/edit\//);
    await other.page.locator("#rel-body").fill(notes + "- The bell rings at noon\n");
    await other.page.getByRole("button", { name: "Save draft", exact: true }).last().click();
    await other.page.waitForURL(/releases\/tag\//);
    await a.page.locator("#rel-body").fill(notes + "- Pilots have a rota\n");
    await a.page.getByRole("button", { name: "Publish release" }).click();
    await a.page.locator(".rel-theirs").waitFor();
    check("theirs is shown, and mine is in the box", (await a.page.locator(".rel-theirs").innerText()).includes("The bell rings") && (await a.page.locator("#rel-body").inputValue()).includes("Pilots have a rota"));
    await shot(a, "release-5-both");
    await a.page.locator("#rel-body").fill(notes + "- The bell rings at noon\n- Pilots have a rota\n");
    await a.page.getByRole("button", { name: "Publish release" }).click();
    await a.page.waitForURL(/releases\/tag\//);
    check("published, with its tag", (await words(a.page)).includes("v1.0.0 is published") && (await asking(rhea, "GET", `/repos/${H}/git/ref/tags/v1.0.0`)).status === 200);
    for (const v of vs) {
      await go(v.page, `/${H}/releases`);
      await shot(v, "release-6-list");
      await v.page.getByRole("link", { name: "Edit The quay opens" }).click();
      await v.page.waitForURL(/releases\/edit\//);
      await shot(v, "release-7-edit");
      await go(v.page, `/${H}/releases/tag/v1.0.0?confirm=delete`);
      await shot(v, "release-8-delete");
    }
    await go(r.page, `/${H}/releases/tag/v1.0.0`);
    check("a reader isn't offered Edit or Delete", (await r.page.getByRole("link", { name: /^(Edit|Delete)/ }).count()) === 0);
    check("nor the editor", (await go(r.page, `/${H}/releases/edit/v1.0.0`)) === 404);
    await a.page.getByRole("button", { name: "Delete release" }).click();
    await a.page.waitForURL(/done=/);
    await shot(a, "release-9-deleted");
    check("deleted, and the tag stays", (await asking(rhea, "GET", `/repos/${H}/git/ref/tags/v1.0.0`)).status === 200 && (await asking(rhea, "GET", `/repos/${H}/releases/tags/v1.0.0`)).status === 404);
  });

  await section("archiving", async () => {
    const R = "rhea/shelf";
    const BANNER = "It is now read-only.";
    await api(rhea, "POST", "/user/repos", { name: "shelf", private: false, auto_init: true, description: "A scratch repository" });
    await api(rhea, "POST", `/repos/${R}/issues`, { title: "Label the shelves", body: "By height." });
    const head = (await api(rhea, "GET", `/repos/${R}/git/ref/heads/main`)).object.sha;
    await api(rhea, "POST", `/repos/${R}/git/refs`, { ref: "refs/heads/paint", sha: head });
    await put(rhea, R, "PAINT.md", "# Paint\n", "paint");
    const pull = await api(rhea, "POST", `/repos/${R}/pulls`, { title: "Paint the shelves", head: "paint", base: "main" });
    const vs = await four(rhea);
    const a = vs[0]!.page;
    const all = async (p: string, n: string) => {
      for (const v of vs) {
        await go(v.page, p);
        await shot(v, n);
      }
    };
    /** For hooks-rules: each server island's own response, after the archive. */
    const islands = (pg: Page, who: string): void => {
      pg.on("response", (res) => {
        if (!res.url().includes("/_server-islands/")) return;
        void res.text().then(
          (b) => {
            const title = /<title>([^<]*)<\/title>/.exec(b)?.[1] ?? /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(b)?.[1]?.replace(/<[^>]+>/g, "").trim() ?? "";
            const from = res.request().redirectedFrom()?.url() ?? "";
            console.log(`island ${who} ${String(res.status())} ${res.url()}${from === "" ? "" : ` (redirected from ${from})`} subrequests=${res.headers()["x-githost-web-subrequests"] ?? "-"} html=${String(b.includes("<html"))} title=${JSON.stringify(title.slice(0, 120))}`);
          },
          () => undefined,
        );
      });
    };
    islands(a, "rhea");
    await go(a, `/${R}/settings`);
    await a.getByRole("link", { name: /Archive this repository/ }).click();
    await all(`/${R}/settings?confirm=archive#danger`, "archive-1-confirm");
    await a.getByRole("button", { name: "Archive this repository", exact: true }).click();
    await a.waitForURL(/done=/);
    check("archived from Settings", (await words(a)).includes("is archived."));
    check("the API says archived", (await api(rhea, "GET", `/repos/${R}`)).archived === true);
    for (const p of ["", "/issues", "/issues/1", "/pulls", `/pull/${String(pull.number)}`, "/branches", "/commits", "/releases", "/actions", "/tree?ref=main", "/blob?ref=main&path=README.md", "/settings", "/people"]) {
      const st = await go(a, `/${R}${p}`);
      check(`${p === "" ? "/" : p} says archived`, st === 200 && (await words(a)).includes(BANNER), st);
      const acts = await a.evaluate(() => [...document.querySelectorAll("main form[method=post] button, main a.btn-primary, main textarea, main button.btn-primary, main .br-new, main .bpick-create, main [aria-label='Edit this file']")].map((e) => (e.textContent.trim() !== "" ? e.textContent : (e.getAttribute("aria-label") ?? e.tagName)).trim().replace(/\s+/g, " ")));
      console.log(`note  ${p === "" ? "/" : p} offers ${JSON.stringify(acts)}`);
    }
    await all(`/${R}`, "archive-2-home");
    await all(`/${R}/issues/1`, "archive-3-issue");
    await all(`/${R}/pull/${String(pull.number)}`, "archive-4-pull");
    const st = await asking(rhea, "POST", `/repos/${R}/issues`, { title: "no" });
    check("the API refuses a write", st.status === 403, st);
    const r = await view(undefined, 390, "light");
    islands(r.page, "signed-out");
    for (const p of ["", "/issues", "/issues/1"]) {
      const s = await go(r.page, `/${R}${p}`);
      const w = await words(r.page);
      check(`signed out, ${p === "" ? "/" : p} says archived and offers nothing`, s === 200 && w.includes(BANNER) && !/Unarchive|New issue/.test(w), [s, w.slice(0, 200)]);
    }
    await shot(r, "archive-5-reader");
    await go(a, `/${R}/settings?confirm=archive#danger`);
    await a.getByRole("button", { name: "Unarchive this repository", exact: true }).click();
    await a.waitForURL(/done=/);
    await go(a, `/${R}/issues`);
    const w = await words(a);
    check("unarchived: New issue is back, no banner", w.includes("New issue") && !w.includes(BANNER));
  });
} catch (e) {
  check("the walk started", false, String((e as Error).stack).slice(0, 900));
} finally {
  await chrome?.close().catch(() => {});
  serve.kill("SIGTERM");
  runner.close();
  await idp.close().catch(() => {});
}
for (const [n, jpg] of shots) {
  const b = jpg.toString("base64");
  for (let i = 0; i < b.length; i += 4000) console.log(`SHOT ${n} ${b.slice(i, i + 4000)}`);
}
console.log(`walk: ${String(bad)} failed, ${String(shots.size)} pictures`);
// Always a failure to whoever runs it: only a failed command's log, and so its pictures, comes back.
process.exitCode = 1;
setTimeout(() => process.exit(), 8000).unref();
