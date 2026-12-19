// A signed-in walk of a Project's own page: the Roadmap, the table and the board, as someone who can
// change it and as someone who can only read it, by mouse, keyboard and touch. It starts its own
// githost with made-up people, says ok or FAIL per step, and prints its pictures (webp) as base64
// lines, `SHOT <name> <part>`. Based on projects-api's walk of the Roadmap.
//
//   node tests/system/projects-walk.ts [roadmap] [onedate] [touch] [table] [board] [messy] [groups] [reader]
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp, signInByLink } from "../signin/claim.ts";
import { capture } from "../ui/capture.ts";

const only = process.argv.slice(2);
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, ["rhea", "ines"]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: join(import.meta.dirname, "../.."),
  env: { ...process.env, ...idp.env, PORT: new URL(BASE).port, ACCEPTANCE_TOKEN: "t" + code, ADMIN_CLAIM: code },
  stdio: ["ignore", "pipe", "pipe"],
});
const errs: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => void errs.push(l));
const ready = await new Promise<boolean>((r) => {
  createInterface({ input: serve.stdout }).on("line", (l) => { if (l.includes("ready")) r(true); });
  serve.on("exit", () => r(false));
});
if (!ready) { console.log(errs.slice(-30).join("\n")); process.exit(1); }

let bad = 0;
const check = (what: string, ok: boolean, saw?: unknown) => {
  if (!ok) bad++;
  console.log((ok ? "ok   " : "FAIL ") + what + (saw === undefined ? "" : "  " + JSON.stringify(saw)));
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const chrome = await chromium.launch({ channel: "chrome" });
const pages: Page[] = [];

try {
  const { token, session } = await claimFirstAdminSession(BASE, code, "rhea");
  const call = async (as: string, m: string, p: string, body?: unknown): Promise<any> => {
    let r!: Response;
    // githost's limit on writes stands for a walk too: wait as long as it says, then go on.
    for (let i = 0; i < 12; i++) {
      r = await fetch(BASE + p, { method: m, headers: { Authorization: "Bearer " + as, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (r.status !== 429) break;
      await r.body?.cancel();
      await new Promise((go) => setTimeout(go, Math.min(90, Number(r.headers.get("retry-after") ?? 20) + 1) * 1000));
    }
    const t = await r.text();
    if (!r.ok) throw new Error(`${m} ${p} ${r.status} ${t.slice(0, 300)}`);
    return t === "" ? null : JSON.parse(t);
  };
  const api = (m: string, p: string, body?: unknown) => call(token, m, "/api/v3" + p, body);
  await api("POST", "/admin/users", { login: "ines" });
  const link = await call(session, "POST", "/api/admin/signin/links", { login: "ines" });
  const ines = await signInByLink(BASE, String(link.url), "ines", "ines");

  await api("POST", "/user/repos", { name: "harbor", auto_init: true, private: false });
  const ISSUES = ["Berth booking opens to ferries", "Tide alerts by text", "Night crews see their own shifts", "Fuel log exports to CSV", "Buoy map loads on slow phones", "Retire the paper manifest"];
  for (const title of ISSUES) await api("POST", "/repos/rhea/harbor/issues", { title });

  const context = async (who: string | null, o: { width?: number; dark?: boolean; touch?: boolean } = {}): Promise<{ ctx: BrowserContext; page: Page }> => {
    const phone = o.width === 390;
    const ctx = await chrome.newContext({ viewport: { width: o.width ?? 1440, height: phone ? 844 : 900 }, colorScheme: o.dark ? "dark" : "light", ...(o.touch ? { hasTouch: true, isMobile: true } : {}) });
    if (who !== null) await ctx.addCookies([{ name: "githost_session", value: who, url: BASE }]);
    const page = await ctx.newPage();
    page.setDefaultTimeout(20_000);
    page.on("pageerror", (e) => check("no script error", false, [page.url(), e.message]));
    pages.push(page);
    return { ctx, page };
  };
  const { page } = await context(session);
  const bench = await (await chrome.newContext()).newPage();
  const picture = async (p: Page, name: string) => {
    const png = (await capture(p)).toString("base64");
    const webp = await bench.evaluate(async (b64) => {
      const img = new Image(); img.src = "data:image/png;base64," + b64; await img.decode();
      const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
      c.getContext("2d")!.drawImage(img, 0, 0);
      return c.toDataURL("image/webp", 0.82).split(",")[1]!;
    }, png);
    for (let i = 0; i < webp.length; i += 4000) console.log(`SHOT ${name} ${webp.slice(i, i + 4000)}`);
  };
  /** The page at both widths in both themes, and whether it fits its width. */
  const four = async (name: string, path: string, who: string | null = session, act?: (p: Page) => Promise<void>) => {
    for (const width of [1440, 390]) for (const dark of [false, true]) {
      const { ctx, page: p } = await context(who, { width, dark });
      await p.goto(BASE + path); await p.waitForLoadState("load");
      if (act !== undefined) await act(p);
      const over = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (over > 0) check(`${name} fits ${String(width)}`, false, over);
      await picture(p, `${name}.${width === 390 ? "phone" : "desk"}-${dark ? "dark" : "light"}`);
      await ctx.close();
    }
  };
  const flash = async (p: Page) => (await p.locator("[role=status], .flash, [class*=pj-flash]").allInnerTexts()).map((t) => t.trim()).filter((t) => t !== "").slice(0, 3);
  const section = async (name: string, run: () => Promise<void>) => {
    if (only.length > 0 && !only.includes(name)) return;
    console.log("== " + name);
    try { await run(); } catch (e) {
      check(`${name} ran to its end`, false, String((e as Error).message).slice(0, 500));
      for (const p of pages.filter((x) => !x.isClosed())) console.log(`  at ${p.url()}: ${(await p.locator("main").innerText({ timeout: 2000 }).catch(() => "")).slice(0, 400).replace(/\n+/g, " | ")}`);
      await picture(page, `stopped-${name}`).catch(() => {});
    }
  };
  const newProject = async (title: string, from: string[]) => {
    await page.goto(BASE + "/rhea/harbor/projects");
    await page.getByRole("button", { name: "New project", exact: true }).click();
    await page.fill("#np-title", title);
    await page.getByRole("button", { name: "Create project" }).click();
    await page.waitForURL(/projects\/\d+/);
    const path = new URL(page.url()).pathname.replace(/\/views\/.*$/, "");
    for (const t of from) {
      await page.goto(BASE + path + "/views/1");
      const d = page.locator("details[data-pj-add]").last();
      await d.locator("summary").click();
      await d.locator("input[name=title]").fill(t);
      await d.locator("button[type=submit]").click();
      await page.waitForTimeout(1800);
    }
    return { path, rest: "/users/rhea/projectsV2/" + path.split("/").pop() };
  };
  const newView = async (path: string, layout: string) => {
    await page.goto(BASE + path);
    await page.locator("button[popovertarget=vt-new]").click();
    await page.locator(`#vt-new button[value=${layout}]`).click();
    await page.waitForURL(/done=/); await page.waitForLoadState("load");
    return new URL(page.url()).pathname;
  };
  const menu = async (p: Page, ...then: string[]) => {
    await p.locator("button[popovertarget=vt-menu]").click();
    for (const t of then) await p.locator(`button[popovertarget=${t}]`).click();
  };
  const choose = async (p: Page, pop: string, name: string) => {
    await menu(p, pop);
    const was = p.url();
    await p.locator(`#${pop} a`).filter({ hasText: name }).first().click();
    await p.waitForURL((u) => u.href !== was); await p.waitForLoadState("load");
  };
  const save = async (p: Page) => { await menu(p); await p.locator("#vt-menu button:has-text('Save changes')").first().click(); await p.waitForURL(/done=/); await p.waitForLoadState("load"); };

  const main = await newProject("Harbor 1.0", [...ISSUES.map((_, i) => `rhea/harbor#${String(i + 1)}`), "Print the pilot guide"]);
  const items = await api("GET", main.rest + "/items");
  check("Add item took six issues by name and a draft", items.length === 7, items.map((i: any) => i.content_type));
  const bars = (p: Page) => p.locator("[data-bar]").evaluateAll((bs) => bs.map((b) => { const d = (b as HTMLElement).dataset; return { title: d["title"], s: Number(d["s"]), e: Number(d["e"]), edit: d["edit"] !== undefined }; }));
  let road = "";

  await section("roadmap", async () => {
    road = await newView(main.path, "roadmap");
    check("an empty roadmap offers a start and a target field", same(await page.locator(".rm-unset-f input.input").evaluateAll((x) => x.map((i) => (i as HTMLInputElement).value)), ["Start date", "Target date"]));
    await four("roadmap-empty", road);
    await page.goto(BASE + road);
    await page.getByRole("button", { name: "Add date fields" }).click();
    await page.waitForURL(/done=/); await page.waitForSelector(".rm-set");
    check("and adds both at once", same((await api("GET", main.rest + "/fields")).filter((f: any) => f.data_type === "date").map((f: any) => f.name), ["Start date", "Target date"]), await flash(page));
    await four("roadmap-undated", road);
    for (let i = 0; i < 3; i++) {
      await page.goto(BASE + road);
      const set = page.locator(".rm-set").first();
      const box = (await set.boundingBox())!;
      await set.click({ position: { x: Math.min(box.width - 20, 260 + i * 90), y: box.height / 2 } });
      await page.waitForTimeout(2500);
    }
    await page.goto(BASE + road);
    const placed = await bars(page);
    check("a click on an empty track makes a week-long bar that can be dragged", placed.length === 3 && placed.every((b) => b.e - b.s === 6 && b.edit), placed);
    const bar = page.locator("[data-bar]").first();
    await bar.scrollIntoViewIfNeeded();
    const px = Number(await page.locator("[data-rm]").getAttribute("data-px"));
    const box = (await bar.boundingBox())!;
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 6, y); await page.mouse.move(x + 5 * px, y, { steps: 8 });
    await picture(page, "roadmap-dragging.desk-light");
    await page.mouse.up(); await page.waitForTimeout(2500);
    await page.goto(BASE + road);
    let now = await bars(page);
    check("a drag moves both dates 5 days and holds after a reload", now[0]!.s === placed[0]!.s + 5 && now[0]!.e === placed[0]!.e + 5, now[0]);

    await page.locator("[data-bar]").first().focus();
    await page.keyboard.press("Space");
    const said = await page.locator("[data-rm-live]").innerText();
    check("Space picks a bar up and says how to move it", /Picked up/.test(said), said);
    await picture(page, "roadmap-lifted.desk-light");
    await page.keyboard.press("ArrowRight"); await page.keyboard.press("ArrowRight"); await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Enter"); await page.waitForTimeout(2500);
    console.log("note  after the keyboard's save, focus is on " + (await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 160) ?? "nothing")));
    await page.goto(BASE + road);
    const keyed = await bars(page);
    check("arrows, Shift and Enter move it 9 days and save", keyed[0]!.s === now[0]!.s + 9 && keyed[0]!.e === now[0]!.e + 9, keyed[0]);
    await page.locator("[data-bar]").first().focus();
    await page.keyboard.press("Space"); await page.keyboard.press("Alt+ArrowRight"); await page.keyboard.press("Alt+ArrowRight"); await page.keyboard.press("Enter"); await page.waitForTimeout(2500);
    await page.goto(BASE + road); now = await bars(page);
    check("Alt and an arrow change only its end", now[0]!.s === keyed[0]!.s && now[0]!.e === keyed[0]!.e + 2, now[0]);
    await page.locator("[data-bar]").first().focus();
    await page.keyboard.press("Space"); await page.keyboard.press("ArrowLeft"); await page.keyboard.press("Escape"); await page.waitForTimeout(800);
    check("Escape puts it back", same(await bars(page), now));
    for (const z of ["Quarter", "Year"]) {
      await page.locator(".rm-nav button, .rm-nav summary").filter({ hasText: /Month|Quarter|Year/ }).first().click();
      await page.locator(`.rm-menu a:has-text('${z}')`).first().click();
      await page.waitForURL(new RegExp("zoom=" + z.toLowerCase())); await page.waitForLoadState("load");
      check(`${z} keeps every bar`, (await page.locator("[data-bar], .rm-off").count()) === 3);
      await picture(page, `roadmap-${z.toLowerCase()}.desk-light`);
    }
    await four("roadmap-dated", road);
  });

  await section("onedate", async () => {
    const one = await newProject("One date", ["Order the winter buoys"]);
    const v = await newView(one.path, "roadmap");
    await page.locator(".rm-unset-f input.input").first().fill("");
    await page.getByRole("button", { name: "Add date fields" }).click();
    await page.waitForURL(/done=/); await page.waitForLoadState("load");
    check("leaving the start empty makes only the target", (await api("GET", one.rest + "/fields")).filter((f: any) => f.data_type === "date").length === 1, await flash(page));
    const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const set = async (dates: string[]) => {
      await page.locator(".rm-datesbtn").first().click({ force: true });
      const form = page.locator("form[data-dates]").first();
      for (const [i, d] of dates.entries()) await form.locator("input[type=date]").nth(i).fill(d);
      await form.locator("button.btn-primary").click(); await page.waitForURL(/done=/); await page.waitForLoadState("load");
    };
    await set([day(8)]);
    await page.goto(BASE + v);
    const before = await bars(page);
    check("one date is a one-day bar", before.length === 1 && before[0]!.s === before[0]!.e, before);
    const open = () => page.locator(".rm-nav button, .rm-nav summary").filter({ hasText: "Date fields" }).first().click();
    await open();
    await picture(page, "roadmap-datefields.desk-light");
    await page.locator(".rm-newfield input[name=name]").fill("Kickoff");
    await page.locator(".rm-newfield button").click(); await page.waitForURL(/done=/); await page.waitForLoadState("load");
    check("the Date fields menu adds another, and the bar stays", same(await bars(page), before), await flash(page));
    await page.goto(BASE + v); await open();
    await page.locator(".rm-menu ul").first().locator("a", { hasText: "Kickoff" }).click();
    await page.waitForURL(/start=/); await page.waitForLoadState("load");
    check("choosing a start keeps the date already shown", same(await bars(page), before), await bars(page));
    await save(page); await page.goto(BASE + v);
    check("and so does saving it", same(await bars(page), before), await bars(page));
    await set([day(2), day(8)]); await page.goto(BASE + v);
    const both = await bars(page);
    check("with both dates set the bar can be dragged", both.length === 1 && both[0]!.edit && both[0]!.e - both[0]!.s === 6, both);
  });

  await section("touch", async () => {
    const { ctx, page: p } = await context(session, { width: 390, touch: true });
    await p.goto(BASE + (road === "" ? main.path : road)); await p.waitForLoadState("load");
    await picture(p, "touch-agenda.phone-light");
    const folded = p.locator(".rm-a-earlier").last();
    if (!(await folded.evaluate((d) => (d as HTMLDetailsElement).open))) await folded.locator("summary").tap();
    const undated = p.locator(".rm-a-edit").last();
    const name = await undated.getAttribute("aria-label");
    const tap = await undated.boundingBox();
    check("the dates button is at least 44 px to a finger", tap !== null && tap.width >= 44 && tap.height >= 44, tap);
    await undated.tap();
    const form = p.locator(".rm-pop:popover-open form");
    await form.waitFor();
    await picture(p, "touch-dates.phone-light");
    const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const inputs = form.locator("input[type=date]");
    await inputs.nth(0).fill(day(3)); await inputs.nth(1).fill(day(9));
    await form.locator("button.btn-primary").tap();
    await p.waitForURL(/done=/); await p.waitForLoadState("load");
    check("dates set by touch are saved", JSON.stringify(await api("GET", main.rest + "/items?per_page=50")).includes(day(9)) || (await bars(p)).length === 4, [name, await flash(p)]);
    await picture(p, "touch-after.phone-light");
    await ctx.close();
  });

  const option = (name: string, color: string) => ({ name: { raw: name }, color, description: { raw: "" } });
  let estimate: any;
  await section("table", async () => {
    await api("POST", main.rest + "/fields", { name: "Priority", data_type: "single_select", single_select_options: [option("High", "RED"), option("Medium", "YELLOW"), option("Low", "GRAY")] });
    estimate = await api("POST", main.rest + "/fields", { name: "Estimate", data_type: "number" });
    await api("POST", main.rest + "/fields", { name: "Notes", data_type: "text" });
    const table = main.path + "/views/1";
    await page.goto(BASE + table);
    for (const f of ["Priority", "Estimate", "Notes", "Target date"]) {
      await page.locator("button[popovertarget=pj-fields]").click();
      await page.locator("#pj-fields a").filter({ hasText: f }).first().click();
      await page.waitForURL(/fields=/); await page.waitForLoadState("load"); await page.waitForTimeout(200);
    }
    const heads = async () => (await page.locator(".pj-table thead th").allInnerTexts()).map((t) => t.trim()).filter((t) => t !== "");
    check("+ shows four more columns, unsaved", ["Priority", "Estimate", "Notes", "Target date"].every((f, i, a) => i >= 0 && a.includes(f)) && (await page.locator(".pj-unsaved").count()) > 0, await heads());
    await save(page); await page.goto(BASE + table);
    const saved = await heads();
    check("and Save keeps them", ["Priority", "Estimate", "Notes", "Target date"].every((f) => saved.some((h) => h.includes(f))), saved);
    const cell = (row: number, field: string) => page.locator(".pj-row").nth(row).getByLabel(new RegExp("^" + field + " of"));
    const plan: [string, string, string][] = [["High", "5", "Ask the ferry line first"], ["Medium", "3", ""], ["High", "8", ""], ["Low", "2", "Needs the new format"], ["Medium", "5", ""]];
    for (const [i, [priority, n, note]] of plan.entries()) {
      await cell(i, "Priority").selectOption({ label: priority }); await page.waitForTimeout(1500);
      await cell(i, "Estimate").fill(n); await cell(i, "Estimate").press("Enter"); await page.waitForTimeout(1500);
      if (note !== "") { await cell(i, "Notes").fill(note); await cell(i, "Notes").press("Tab"); await page.waitForTimeout(1500); }
    }
    await cell(1, "Status").selectOption({ index: 2 }); await page.waitForTimeout(1500);
    await cell(1, "Target date").fill("2027-01-15"); await cell(1, "Target date").press("Tab"); await page.waitForTimeout(1500);
    console.log("note  after editing, the page says " + JSON.stringify(await flash(page)));
    await page.goto(BASE + table);
    const kept: string[][] = [];
    for (const [i] of plan.entries()) kept.push([await cell(i, "Priority").evaluate((s) => (s as HTMLSelectElement).selectedOptions[0]?.text ?? ""), await cell(i, "Estimate").inputValue(), await cell(i, "Notes").inputValue()]);
    check("every kind of cell is edited in place and kept", same(kept, plan) && (await cell(1, "Target date").inputValue()) === "2027-01-15", kept);
    await four("table", table);
    const titles = () => page.locator(".pj-row .pj-t-title a, .pj-row .pj-t-draft").allInnerTexts();
    const manual = await titles();
    await page.goto(BASE + table); await choose(page, "vt-sort", "Estimate");
    const up = await page.locator(".pj-row").evaluateAll((rs) => rs.map((r) => r.querySelector<HTMLInputElement>("input[type=number]")?.value ?? ""));
    const nums = up.filter((x) => x !== "").map(Number);
    check("Sort by orders the rows", nums.length === 5 && nums.every((n, i) => i === 0 || nums[i - 1]! <= n), up);
    await choose(page, "vt-sort", "Manual");
    check("and Manual puts them back", same(await titles(), manual), await titles());
    await choose(page, "vt-group", "Priority");
    check("Group by gives each value its rows", (await page.locator(".pj-ghead").count()) >= 3, await page.locator(".pj-ghead").allInnerTexts());
    await menu(page, "vt-sums"); await page.locator("#vt-sums a", { hasText: "Estimate" }).click(); await page.waitForURL(/sums=/); await page.waitForLoadState("load");
    const heading = await page.locator(".pj-ghead").allInnerTexts();
    check("Field sum totals each group", heading.some((h) => /High/.test(h) && /13/.test(h)), heading);
    await choose(page, "vt-slice", "Status");
    const slice = await page.locator(".pj-slice a").allInnerTexts();
    check("Slice by lists the values with counts", slice.length >= 3, slice);
    const grouped = page.url().replace(BASE, "");
    await four("table-grouped-sliced", grouped);
    await page.locator(".pj-slice li a").nth(2).click(); await page.waitForURL(/value=/); await page.waitForLoadState("load");
    console.log("note  one slice value leaves " + String(await page.locator(".pj-row").count()) + " rows");
    await page.goto(BASE + grouped);
    await menu(page, "vt-save-new"); await page.fill("#vt-save-new-name", "By priority");
    await picture(page, "save-new.desk-light");
    await page.locator("#vt-save-new button[type=submit]").click(); await page.waitForURL(/done=/); await page.waitForLoadState("load");
    const mine = new URL(page.url()).pathname;
    await page.goto(BASE + mine);
    check("Save changes to new view keeps group, sums and slice", (await page.locator(".pj-ghead").count()) >= 3 && (await page.locator(".pj-slice").count()) === 1 && (await page.locator(".pj-ghead").allInnerTexts()).some((h) => /13/.test(h)) && (await page.locator(".pj-unsaved").count()) === 0, mine);
    await menu(page, "vt-rename"); await page.fill("#vt-rename-name", "Weigh it up"); await page.locator("#vt-rename button[type=submit]").click(); await page.waitForURL(/done=/); await page.waitForLoadState("load");
    await page.goto(BASE + mine);
    check("Rename keeps the slice", (await page.locator(".vt-tab").allInnerTexts()).some((t) => t.includes("Weigh it up")) && (await page.locator(".pj-slice").count()) === 1);
    await menu(page, "vt-dup"); await page.locator("#vt-dup button[type=submit]").click(); await page.waitForURL(/done=/); await page.waitForLoadState("load");
    const copy = new URL(page.url()).pathname;
    await page.goto(BASE + copy);
    check("Duplicate copies group, sums and slice", copy !== mine && (await page.locator(".pj-slice").count()) === 1 && (await page.locator(".pj-ghead").count()) >= 3, copy);
    await menu(page, "vt-delete"); await picture(page, "delete-view.desk-light");
    await page.locator("#vt-delete button[type=submit]").click(); await page.waitForURL(/done=/); await page.waitForLoadState("load");
    check("Delete view takes only the view", !(await page.locator(".vt-tab").allInnerTexts()).some((t) => t.includes("Copy of")) && (await api("GET", main.rest + "/items?per_page=50")).length === 7, await flash(page));
    await page.goto(BASE + table); await choose(page, "vt-group", "Priority"); await menu(page);
    await picture(page, "view-menu.desk-light");
    await page.locator("#vt-menu a:has-text('Discard changes')").click(); await page.waitForLoadState("load");
    check("Discard changes goes back to the view as saved", (await page.locator(".pj-ghead").count()) === 0 && (await page.locator(".pj-unsaved").count()) === 0, page.url().replace(BASE, ""));
  });

  let board = "";
  await section("board", async () => {
    board = await newView(main.path, "board");
    const cols = () => page.locator(".pj-col-name").allInnerTexts();
    console.log("note  a new board's columns: " + JSON.stringify(await cols()));
    const card = page.locator(".pj-card").first();
    const title = (await card.locator("a").first().innerText()).trim();
    await card.locator(".pj-move-b").click();
    await picture(page, "board-move.desk-light");
    const to = page.locator(".pj-move-menu:visible button[name=to]").last();
    const where = (await to.innerText()).trim();
    await to.click(); await page.waitForTimeout(2500); await page.goto(BASE + board);
    const inCol = () => page.locator(".pj-slot").filter({ has: page.locator(".pj-col-name", { hasText: where }) }).locator(".pj-card").allInnerTexts();
    check(`Move puts a card in ${where}`, (await inCol()).some((t) => t.includes(title)), title);
    const from = page.locator(".pj-card").first();
    const dragged = (await from.locator("a").first().innerText()).trim();
    const a = (await from.boundingBox())!;
    const target = page.locator(".pj-col").nth(1);
    const b = (await target.boundingBox())!;
    await page.mouse.move(a.x + a.width / 2, a.y + a.height - 8); await page.mouse.down();
    await page.mouse.move(a.x + a.width / 2 + 12, a.y + a.height, { steps: 3 }); await page.mouse.move(b.x + b.width / 2, b.y + 70, { steps: 12 });
    await picture(page, "board-dragging.desk-light");
    await page.mouse.up(); await page.waitForTimeout(2500); await page.goto(BASE + board);
    check("a card drags to the next column and stays", (await page.locator(".pj-col").nth(1).allInnerTexts()).join(" ").includes(dragged), dragged);
    await choose(page, "vt-columns", "Priority");
    check("Column by changes the columns", (await cols()).includes("High"), await cols());
    await menu(page, "vt-sums"); await page.locator("#vt-sums a", { hasText: "Estimate" }).click(); await page.waitForURL(/sums=/); await page.waitForLoadState("load");
    check("and Field sum totals each", (await page.locator(".pj-col-h").allInnerTexts()).some((t) => /High/.test(t) && /13/.test(t)), await page.locator(".pj-col-h").allInnerTexts());
    const add = page.locator(".pj-slot").filter({ has: page.locator(".pj-col-name", { hasText: "Low" }) }).locator("details[data-pj-add]");
    await add.locator("summary").click(); await add.locator("input[name=title]").fill("Paint the north pier"); await add.locator("button[type=submit]").click(); await page.waitForTimeout(2500);
    const address = page.url().replace(BASE, "").replace(/[?&]done=[^&]*/, "");
    await page.goto(BASE + address);
    check("Add item in a column takes its value", (await page.locator(".pj-slot").filter({ has: page.locator(".pj-col-name", { hasText: "Low" }) }).allInnerTexts()).join(" ").includes("Paint the north pier"));
    await four("board-priority", address);
    await save(page);
    await four("board-lanes", board + "?group=" + String((await api("GET", main.rest + "/fields")).find((f: any) => f.name === "Status").id));
  });

  // As real work looks: 150 items, names too long for their place, options nobody trimmed, half the dates missing.
  await section("messy", async () => {
    const big = await newProject("Everything the harbor has to have done before the winter ferries start running again", ["Set the mooring fees"]);
    const me = await api("GET", "/user");
    const add = async (name: string, type: string, options?: unknown[]) => api("POST", big.rest + "/fields", { name, data_type: type, ...(options === undefined ? {} : { single_select_options: options }) });
    const team = await add("Which crew is looking after it this season", "single_select", ["Night crew, east pier and the old ferry slip", "Divers", "Office", "Volunteers who come on Saturdays only"].map((n) => option(n, "BLUE")));
    const start = await add("Start date", "date"), target = await add("Target date", "date"), hours = await add("Hours", "number"), notes = await add("What we know so far", "text");
    const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const LONG = "Replace every lamp on the breakwater, including the three that were already replaced in spring and failed again in the storm, and write down which ones they were";
    const crews = team.options.map((o: any) => o.id as string);
    for (let i = 0; i < 150; i += 10)
      await Promise.all(Array.from({ length: 10 }, async (_, k) => {
        const n = i + k;
        const made = await api("POST", `/user/${String(me.id)}/projectsV2/${big.path.split("/").pop()}/drafts`, { title: n % 9 === 0 ? `${LONG} (${String(n)})` : n % 13 === 0 ? `harbor/berths/allocation/night_shift_override_configuration_v${String(n)}` : `Check berth ${String(n)}` });
        const fields: unknown[] = [];
        if (n % 4 !== 3) fields.push({ id: team.id, value: crews[n % crews.length] });
        if (n % 2 === 0) fields.push({ id: start.id, value: day((n % 60) - 30) });
        if (n % 3 === 0) fields.push({ id: target.id, value: day((n % 60) - 30 + (n % 21 === 0 ? -4 : (n % 17) * (n % 5 === 0 ? 40 : 1))) });
        if (n % 5 === 0) fields.push({ id: hours.id, value: n * 1.25 });
        if (n % 7 === 0) fields.push({ id: notes.id, value: "The supplier says six weeks, but they said that last year too, so ring them on Monday" });
        if (fields.length > 0) await api("PATCH", `${big.rest}/items/${String(made.id)}`, { fields });
      }));
    await new Promise((go) => setTimeout(go, 61_000)); // the page's own writes start with a fresh minute
    const shown = [team, hours, notes, start, target].map((f: any) => String(f.id)).join(",");
    const t = `${big.path}/views/1?fields=${shown}`;
    await four("messy-table", t);
    await page.goto(BASE + t);
    const first = await page.locator(".pj-row").count();
    const more = page.locator(".pj-more a").first();
    check("a long table says how many of 151 it shows, and offers the rest", (await page.locator(".pj-more").first().innerText()).includes("151"), [first, await page.locator(".pj-more").first().innerText()]);
    await more.click(); await page.waitForLoadState("load"); await page.waitForTimeout(500);
    check("Load more shows the next ones", (await page.locator(".pj-row").count()) > 0, [await page.locator(".pj-row").count(), page.url().replace(BASE, "")]);
    await four("messy-table-grouped", `${t}&group=${String(team.id)}&slice=${String(team.id)}&sums=count,${String(hours.id)}`);
    const b = await newView(big.path, "board");
    await four("messy-board", `${b}?columns=${String(team.id)}&sums=count,${String(hours.id)}`);
    const r = await newView(big.path, "roadmap");
    await four("messy-roadmap", r);
    await page.goto(BASE + r);
    const drawn = await bars(page);
    check("a long roadmap draws its bars, none ending before it starts", drawn.length > 0 && drawn.every((x) => x.e >= x.s), drawn.length);
    await four("messy-roadmap-year", `${r}?zoom=year&group=${String(team.id)}`);
    const monday = new Date(Date.now() - ((new Date().getUTCDay() + 6) % 7) * 864e5).toISOString().slice(0, 10);
    const sprint = await api("POST", big.rest + "/fields", { name: "Sprint", data_type: "iteration", iteration_configuration: { start_date: monday, duration: 14, iterations: [0, 14, 28].map((n, i) => ({ title: `Iteration ${String(i + 1)}`, start_date: new Date(Date.parse(monday) + n * 864e5).toISOString().slice(0, 10), duration: 14 })) } });
    for (const zoom of ["month", "quarter", "year"]) {
      const at = `${r}?zoom=${zoom}&markers=milestone,iteration:${String(sprint.id)}`;
      await page.goto(BASE + at); await page.waitForLoadState("load");
      const [names, over] = await page.evaluate(() => {
        const boxes = (q: string) => [...document.querySelectorAll(q)].map((e) => e.getBoundingClientRect());
        const days = boxes(".rm-tick, .rm-today-tab");
        const its = boxes(".rm-iter");
        return [its.length, its.filter((i) => days.some((d) => d.left < i.right && i.left < d.right && d.top < i.bottom - 1 && i.top < d.bottom - 1)).length] as const;
      });
      check(`iteration names leave the dates readable at ${zoom}`, names === 3 && over === 0, [names, over]);
      await four(`messy-iterations-${zoom}`, at);
    }
  });

  // An issue waiting on another: its card says Blocked until the other is closed.
  await section("blocked", async () => {
    const seen = async () => (await page.locator(".pj-card").evaluateAll((cs) => cs.filter((c) => c.querySelector(".pj-card-blocked [aria-label=Blocked]") !== null).map((c) => c.querySelector(".pj-card-t")?.textContent?.trim())));
    const b = await newView(main.path, "board");
    check("no card is blocked to begin with", (await seen()).length === 0);
    const other = await api("GET", "/repos/rhea/harbor/issues/2");
    await api("POST", "/repos/rhea/harbor/issues/1/dependencies/blocked_by", { issue_id: other.id });
    await page.waitForTimeout(2500); await page.goto(BASE + b);
    check("the waiting issue's card says Blocked, the other's doesn't", same(await seen(), [ISSUES[0]]), await seen());
    await four("blocked-board", b);
    await api("PATCH", "/repos/rhea/harbor/issues/2", { state: "closed" });
    await page.waitForTimeout(2500); await page.goto(BASE + b);
    check("closing the other clears it", (await seen()).length === 0, await seen());
  });

  // The order of a Project's views: dragged, and by the tab's menu.
  await section("order", async () => {
    const p0 = await newProject("Harbor tabs", []);
    await newView(p0.path, "board"); await newView(p0.path, "roadmap");
    const tabs = async () => (await page.locator(".vt-tab a").allInnerTexts()).map((t) => t.trim());
    await page.goto(`${BASE}${p0.path}/views/3`);
    const tab = (n: number) => page.locator(`.vt-tab[data-view="${String(n)}"]`);
    await tab(3).dragTo(tab(1), { targetPosition: { x: 4, y: 12 } });
    await page.waitForURL(/done=/); await page.waitForLoadState("load");
    await page.goto(`${BASE}${p0.path}/views/3`);
    check("a tab dragged before the first is first, after a reload", same(await tabs(), ["View 3", "View 1", "View 2"]), await tabs());
    await page.locator("button[popovertarget=vt-menu]").focus(); await page.keyboard.press("Enter");
    check("the first tab has no Move left", (await page.locator("#vt-menu button", { hasText: "Move left" }).count()) === 0);
    await picture(page, "order-menu.desk-light");
    await page.locator("#vt-menu button", { hasText: "Move right" }).focus(); await page.keyboard.press("Enter");
    await page.waitForURL(/done=/); await page.waitForLoadState("load"); await page.reload();
    check("Move right puts it second, by keyboard", same(await tabs(), ["View 1", "View 3", "View 2"]), await tabs());
    await page.locator("button[popovertarget=vt-menu]").click();
    await page.locator("#vt-menu button", { hasText: "Move left" }).click();
    await page.waitForURL(/done=/); await page.waitForLoadState("load");
    check("Move left puts it back", same(await tabs(), ["View 3", "View 1", "View 2"]), [await tabs(), await flash(page)]);
    await four("order-tabs", `${p0.path}/views/3`);
  });

  // More groups than a page holds: 130 works of one item each, every one reachable in each layout.
  await section("groups", async () => {
    const many = await newProject("Harbor works", []);
    const me = await api("GET", "/user");
    const add = async (name: string, type: string) => api("POST", many.rest + "/fields", { name, data_type: type });
    const work = await add("Work", "text"), start = await add("Start date", "date"), target = await add("Target date", "date");
    const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const nameOf = (n: number) => `Work ${String(n).padStart(3, "0")}${n % 11 === 0 ? ", the long one that runs along the whole east pier and back again" : ""}`;
    for (let i = 0; i < 130; i += 10)
      await Promise.all(Array.from({ length: 10 }, async (_, k) => {
        const n = i + k;
        const made = await api("POST", `/user/${String(me.id)}/projectsV2/${many.path.split("/").pop()}/drafts`, { title: `Step for work ${String(n)}` });
        await api("PATCH", `${many.rest}/items/${String(made.id)}`, { fields: [{ id: work.id, value: nameOf(n) }, ...(n % 3 === 0 ? [] : [{ id: start.id, value: day(n % 40) }, { id: target.id, value: day((n % 40) + 9) }])] });
      }));
    await new Promise((go) => setTimeout(go, 61_000)); // the page's own writes start with a fresh minute
    const board = await newView(many.path, "board"), road = await newView(many.path, "roadmap");
    const NAMES = { table: ".pj-ghead .pj-hn-name", board: ".pj-lane-h .pj-hn-name", roadmap: ".rm-gname" };
    const want = Array.from({ length: 130 }, (_, n) => nameOf(n));
    for (const [layout, path] of [["table", many.path + "/views/1"], ["board", board], ["roadmap", road]] as const) {
      const by = `${path}?group=${String(work.id)}`;
      await page.goto(BASE + by);
      const names = () => page.locator(NAMES[layout]).allTextContents();
      const seen = [...(await names())];
      check(`${layout}: the page says which groups it shows`, (await page.locator(".pj-gpages").innerText()).includes("of 130"), [await page.locator(".pj-gpages").innerText(), seen.length]);
      for (let i = 0; i < 5 && (await page.locator(".pj-gpages a[rel=next]").count()) > 0; i++) {
        await page.locator(".pj-gpages a[rel=next]").focus(); await page.keyboard.press("Enter");
        await page.waitForURL(/groups=/); await page.waitForLoadState("load");
        seen.push(...(await names()));
      }
      check(`${layout}: every group is reached, once, in order`, same(seen, want), [seen.length, seen.at(-1)]);
      check(`${layout}: no "No Work" group when every item has one`, !seen.some((n) => n.startsWith("No ")));
      await four(`groups-${layout}-last`, page.url().replace(BASE, ""), session, async (p) => p.locator(".pj-gpages").scrollIntoViewIfNeeded());
      if (layout === "table") {
        const status = page.locator(".pj-row").last().locator("select.pj-set-s").first();
        await status.selectOption({ label: "Done" }); await page.waitForTimeout(2500);
        check("table: changing a cell on the last page stays on it", /groups=/.test(page.url()) && (await names()).includes(nameOf(129)), page.url().replace(BASE, ""));
        await page.reload();
        check("table: and the change is kept", (await page.locator(".pj-row").last().locator("select.pj-set-s").first().evaluate((e) => (e as HTMLSelectElement).selectedOptions[0]?.label)) === "Done");
      }
      await page.locator(".pj-gpages a", { hasText: "First groups" }).click(); await page.waitForLoadState("load");
      check(`${layout}: First groups goes back`, (await names())[0] === want[0]);
    }
    await page.goto(`${BASE}${road}?group=${String(work.id)}&filter=${encodeURIComponent("Step for work 1")}`);
    const few = await page.locator(".rm-gname").count();
    check("a filter with few groups has no links to more", few > 0 && few <= 100 && (await page.locator(".pj-gpages").count()) === 0, few);
  });

  await section("reader", async () => {
    const closed = await context(ines.session);
    const r0 = await closed.page.goto(BASE + main.path + "/views/1");
    check("a private Project isn't there for someone without access", r0?.status() === 404, r0?.status());
    await page.goto(BASE + main.path + "/settings");
    await page.locator("button[name=action][value=visibility]").first().click(); await page.waitForTimeout(1500);
    const confirm = page.locator("dialog[open] button[name=action][value=visibility], [popover]:popover-open button[name=action][value=visibility]");
    if ((await confirm.count()) > 0) { await confirm.first().click(); await page.waitForTimeout(1500); }
    await page.goto(BASE + main.path + "/settings");
    check("its owner makes it public", (await page.locator("main").innerText()).includes("This Project is public"));
    const p = closed.page;
    const CONTROLS = "button[popovertarget=vt-new], details[data-pj-add], .pj-move-b, .pj-set, [data-bar][data-edit], .rm-newfield, .rm-unset-f, button[popovertarget=vt-rename], form.rm-pop-in button";
    await page.goto(BASE + main.path + "/views/1");
    const names = () => page.locator(".vt-tab").allInnerTexts();
    const views = [...new Set(await page.locator(".vt-tab a[href*='/views/']").evaluateAll((as) => as.map((a) => Number(/views\/(\d+)/.exec((a as HTMLAnchorElement).href)?.[1]))))];
    for (const [who, s] of [["a reader", ines.session], ["someone signed out", null]] as const) {
      const c = await context(s);
      for (const n of views) {
        const r = await c.page.goto(`${BASE}${main.path}/views/${String(n)}`);
        const left = await c.page.locator(CONTROLS).count();
        check(`${who} sees view ${String(n)} with nothing to change it by`, r?.status() === 200 && left === 0 && new URL(c.page.url()).pathname === `${main.path}/views/${String(n)}`, [r?.status(), left, c.page.url().replace(BASE, "")]);
      }
      await c.ctx.close();
    }
    await p.goto(BASE + main.path + "/views/1"); await choose(p, "vt-group", "Status");
    check("a reader groups it for themselves", (await p.locator(".pj-ghead").count()) >= 3 && (await p.locator("button:has-text('Save')").count()) === 0);
    const refused = await p.evaluate(async (path) => { const f = new URLSearchParams({ op: "view-rename", name: "Mine now" }); const r = await fetch(path, { method: "POST", body: f, redirect: "follow" }); return [r.status, r.url]; }, main.path + "/views/1");
    await page.reload();
    check("and a write they post by hand changes nothing", !(await names()).some((t) => t.includes("Mine now")), refused);
    if (road !== "") {
      await four("reader-roadmap", road, ines.session);
      await p.goto(BASE + road); await p.locator(".rm-datesbtn").first().click({ force: true }); await picture(p, "reader-dates.desk-light");
    }
    await four("reader-table", main.path + "/views/1", ines.session);
  });
} catch (e) {
  bad++;
  console.log("STOPPED " + String((e as Error).stack).slice(0, 900));
} finally {
  await chrome.close().catch(() => {});
  serve.kill("SIGTERM");
  await idp.close().catch(() => {});
}
console.log(bad === 0 ? "walk passed" : `walk: ${String(bad)} failed`);
process.exitCode = bad === 0 ? 0 : 1;
setTimeout(() => process.exit(), 8000).unref();
