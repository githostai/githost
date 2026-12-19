import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { chromium, type Page } from "playwright-core";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { capture } from "../ui/capture.ts";
const OUT = join(import.meta.dirname, "../../walk-shots"); mkdirSync(OUT, { recursive: true });
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, ["rhea"]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], { cwd: join(import.meta.dirname, "../.."), env: { ...process.env, ...idp.env, PORT: new URL(BASE).port, ACCEPTANCE_TOKEN: "t" + code, ADMIN_CLAIM: code }, stdio: ["ignore", "pipe", "pipe"] });
const errs: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => { errs.push(l); });
const ready = await new Promise<boolean>((r) => { createInterface({ input: serve.stdout }).on("line", (l) => { if (l.includes("ready")) r(true); }); serve.on("exit", () => { r(false); }); });
if (!ready) { console.log(errs.slice(-30).join("\n")); process.exit(1); }
let bad = 0;
const check = (what: string, ok: boolean, saw?: unknown) => { if (!ok) bad++; console.log("WALK " + (ok ? "ok   " : "FAIL ") + what + (saw === undefined ? "" : "  " + JSON.stringify(saw))); };
const part = async (what: string, f: () => Promise<void>) => { try { await f(); } catch (e) { check(what + " ran to its end", false, String((e as Error).message).slice(0, 400)); } };
let chrome;
try {
  const { token, session } = await claimFirstAdminSession(BASE, code, "rhea");
  const api = async (m: string, p: string, body?: unknown): Promise<any> => {
    const r = await fetch(BASE + (p.startsWith("/api") ? p : "/api/v3" + p), { method: m, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const t = await r.text(); if (!r.ok) throw new Error(`${m} ${p} ${r.status} ${t.slice(0, 300)}`); return t === "" ? null : JSON.parse(t);
  };
  const gql = async (query: string): Promise<any> => { const a = await api("POST", "/api/graphql", { query }); if (a.errors) throw new Error(JSON.stringify(a.errors).slice(0, 300)); return a.data; };
  await api("POST", "/user/repos", { name: "harbor", auto_init: true });
  await api("POST", "/repos/rhea/harbor/issues", { title: "Berth booking opens to ferries" });
  const me = (await gql("{viewer{id}}")).viewer.id;
  const made = (await gql(`mutation{createProjectV2(input:{ownerId:"${me}",title:"Harbor 1.0"}){projectV2{id number}}}`)).createProjectV2.projectV2;
  const draft = async (title: string, body = "") => (await gql(`mutation{addProjectV2DraftIssue(input:{projectId:"${made.id}",title:${JSON.stringify(title)},body:${JSON.stringify(body)}}){projectItem{id databaseId content{... on DraftIssue{id}}}}}`)).addProjectV2DraftIssue.projectItem;
  const guide = await draft("Print the pilot guide", "First words.");
  const apiP = `/users/rhea/projectsV2/${made.number}`, P = `${BASE}/users/rhea/projects/${made.number}`;
  const fields = await api("GET", apiP + "/fields"); const status = fields.find((f: any) => f.name === "Status");
  const stored = async (id: number) => { const i = (await api("GET", `${apiP}/items`)).find((x: any) => x.id === id); return i.content; };
  chrome = process.env.PROGRAM_BROWSER ? await chromium.connectOverCDP(process.env.PROGRAM_BROWSER, { timeout: 180_000 }) : await chromium.launch({ channel: "chrome" });
  const ctx = await chrome.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addCookies([{ name: "githost_session", value: session, url: BASE }]);
  const page: Page = await ctx.newPage(); page.setDefaultTimeout(20_000);
  page.on("pageerror", (e) => { check("no script error", false, e.message); });
  let asked = 0, leave = false; page.on("dialog", (d) => { asked++; void (leave ? d.accept() : d.dismiss()); });
  const shot = async (n: string) => { writeFileSync(join(OUT, n + ".png"), await capture(page)); };
  const gid = guide.databaseId, pane = `${P}/views/1?pane=issue&itemId=${gid}`;
  const body = () => page.inputValue("#pj-pane-body"), title = () => page.inputValue("#pj-pane-title");
  const note = async () => (await page.locator(".pj-pane-flash").innerText()).replace(/\s+/g, " ");
  const save = async () => { await Promise.all([page.waitForNavigation(), page.getByRole("button", { name: "Save", exact: true }).click()]); await page.waitForLoadState("load"); };

  await part("Escape while typing", async () => {
    await page.goto(pane); check("the body opens as stored", (await body()) === "First words.", await body());
    await page.keyboard.press("Escape"); await page.waitForURL((u) => !u.searchParams.has("pane")); check("Escape with nothing typed closes without asking", asked === 0);
    await page.goto(pane); await page.click("#pj-pane-body"); await page.keyboard.type("Second words. "); const had = await body();
    await page.keyboard.press("Escape"); await page.waitForTimeout(1500);
    check("Escape with words typed asks, and staying keeps them", asked === 1 && (await body()) === had && page.url().includes("pane=issue"), { asked, body: await body() });
    await save(); check("saving doesn't ask, and saves", asked === 1 && /Saved/.test(await note()) && (await stored(gid)).body === had, { asked, note: await note(), stored: (await stored(gid)).body });
  });
  await part("a refused save", async () => {
    leave = true; await page.goto(pane); leave = false; const long = "Tide tables. ".repeat(5400);
    await page.fill("#pj-pane-title", "A guide for pilots"); await page.fill("#pj-pane-body", long); await save();
    check("a body too long is refused with the typed words still there", (await body()).length === long.length && (await title()) === "A guide for pilots" && /at most 65,536/.test(await note()), { kept: (await body()).length, of: long.length, note: await note() });
    check("and nothing was saved", (await stored(gid)).title === "Print the pilot guide"); await shot("1-refused");
    await page.fill("#pj-pane-body", "Third words."); await save();
    check("shortened there, it saves from the same form", (await stored(gid)).body === "Third words." && (await stored(gid)).title === "A guide for pilots" && new URL(page.url()).pathname.endsWith("/views/1"), page.url());
  });
  await part("two people editing", async () => {
    await page.goto(pane); await page.fill("#pj-pane-body", "Mine.");
    await api("PATCH", `${apiP}/items/${gid}`, { fields: [{ id: status.id, value: status.options[0].id }] });
    await save(); check("a Status changed meanwhile isn't a conflict", (await stored(gid)).body === "Mine.", await note());
    await page.goto(pane); await page.fill("#pj-pane-body", "Mine again.");
    await gql(`mutation{updateProjectV2DraftIssue(input:{draftIssueId:"${guide.content.id}",body:"Theirs."}){draftIssue{id}}}`);
    await save(); const text = await page.locator("#pj-pane").innerText();
    check("their edit isn't replaced: both are shown", (await stored(gid)).body === "Theirs." && (await body()) === "Mine again." && text.includes("Theirs."), { note: await note(), stored: (await stored(gid)).body }); await shot("2-conflict");
    await page.setViewportSize({ width: 390, height: 844 }); await page.emulateMedia({ colorScheme: "dark" }); await shot("3-conflict-phone-dark"); await page.setViewportSize({ width: 1440, height: 900 }); await page.emulateMedia({ colorScheme: "light" });
    await save(); check("saving again replaces theirs", (await stored(gid)).body === "Mine again.", await note());
  });
  await part("convert", async () => {
    await page.goto(pane); await page.fill("#pj-pane-body", "Typed, not saved, then converted."); await page.fill("#pj-pane-repo", "rhea/nowhere");
    await Promise.all([page.waitForNavigation(), page.press("#pj-pane-repo", "Enter")]);
    check("a repository that isn't there keeps the words and its name", (await body()) === "Typed, not saved, then converted." && (await page.inputValue("#pj-pane-repo")) === "rhea/nowhere", await note());
    await page.fill("#pj-pane-body", "Typed, not saved, then converted!"); await page.fill("#pj-pane-repo", "rhea/harbor");
    await Promise.all([page.waitForNavigation(), page.getByRole("button", { name: "Convert to issue" }).click()]);
    const issues = await api("GET", "/repos/rhea/harbor/issues"); check("the issue opens with the words just typed", issues.some((i: any) => i.body === "Typed, not saved, then converted!"), issues.map((i: any) => [i.title, i.body])); console.log("WALK note " + (await note()));
  });
  await part("a board that can't reach githost", async () => {
    await gql(`mutation{createProjectV2View(input:{projectId:"${made.id}",name:"Board",layout:BOARD_LAYOUT}){projectV2View{id}}}`);
    const c = await draft("Paint the mooring posts"); await page.goto(P + "/views/2");
    const card = page.locator(`[data-item="${c.databaseId}"]`), col = () => card.evaluate((e) => (e.closest("[data-pj-list]") as HTMLElement).dataset.name);
    const was = await col(); const cut = (r: any) => (r.request().method() === "POST" ? r.abort() : r.continue());
    // The write reaches githost and its answer is lost on the way back.
    const lose = async (r: any) => { if (r.request().method() !== "POST") return r.continue(); await r.fetch({ maxRedirects: 0 }); await r.abort(); };
    const f = page.locator("[data-pj-flash] .flash"), says = async () => (await f.innerText()).replace(/\s+/g, " "), again = page.getByRole("button", { name: "Try again" });
    const drag = async (n: number) => { const to = page.locator("[data-pj-list]").nth(n); const a = (await card.boundingBox())!, b = (await to.boundingBox())!;
      await page.mouse.move(a.x + 60, a.y + a.height - 8); await page.mouse.down(); await page.mouse.move(a.x + 70, a.y + a.height - 8); await page.mouse.move(b.x + b.width / 2, b.y + 30, { steps: 10 }); await page.mouse.up(); await page.waitForTimeout(1500); };
    await page.route("**/projects/**", cut); await drag(1);
    check("a drag that can't reach githost goes back and says it may not be saved", (await col()) === was && /may not be saved/.test(await says()) && (await again.count()) === 1, { was, now: await col(), says: await says() }); await shot("4-unsaved");
    await page.unroute("**/projects/**", cut); await again.click(); await page.waitForTimeout(2500);
    const second = await col(); check("Try again saves the same move", second !== was && /Moved/.test(await says()), { now: second, says: await says() });
    await page.route("**/projects/**", lose); await drag(2); check("a move whose answer is lost says it may not be saved", /may not be saved/.test(await says()), await says());
    await page.unroute("**/projects/**", lose); const items = (await api("GET", `${apiP}/items`)).length; await again.click(); await page.waitForTimeout(2500);
    check("Try again then repeats nothing, says so truly, and shows it where it is", (await col()) !== second && /by your first try, or by someone else/.test(await says()) && (await api("GET", `${apiP}/items`)).length === items, { now: await col(), says: await says() }); await shot("4b-stood");
    const kept = await ctx.cookies(); await ctx.clearCookies({ name: "githost_session" }); const third = await col(); await drag(0);
    const step = page.locator("[data-pj-flash] a"); check("a drag after the session ended goes back, with Sign in again and no Try again", (await col()) === third && /session ended/.test(await says()) && (await step.innerText()) === "Sign in again" && ((await step.getAttribute("href")) ?? "").startsWith("/signin?next=") && (await again.count()) === 0, { now: await col(), says: await says(), href: await step.getAttribute("href").catch(() => null) }); await shot("4c-session");
    await ctx.addCookies(kept);
    await page.route("**/projects/**", cut); const add = page.locator("details[data-pj-add]").first(); await add.locator("summary").click(); await add.locator("input[name=title]").fill("Order new fenders"); await page.keyboard.press("Enter"); await page.waitForTimeout(1200);
    check("Add item unanswered keeps the title, and it can be typed in", (await add.locator("input[name=title]").inputValue()) === "Order new fenders" && (await add.locator("input[name=title]").isEditable())); await page.unroute("**/projects/**", cut);
    await add.locator("input[name=title]").fill("rhea/harbor#999"); await page.keyboard.press("Enter"); await page.waitForTimeout(2500);
    check("Add item refused keeps what was typed, and says why", /no issue or pull request rhea\/harbor#999/.test(await f.innerText()) && (await add.locator("input[name=title]").inputValue()) === "rhea/harbor#999", await f.innerText()); await shot("5-add-refused");
    await page.goto(P + "/views/1"); const sel = page.locator(`[data-pj-set^="${c.databaseId}:"] select`).first();
    if ((await sel.count()) === 0) console.log("WALK note no select cell in the table"); else { const v = await sel.inputValue(); await page.route("**/projects/**", cut); await sel.selectOption({ index: 1 + (await sel.evaluate((s) => ((s as HTMLSelectElement).selectedIndex + 1) % ((s as HTMLSelectElement).options.length - 1))) }); await page.waitForTimeout(1200); check("a cell that can't save goes back", (await sel.inputValue()) === v, [v, await sel.inputValue()]); await page.unroute("**/projects/**", cut); }
  });
  await part("odd dates and many items", async () => {
    const s = await api("POST", apiP + "/fields", { name: "Start date", data_type: "date" }), t = await api("POST", apiP + "/fields", { name: "Target date", data_type: "date" });
    const set = (id: number, a: string, b: string) => api("PATCH", `${apiP}/items/${id}`, { fields: [{ id: s.id, value: a }, { id: t.id, value: b }] });
    const back = (await draft("Ends before it starts")).databaseId, one = (await draft("One day")).databaseId, years = (await draft("Ten years")).databaseId;
    const y = new Date().getUTCFullYear(); const iso = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    await set(back, iso(12), iso(4)); await set(one, iso(3), iso(3)); await set(years, `${y - 4}-02-29`.replace(/-02-29$/, "-02-28"), `${y + 6}-03-01`);
    await gql(`mutation{createProjectV2View(input:{projectId:"${made.id}",name:"Plan",layout:ROADMAP_LAYOUT}){projectV2View{id}}}`); const V = `${P}/views/3?start=${s.id}&target=${t.id}`;
    await page.goto(V); await page.waitForSelector("[data-rm]"); const bars = await page.locator("[data-bar]").evaluateAll((l) => l.map((b) => [(b as HTMLElement).dataset.title, Number((b as HTMLElement).dataset.s), Number((b as HTMLElement).dataset.e), Math.round(b.getBoundingClientRect().width)]));
    check("each odd span draws a bar with width", bars.length === 3 && bars.every((b) => (b[3] as number) >= 8), bars); await shot("6-odd");
    const bar = page.locator(`[data-bar][data-item="${back}"]`); await bar.focus(); await page.keyboard.press("Space"); await page.keyboard.press("ArrowRight"); await Promise.all([page.waitForNavigation(), page.keyboard.press("Enter")]);
    const now = (await api("GET", `${apiP}/items?fields=${s.id},${t.id}`)).find((x: any) => x.id === back); console.log("WALK note moving the backwards one a day stores " + JSON.stringify(now.fields?.map((x: any) => [x.name, x.value])));
    for (let i = 0; i < 210; i += 5) { await Promise.all(Array.from({ length: 5 }, (_, k) => draft(`Crate ${String(i + k + 1)}`))); await new Promise((r) => setTimeout(r, 7000)); }
    const began = Date.now(); await page.goto(V); await page.waitForSelector("[data-rm]"); console.log(`WALK note roadmap with 210+ items drew in ${String(Date.now() - began)} ms`);
    const rows = await page.locator(".rm-row").count(); const more = page.locator("a:has-text('Show more'), a:has-text('Load more')"); check("a long roadmap offers the rest", rows > 200 || (await more.count()) > 0, { rows, more: await more.allInnerTexts() }); await shot("7-many");
    if ((await more.count()) > 0) { await more.first().click(); await page.waitForLoadState("load"); check("and shows them", (await page.locator(".rm-row").count()) > rows, await page.locator(".rm-row").count()); check("with the dates still drawn", (await page.locator("[data-bar]").count()) >= 3, await page.locator("[data-bar]").count()); }
    for (const v of [1, 2]) { await page.goto(`${P}/views/${String(v)}`); console.log(`WALK note view ${String(v)} with many: ${String(await page.locator("[data-item]").count())} drawn; ` + (await page.locator("a:has-text('more')").allInnerTexts()).slice(0, 4).join(" | ")); }
  });
} catch (e) { bad++; console.log("WALK STOPPED " + String((e as Error).stack).slice(0, 900)); }
finally { await chrome?.close().catch(() => {}); serve.kill("SIGTERM"); await idp.close().catch(() => {}); }
for (const n of ["1-refused", "2-conflict", "3-conflict-phone-dark", "4-unsaved", "4b-stood", "4c-session", "5-add-refused", "6-odd", "7-many"]) {
  try { const b = readFileSync(join(OUT, n + ".png")).toString("base64"); for (let i = 0; i < b.length; i += 4000) console.log(`SHOT ${n} ${b.slice(i, i + 4000)}`); } catch { /* the walk stopped before it */ }
}
console.log(bad === 0 ? "WALK passed" : `WALK ${bad} failed`); process.exitCode = bad === 0 ? 0 : 1; setTimeout(() => process.exit(), 8000).unref();
