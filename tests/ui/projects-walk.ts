// A signed-in walk of a Project's own page: the Roadmap, the table and the board, as someone who can
// change it and as someone who can only read it, by mouse, keyboard and touch. It starts its own
// githost with made-up people, says ok or FAIL per step, and prints its pictures (webp) as base64
// lines, `SHOT <name> <part>`. Based on projects-api's walk of the Roadmap.
//
//   node tests/ui/projects-walk.ts [roadmap] [onedate] [touch] [table] [board] [people] [mine] [messy] [blocked] [pick] [addrepo] [order] [groups] [reader] [addcol] [keys] [multi] [colmenu] [export] [fold] [status]
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  webkit,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright-core";
import { chrome as launchChrome } from "./chrome.ts";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";
import { capture } from "../ui/capture.ts";

// Sections by name, as separate words or one quoted string; one that never runs fails the walk.
const only = process.argv
  .slice(2)
  .flatMap((a) => a.split(/\s+/))
  .filter((a) => a !== "");
const ran = new Set<string>();
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, ["rhea", "ines", "otto"]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: join(import.meta.dirname, "../.."),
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
createInterface({ input: serve.stderr }).on("line", (l) => void errs.push(l));
const ready = await new Promise<boolean>((r) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    if (l.includes("ready")) r(true);
  });
  serve.on("exit", () => r(false));
});
if (!ready) {
  console.log(errs.slice(-30).join("\n"));
  process.exit(1);
}

/** The API's answers, as far as the walk reads them. */
interface Option {
  readonly id: string;
  readonly name: string | { readonly raw: string };
  readonly color: string;
  readonly description?: unknown;
}
interface Field {
  readonly id: number;
  readonly name: string;
  readonly data_type: string;
  readonly options?: readonly Option[];
}
interface Item {
  readonly id: number;
  readonly content_type: string;
  readonly content?: { readonly number?: number } | null;
  readonly fields?: unknown;
}
interface Issue {
  readonly id: number;
  readonly assignees: readonly { readonly login: string }[];
}
interface Ref {
  readonly object: { readonly sha: string };
}
const nameIs = (o: Option) =>
  typeof o.name === "string" ? o.name : o.name.raw;
const optionOf = (f: Field, name: string): Option | undefined =>
  f.options?.find((o) => nameIs(o) === name);

let bad = 0;
const check = (what: string, ok: boolean, saw?: unknown) => {
  if (!ok) bad++;
  console.log(
    (ok ? "ok   " : "FAIL ") +
      what +
      (saw === undefined ? "" : "  " + JSON.stringify(saw)),
  );
};
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
const chrome = await launchChrome();
// Safari's engine, for a picture or two (WALK_WEBKIT=1, after `playwright install --with-deps webkit`).
const safari: Browser | null =
  process.env["WALK_WEBKIT"] === "1" ? await webkit.launch() : null;
const pages: Page[] = [];

try {
  // Named as a person would name the token a script writes with, so pages read "rhea via deploy script".
  const { token, session } = await claimFirstAdminSession(
    BASE,
    code,
    "rhea",
    "deploy script",
  );
  const call = async <T>(
    as: string,
    m: string,
    p: string,
    body?: unknown,
  ): Promise<T> => {
    let r!: Response;
    // githost's limit on writes stands for a walk too: wait as long as it says, then go on.
    for (let i = 0; i < 12; i++) {
      r = await fetch(BASE + p, {
        method: m,
        headers: {
          Authorization: "Bearer " + as,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (r.status !== 429) break;
      await r.body?.cancel();
      await new Promise((go) =>
        setTimeout(
          go,
          Math.min(90, Number(r.headers.get("retry-after") ?? 20) + 1) * 1000,
        ),
      );
    }
    const t = await r.text();
    if (!r.ok) throw new Error(`${m} ${p} ${r.status} ${t.slice(0, 300)}`);
    return JSON.parse(t === "" ? "null" : t) as T;
  };
  const api = <T = unknown>(m: string, p: string, body?: unknown) =>
    call<T>(token, m, "/api/v3" + p, body);
  const fieldsOf = (p: { readonly rest: string }) =>
    api<Field[]>("GET", p.rest + "/fields");
  const itemsOf = (p: { readonly rest: string }) =>
    api<Item[]>("GET", p.rest + "/items?per_page=50");
  const fieldOf = async (
    p: { readonly rest: string },
    name: string,
  ): Promise<Field> => {
    const found = (await fieldsOf(p)).find((x) => x.name === name);
    if (found === undefined) throw new Error("no field " + name);
    return found;
  };
  const issueOf = (n: number) =>
    api<Issue>("GET", "/repos/rhea/harbor/issues/" + String(n));
  await api("POST", "/admin/users", { login: "ines" });
  const link = await call<{ url: string }>(
    session,
    "POST",
    "/api/admin/signin/links",
    { login: "ines" },
  );
  const ines = await signInByLink(BASE, link.url, "ines", "ines");

  await api("POST", "/user/repos", {
    name: "harbor",
    auto_init: true,
    private: false,
  });
  const ISSUES = [
    "Berth booking opens to ferries",
    "Tide alerts by text",
    "Night crews see their own shifts",
    "Fuel log exports to CSV",
    "Buoy map loads on slow phones",
    "Retire the paper manifest",
  ];
  for (const title of ISSUES)
    await api("POST", "/repos/rhea/harbor/issues", { title });

  const context = async (
    who: string | null,
    o: { width?: number; dark?: boolean; touch?: boolean } = {},
  ): Promise<{ ctx: BrowserContext; page: Page }> => {
    const phone = o.width === 390;
    const ctx = await chrome.newContext({
      viewport: { width: o.width ?? 1440, height: phone ? 844 : 900 },
      colorScheme: o.dark === true ? "dark" : "light",
      ...(o.touch === true ? { hasTouch: true, isMobile: true } : {}),
    });
    if (who !== null)
      await ctx.addCookies([
        { name: "githost_session", value: who, url: BASE },
      ]);
    const page = await ctx.newPage();
    page.setDefaultTimeout(20_000);
    page.on("pageerror", (e) =>
      check("no script error", false, [page.url(), e.message]),
    );
    pages.push(page);
    return { ctx, page };
  };
  const { page } = await context(session);
  const bench = await (await chrome.newContext()).newPage();
  const picture = async (p: Page, name: string) => {
    // WebKit has no DevTools screencast, and its screenshots hold no display awake.
    const png = (
      p.context().browser()?.browserType().name() === "webkit"
        ? await p.screenshot()
        : await capture(p)
    ).toString("base64");
    const webp = await bench.evaluate(async (b64) => {
      const img = new Image();
      img.src = "data:image/png;base64," + b64;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.width;
      c.height = img.height;
      c.getContext("2d")!.drawImage(img, 0, 0);
      return c.toDataURL("image/webp", 0.82).split(",")[1]!;
    }, png);
    for (let i = 0; i < webp.length; i += 4000)
      console.log(`SHOT ${name} ${webp.slice(i, i + 4000)}`);
  };
  /** The page at both widths in both themes, and whether it fits its width. */
  const four = async (
    name: string,
    path: string,
    who: string | null = session,
    act?: (p: Page) => Promise<void>,
  ) => {
    for (const width of [1440, 390])
      for (const dark of [false, true]) {
        const { ctx, page: p } = await context(who, { width, dark });
        await p.goto(BASE + path);
        await p.waitForLoadState("load");
        if (act !== undefined) await act(p);
        const over = await p.evaluate(
          () => document.documentElement.scrollWidth - innerWidth,
        );
        if (over > 0) check(`${name} fits ${String(width)}`, false, over);
        await picture(
          p,
          `${name}.${width === 390 ? "phone" : "desk"}-${dark ? "dark" : "light"}`,
        );
        await ctx.close();
      }
  };
  const flash = async (p: Page) =>
    (
      await p
        .locator("[role=status], .flash, [class*=pj-flash]")
        .allInnerTexts()
    )
      .map((t) => t.trim())
      .filter((t) => t !== "")
      .slice(0, 3);
  const section = async (name: string, run: () => Promise<void>) => {
    if (only.length > 0 && !only.includes(name)) return;
    ran.add(name);
    console.log("== " + name);
    try {
      await run();
    } catch (e) {
      check(
        `${name} ran to its end`,
        false,
        String((e as Error).message).slice(0, 500),
      );
      for (const p of pages.filter((x) => !x.isClosed()))
        console.log(
          `  at ${p.url()}: ${(
            await p
              .locator("main")
              .innerText({ timeout: 2000 })
              .catch(() => "")
          )
            .slice(0, 400)
            .replace(/\n+/g, " | ")}`,
        );
      await picture(page, `stopped-${name}`).catch(() => {});
    }
  };
  const newProject = async (title: string, from: string[]) => {
    await page.goto(BASE + "/rhea/harbor/projects");
    await page.locator("summary", { hasText: "New project" }).click();
    await page.fill("#np-title", title);
    await page.getByRole("button", { name: "Create project" }).click();
    await page.waitForURL(/projects\/\d+/);
    const path = new URL(page.url()).pathname.replace(/\/views\/.*$/, "");
    for (const t of from) {
      await page.goto(BASE + path + "/views/1");
      const d = page.locator("details[data-pj-add]").last();
      await d.locator("summary").click();
      await d.locator("input[name=title]").fill(t);
      await d.locator("button.pj-add-go").click();
      await page.waitForTimeout(1800);
    }
    return { path, rest: "/users/rhea/projectsV2/" + path.split("/").pop() };
  };
  const newView = async (path: string, layout: string) => {
    await page.goto(BASE + path);
    await page.locator("button[popovertarget=vt-new]").click();
    await page.locator(`#vt-new button[value=${layout}]`).click();
    await page.waitForURL(/done=/);
    await page.waitForLoadState("load");
    return new URL(page.url()).pathname;
  };
  const menu = async (p: Page, ...then: string[]) => {
    await p.locator("button[popovertarget=vt-menu]").click();
    // Each submenu's own Back button names it too, to hide it: the one to press opens it.
    for (const t of then)
      await p
        .locator(`button[popovertarget=${t}]:not([popovertargetaction=hide])`)
        .click();
  };
  const choose = async (p: Page, pop: string, name: string) => {
    await menu(p, pop);
    const was = p.url();
    await p.locator(`#${pop} a`).filter({ hasText: name }).first().click();
    await p.waitForURL((u) => u.href !== was);
    await p.waitForLoadState("load");
  };
  const save = async (p: Page) => {
    await menu(p);
    await p.locator("#vt-menu button:has-text('Save changes')").first().click();
    await p.waitForURL(/done=/);
    await p.waitForLoadState("load");
  };

  const main = await newProject("Harbor 1.0", [
    ...ISSUES.map((_, i) => `rhea/harbor#${String(i + 1)}`),
    "Print the pilot guide",
  ]);
  const items = await itemsOf(main);
  check(
    "Add item took six issues by name and a draft",
    items.length === 7,
    items.map((i) => i.content_type),
  );
  const bars = (p: Page) =>
    p.locator("[data-bar]").evaluateAll((bs) =>
      bs.map((b) => {
        const d = (b as HTMLElement).dataset;
        return {
          title: d["title"],
          s: Number(d["s"]),
          e: Number(d["e"]),
          edit: d["edit"] !== undefined,
        };
      }),
    );
  let road = "";

  await section("roadmap", async () => {
    road = await newView(main.path, "roadmap");
    check(
      "an empty roadmap offers a start and a target field",
      same(
        await page
          .locator(".rm-unset-f input.input")
          .evaluateAll((x) => x.map((i) => (i as HTMLInputElement).value)),
        ["Start date", "Target date"],
      ),
    );
    await four("roadmap-empty", road);
    await page.goto(BASE + road);
    await page.getByRole("button", { name: "Add date fields" }).click();
    await page.waitForURL(/done=/);
    await page.waitForSelector(".rm-set");
    check(
      "and adds both at once",
      same(
        (await fieldsOf(main))
          .filter((f) => f.data_type === "date")
          .map((f) => f.name),
        ["Start date", "Target date"],
      ),
      await flash(page),
    );
    await four("roadmap-undated", road);
    for (let i = 0; i < 3; i++) {
      await page.goto(BASE + road);
      const set = page.locator(".rm-set").first();
      const box = (await set.boundingBox())!;
      await set.click({
        position: {
          x: Math.min(box.width - 20, 260 + i * 90),
          y: box.height / 2,
        },
      });
      await page.waitForTimeout(2500);
    }
    await page.goto(BASE + road);
    const placed = await bars(page);
    check(
      "a click on an empty track makes a week-long bar that can be dragged",
      placed.length === 3 && placed.every((b) => b.e - b.s === 6 && b.edit),
      placed,
    );
    const bar = page.locator("[data-bar]").first();
    await bar.scrollIntoViewIfNeeded();
    const px = Number(await page.locator("[data-rm]").getAttribute("data-px"));
    const box = (await bar.boundingBox())!;
    const x = box.x + box.width / 2,
      y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 6, y);
    await page.mouse.move(x + 5 * px, y, { steps: 8 });
    await picture(page, "roadmap-dragging.desk-light");
    await page.mouse.up();
    await page.waitForTimeout(2500);
    await page.goto(BASE + road);
    let now = await bars(page);
    check(
      "a drag moves both dates 5 days and holds after a reload",
      now[0]!.s === placed[0]!.s + 5 && now[0]!.e === placed[0]!.e + 5,
      now[0],
    );

    await page.locator("[data-bar]").first().focus();
    await page.keyboard.press("Space");
    const said = await page.locator("[data-rm-live]").innerText();
    check(
      "Space picks a bar up and says how to move it",
      /Picked up/.test(said),
      said,
    );
    await picture(page, "roadmap-lifted.desk-light");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(2500);
    console.log(
      "note  after the keyboard's save, focus is on " +
        (await page.evaluate(
          () => document.activeElement?.outerHTML.slice(0, 160) ?? "nothing",
        )),
    );
    await page.goto(BASE + road);
    const keyed = await bars(page);
    check(
      "arrows, Shift and Enter move it 9 days and save",
      keyed[0]!.s === now[0]!.s + 9 && keyed[0]!.e === now[0]!.e + 9,
      keyed[0],
    );
    await page.locator("[data-bar]").first().focus();
    await page.keyboard.press("Space");
    await page.keyboard.press("Alt+ArrowRight");
    await page.keyboard.press("Alt+ArrowRight");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(2500);
    await page.goto(BASE + road);
    now = await bars(page);
    check(
      "Alt and an arrow change only its end",
      now[0]!.s === keyed[0]!.s && now[0]!.e === keyed[0]!.e + 2,
      now[0],
    );
    await page.locator("[data-bar]").first().focus();
    await page.keyboard.press("Space");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(800);
    check("Escape puts it back", same(await bars(page), now));
    for (const z of ["Quarter", "Year"]) {
      await page
        .locator(".rm-nav button, .rm-nav summary")
        .filter({ hasText: /Month|Quarter|Year/ })
        .first()
        .click();
      await page.locator(`.rm-menu a:has-text('${z}')`).first().click();
      await page.waitForURL(new RegExp("zoom=" + z.toLowerCase()));
      await page.waitForLoadState("load");
      check(
        `${z} keeps every bar`,
        (await page.locator("[data-bar], .rm-off").count()) === 3,
      );
      await picture(page, `roadmap-${z.toLowerCase()}.desk-light`);
    }
    await four("roadmap-dated", road);

    // An open issue whose target has passed says so in words, beside its number and in its bar's name (#478).
    // Days are the reader's: this machine's zone is its browser's.
    const ago = (n: number) =>
      new Date(Date.now() - n * 864e5).toLocaleDateString("en-CA");
    const behind = items.filter((i) => i.content_type === "Issue").at(-1)!;
    await api("PATCH", `${main.rest}/items/${String(behind.id)}`, {
      fields: [
        { id: (await fieldOf(main, "Start date")).id, value: ago(12) },
        { id: (await fieldOf(main, "Target date")).id, value: ago(3) },
      ],
    });
    await page.goto(BASE + road + "?at=" + ago(3));
    await page.waitForLoadState("load");
    // Today is three days after the window's day; every bar says whether it ends before that.
    const rows = await page.locator("[data-rm]").evaluate((rm) => {
      const today = Number((rm as HTMLElement).dataset["at"]) + 3;
      return [...rm.querySelectorAll("li.rm-row")].flatMap((li) => {
        const bar = li.querySelector<HTMLElement>("[data-bar]");
        if (bar === null) return [];
        return [
          {
            title: bar.dataset["title"] ?? "",
            ended: Number(bar.dataset["e"]) < today,
            late: li.querySelector(".rm-late")?.textContent.trim() ?? "",
            named: bar.getAttribute("aria-label") ?? "",
          },
        ];
      });
    });
    const mine = rows.find((r) => r.named.includes("3 days late"));
    check(
      "an open issue past its target says how late, beside its number and in its bar's name; nothing else does",
      mine !== undefined &&
        mine.late === "3 days late" &&
        mine.named.includes("Open. 3 days late") &&
        rows.every((r) => r.late === "" || r.ended) &&
        rows.every((r) => (r.late === "") === !r.named.includes(" late.")),
      rows,
    );
    await four("roadmap-late", road + "?at=" + ago(3));

    // Today is the reader's day, not UTC's: at any hour, one of these two zones is on another date.
    for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      await page
        .context()
        .addCookies([
          { name: "tz", value: encodeURIComponent(zone), url: BASE },
        ]);
      const html = await (await page.request.get(BASE + road)).text();
      const said = /aria-label="Today, ([^"]+)"/.exec(html)?.[1];
      const there = new Date().toLocaleDateString("en-US", {
        timeZone: zone,
        month: "short",
        day: "numeric",
      });
      check(`the roadmap's Today is the day it is in ${zone}`, said === there, {
        said,
        there,
      });
    }
  });

  await section("onedate", async () => {
    const one = await newProject("One date", ["Order the winter buoys"]);
    const v = await newView(one.path, "roadmap");
    await page.locator(".rm-unset-f input.input").first().fill("");
    await page.getByRole("button", { name: "Add date fields" }).click();
    await page.waitForURL(/done=/);
    await page.waitForLoadState("load");
    check(
      "leaving the start empty makes only the target",
      (await fieldsOf(one)).filter((f) => f.data_type === "date").length === 1,
      await flash(page),
    );
    const day = (n: number) =>
      new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const set = async (dates: string[]) => {
      await page.locator(".rm-datesbtn").first().click({ force: true });
      const form = page.locator("form[data-dates]").first();
      for (const [i, d] of dates.entries())
        await form.locator("input[type=date]").nth(i).fill(d);
      await form.locator("button.btn-primary").click();
      await page.waitForURL(/done=/);
      await page.waitForLoadState("load");
    };
    await set([day(8)]);
    await page.goto(BASE + v);
    const before = await bars(page);
    check(
      "one date is a one-day bar",
      before.length === 1 && before[0]!.s === before[0]!.e,
      before,
    );
    const open = () =>
      page
        .locator(".rm-nav button, .rm-nav summary")
        .filter({ hasText: "Date fields" })
        .first()
        .click();
    await open();
    await picture(page, "roadmap-datefields.desk-light");
    await page.locator(".rm-newfield input[name=name]").fill("Kickoff");
    await page.locator(".rm-newfield button").click();
    await page.waitForURL(/done=/);
    await page.waitForLoadState("load");
    check(
      "the Date fields menu adds another, and the bar stays",
      same(await bars(page), before),
      await flash(page),
    );
    await open();
    await page.locator(".rm-newiter").click();
    await page.waitForLoadState("load");
    check(
      "New iteration field… opens the field page with Iteration chosen",
      await page.locator('input[name=type][value="ITERATION"]').isChecked(),
      page.url(),
    );
    await picture(page, "roadmap-newiteration.desk-light");
    await page.locator("#pfn-name").fill("Sprint");
    await page.getByRole("button", { name: "Add field" }).click();
    await page.waitForLoadState("load");
    check(
      "adding it comes back to the roadmap",
      new URL(page.url()).pathname === v,
      page.url(),
    );
    await open();
    check(
      "and the Date fields menu offers the new iteration",
      (await page.locator(".rm-menu .menu-list a").allTextContents()).some(
        (t) => t.includes("Sprint"),
      ),
      await flash(page),
    );
    await page.goto(BASE + v);
    await open();
    await page
      .locator(".rm-menu ul")
      .first()
      .locator("a", { hasText: "Kickoff" })
      .click();
    await page.waitForURL(/start=/);
    await page.waitForLoadState("load");
    check(
      "choosing a start keeps the date already shown",
      same(await bars(page), before),
      await bars(page),
    );
    await save(page);
    await page.goto(BASE + v);
    check(
      "and so does saving it",
      same(await bars(page), before),
      await bars(page),
    );
    await set([day(2), day(8)]);
    await page.goto(BASE + v);
    const both = await bars(page);
    check(
      "with both dates set the bar can be dragged",
      both.length === 1 && both[0]!.edit && both[0]!.e - both[0]!.s === 6,
      both,
    );
  });

  await section("touch", async () => {
    // A tablet wide enough for the chart has no hover: an undated row's "Set dates" shows anyway.
    const tablet = await context(session, { width: 1024, touch: true });
    await tablet.page.goto(BASE + (road === "" ? main.path : road));
    await tablet.page.waitForLoadState("load");
    const hint = tablet.page.locator(".rm-set .rm-set-t").first();
    const shown = await hint
      .evaluate((t) => {
        const r = t.getBoundingClientRect();
        const titles = document
          .querySelector(".rm-corner")
          ?.getBoundingClientRect();
        return {
          opacity: getComputedStyle(t).opacity,
          x: Math.round(r.left),
          after: Math.round(titles?.right ?? -1),
          width: innerWidth,
        };
      })
      .catch(() => undefined);
    check(
      "without hover, an undated row still says Set dates, on screen beside its title",
      shown !== undefined &&
        shown.opacity === "1" &&
        shown.x >= shown.after &&
        shown.x < shown.width - 40,
      shown,
    );
    await picture(tablet.page, "touch-undated.tablet-light");
    await tablet.ctx.close();
    const { ctx, page: p } = await context(session, {
      width: 390,
      touch: true,
    });
    await p.goto(BASE + (road === "" ? main.path : road));
    await p.waitForLoadState("load");
    await picture(p, "touch-agenda.phone-light");
    const had = (await bars(p)).length;
    const folded = p.locator(".rm-a-earlier").last();
    if (!(await folded.evaluate((d) => (d as HTMLDetailsElement).open)))
      await folded.locator("summary").tap();
    const undated = p.locator(".rm-a-edit").last();
    const name = await undated.getAttribute("aria-label");
    const tap = await undated.boundingBox();
    check(
      "the dates button is at least 44 px to a finger",
      tap !== null && tap.width >= 44 && tap.height >= 44,
      tap,
    );
    await undated.tap();
    const form = p.locator(".rm-pop:popover-open form");
    await form.waitFor();
    await picture(p, "touch-dates.phone-light");
    const day = (n: number) =>
      new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const inputs = form.locator("input[type=date]");
    await inputs.nth(0).fill(day(3));
    await inputs.nth(1).fill(day(9));
    await form.locator("button.btn-primary").tap();
    await p.waitForURL(/done=/);
    await p.waitForLoadState("load");
    check(
      "dates set by touch are saved",
      JSON.stringify(await itemsOf(main)).includes(day(9)) ||
        (await bars(p)).length === had + 1,
      [name, await flash(p)],
    );
    await picture(p, "touch-after.phone-light");
    await ctx.close();
  });

  const option = (name: string, color: string) => ({
    name: { raw: name },
    color,
    description: { raw: "" },
  });
  await section("table", async () => {
    await api("POST", main.rest + "/fields", {
      name: "Priority",
      data_type: "single_select",
      single_select_options: [
        option("High", "RED"),
        option("Medium", "YELLOW"),
        option("Low", "GRAY"),
      ],
    });
    await api("POST", main.rest + "/fields", {
      name: "Estimate",
      data_type: "number",
    });
    await api("POST", main.rest + "/fields", {
      name: "Notes",
      data_type: "text",
    });
    const table = main.path + "/views/1";
    await page.goto(BASE + table);
    for (const f of ["Priority", "Estimate", "Notes", "Target date"]) {
      await page.locator("button[popovertarget=pj-fields]").click();
      await page.locator("#pj-fields a").filter({ hasText: f }).first().click();
      await page.waitForURL(/fields=/);
      await page.waitForLoadState("load");
      await page.waitForTimeout(200);
    }
    const heads = async () =>
      (await page.locator(".pj-table thead th").allInnerTexts())
        .map((t) => t.trim())
        .filter((t) => t !== "");
    check(
      "+ shows four more columns, unsaved",
      ["Priority", "Estimate", "Notes", "Target date"].every(
        (f, i, a) => i >= 0 && a.includes(f),
      ) && (await page.locator(".pj-unsaved").count()) > 0,
      await heads(),
    );
    await save(page);
    await page.goto(BASE + table);
    const saved = await heads();
    check(
      "and Save keeps them",
      ["Priority", "Estimate", "Notes", "Target date"].every((f) =>
        saved.some((h) => h.includes(f)),
      ),
      saved,
    );
    const cell = (row: number, field: string) =>
      page
        .locator(".pj-row")
        .nth(row)
        .getByLabel(new RegExp("^" + field + " of"));
    const plan: [string, string, string][] = [
      ["High", "5", "Ask the ferry line first"],
      ["Medium", "3", ""],
      ["High", "8", ""],
      ["Low", "2", "Needs the new format"],
      ["Medium", "5", ""],
    ];
    for (const [i, [priority, n, note]] of plan.entries()) {
      await cell(i, "Priority").selectOption({ label: priority });
      await page.waitForTimeout(1500);
      await cell(i, "Estimate").fill(n);
      await cell(i, "Estimate").press("Enter");
      await page.waitForTimeout(1500);
      if (note !== "") {
        await cell(i, "Notes").fill(note);
        await cell(i, "Notes").press("Tab");
        await page.waitForTimeout(1500);
      }
    }
    await cell(1, "Status").selectOption({ index: 2 });
    await page.waitForTimeout(1500);
    await cell(1, "Target date").fill("2027-01-15");
    await cell(1, "Target date").press("Tab");
    await page.waitForTimeout(1500);
    console.log(
      "note  after editing, the page says " + JSON.stringify(await flash(page)),
    );
    await page.goto(BASE + table);
    const kept: string[][] = [];
    for (const [i] of plan.entries())
      kept.push([
        await cell(i, "Priority").evaluate(
          (s) => (s as HTMLSelectElement).selectedOptions[0]?.text ?? "",
        ),
        await cell(i, "Estimate").inputValue(),
        await cell(i, "Notes").inputValue(),
      ]);
    check(
      "every kind of cell is edited in place and kept",
      same(kept, plan) &&
        (await cell(1, "Target date").inputValue()) === "2027-01-15",
      kept,
    );
    await four("table", table);
    const titles = () =>
      page
        .locator(".pj-row .pj-t-title a, .pj-row .pj-t-draft")
        .allInnerTexts();
    const manual = await titles();
    await page.goto(BASE + table);
    await choose(page, "vt-sort", "Estimate");
    const up = await page
      .locator(".pj-row")
      .evaluateAll((rs) =>
        rs.map(
          (r) =>
            r.querySelector<HTMLInputElement>("input[type=number]")?.value ??
            "",
        ),
      );
    const nums = up.filter((x) => x !== "").map(Number);
    check(
      "Sort by orders the rows",
      nums.length === 5 && nums.every((n, i) => i === 0 || nums[i - 1]! <= n),
      up,
    );
    await choose(page, "vt-sort", "Priority");
    const thenBy = async () => {
      await menu(page, "vt-sort");
      const was = page.url();
      await page
        .locator("#vt-sort ul")
        .nth(1)
        .locator("a", { hasText: "Estimate" })
        .click();
      await page.waitForURL((u) => u.href !== was);
      await page.waitForLoadState("load");
    };
    await thenBy();
    await thenBy();
    const pairs = await page
      .locator(".pj-row")
      .evaluateAll((rs) =>
        rs.map(
          (r) =>
            [
              r.querySelector<HTMLSelectElement>(
                "select.pj-set-s[aria-label^=Priority]",
              )?.selectedOptions[0]?.text ?? "",
              Number(
                r.querySelector<HTMLInputElement>("input[type=number]")
                  ?.value ?? "",
              ),
            ] as const,
        ),
      );
    check(
      "Then by orders the rows that tie, here Estimate descending within a Priority",
      pairs.length >= 5 &&
        pairs.every(
          (x, i) =>
            i === 0 || pairs[i - 1]![0] !== x[0] || pairs[i - 1]![1] >= x[1],
        ) &&
        /then Estimate ↓/.test(await page.locator("#vt-menu").innerText()),
      pairs,
    );
    await picture(page, "table-then-by.desk-light");
    await choose(page, "vt-sort", "Manual");
    check(
      "and Manual puts them back",
      same(await titles(), manual),
      await titles(),
    );
    await choose(page, "vt-group", "Priority");
    check(
      "Group by gives each value its rows",
      (await page.locator(".pj-ghead").count()) >= 3,
      await page.locator(".pj-ghead").allInnerTexts(),
    );
    await menu(page, "vt-sums");
    await page.locator("#vt-sums a", { hasText: "Estimate" }).click();
    await page.waitForURL(/sums=/);
    await page.waitForLoadState("load");
    const heading = await page.locator(".pj-ghead").allInnerTexts();
    check(
      "Field sum totals each group",
      heading.some((h) => /High/.test(h) && /13/.test(h)),
      heading,
    );
    await choose(page, "vt-slice", "Status");
    const slice = await page.locator(".pj-slice > ul a").allInnerTexts();
    check("Slice by lists the values with counts", slice.length >= 3, slice);
    const grouped = page.url().replace(BASE, "");
    await four("table-grouped-sliced", grouped);
    await page.locator(".pj-slice > ul li a").nth(2).click();
    await page.waitForURL(/value=/);
    await page.waitForLoadState("load");
    console.log(
      "note  one slice value leaves " +
        String(await page.locator(".pj-row").count()) +
        " rows",
    );
    const sliceTo = async (name: string) => {
      await page.locator(".pj-slice .pj-slice-h").click();
      const was = page.url();
      await page
        .locator(".pj-slice .pj-slice-menu a", { hasText: name })
        .first()
        .click();
      await page.waitForURL((u) => u.href !== was);
      await page.waitForLoadState("load");
    };
    await sliceTo("Priority");
    check(
      "the panel's heading changes the slice's field, and lets go of the value",
      /Priority/.test(
        await page.locator(".pj-slice .pj-slice-h").innerText(),
      ) &&
        !/value=/.test(page.url()) &&
        (await page.locator(".pj-slice > ul a").allInnerTexts()).some((t) =>
          /High/.test(t),
        ),
      page.url().replace(BASE, ""),
    );
    await picture(page, "slice-field.desk-light");
    // The menu open: 1440 light in Chrome, 390 dark in Safari's engine where the walk has it.
    for (const [b, width, dark, name] of [
      [chrome, 1440, false, "slice-menu.desk-light"],
      [
        safari ?? chrome,
        390,
        true,
        `slice-menu.phone-dark${safari === null ? "" : "-webkit"}`,
      ],
    ] as const) {
      const ctx = await b.newContext({
        viewport: { width, height: width === 390 ? 844 : 900 },
        colorScheme: dark ? "dark" : "light",
      });
      await ctx.addCookies([
        { name: "githost_session", value: session, url: BASE },
      ]);
      const p2 = await ctx.newPage();
      await p2.goto(BASE + page.url().replace(BASE, ""));
      await p2.waitForLoadState("load");
      await p2.locator(".pj-slice .pj-slice-h").click();
      await p2.locator(".pj-slice .pj-slice-menu a").first().waitFor();
      await picture(p2, name);
      await ctx.close();
    }
    await sliceTo("No slice");
    check(
      "and No slice takes the panel away",
      (await page.locator(".pj-slice").count()) === 0,
    );
    await page.goto(BASE + grouped);
    await menu(page, "vt-save-new");
    await page.fill("#vt-save-new-name", "By priority");
    await picture(page, "save-new.desk-light");
    await page.locator("#vt-save-new button[type=submit]").click();
    await page.waitForURL(/done=/);
    await page.waitForLoadState("load");
    const mine = new URL(page.url()).pathname;
    await page.goto(BASE + mine);
    check(
      "Save changes to new view keeps group, sums and slice",
      (await page.locator(".pj-ghead").count()) >= 3 &&
        (await page.locator(".pj-slice").count()) === 1 &&
        (await page.locator(".pj-ghead").allInnerTexts()).some((h) =>
          /13/.test(h),
        ) &&
        (await page.locator(".pj-unsaved").count()) === 0,
      mine,
    );
    await menu(page, "vt-rename");
    await page.fill("#vt-rename-name", "Weigh it up");
    await page.locator("#vt-rename button[type=submit]").click();
    await page.waitForURL(/done=/);
    await page.waitForLoadState("load");
    await page.goto(BASE + mine);
    check(
      "Rename keeps the slice",
      (await page.locator(".vt-tab").allInnerTexts()).some((t) =>
        t.includes("Weigh it up"),
      ) && (await page.locator(".pj-slice").count()) === 1,
    );
    await menu(page, "vt-dup");
    await page.locator("#vt-dup button[type=submit]").click();
    await page.waitForURL(/done=/);
    await page.waitForLoadState("load");
    const copy = new URL(page.url()).pathname;
    await page.goto(BASE + copy);
    check(
      "Duplicate copies group, sums and slice",
      copy !== mine &&
        (await page.locator(".pj-slice").count()) === 1 &&
        (await page.locator(".pj-ghead").count()) >= 3,
      copy,
    );
    await menu(page, "vt-delete");
    await picture(page, "delete-view.desk-light");
    await page.locator("#vt-delete button[type=submit]").click();
    await page.waitForURL(/done=/);
    await page.waitForLoadState("load");
    check(
      "Delete view takes only the view",
      !(await page.locator(".vt-tab").allInnerTexts()).some((t) =>
        t.includes("Copy of"),
      ) && (await itemsOf(main)).length === 7,
      await flash(page),
    );
    await page.goto(BASE + table);
    await choose(page, "vt-group", "Priority");
    await menu(page);
    await picture(page, "view-menu.desk-light");
    await page.locator("#vt-menu a:has-text('Discard changes')").click();
    await page.waitForLoadState("load");
    check(
      "Discard changes goes back to the view as saved",
      (await page.locator(".pj-ghead").count()) === 0 &&
        (await page.locator(".pj-unsaved").count()) === 0,
      page.url().replace(BASE, ""),
    );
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
    await to.click();
    await page.waitForTimeout(2500);
    await page.goto(BASE + board);
    const inCol = () =>
      page
        .locator(".pj-slot")
        .filter({ has: page.locator(".pj-col-name", { hasText: where }) })
        .locator(".pj-card")
        .allInnerTexts();
    check(
      `Move puts a card in ${where}`,
      (await inCol()).some((t) => t.includes(title)),
      title,
    );
    const from = page.locator(".pj-card").first();
    const dragged = (await from.locator("a").first().innerText()).trim();
    const a = (await from.boundingBox())!;
    const target = page.locator(".pj-col").nth(1);
    const b = (await target.boundingBox())!;
    await page.mouse.move(a.x + a.width / 2, a.y + a.height - 8);
    await page.mouse.down();
    await page.mouse.move(a.x + a.width / 2 + 12, a.y + a.height, { steps: 3 });
    await page.mouse.move(b.x + b.width / 2, b.y + 70, { steps: 12 });
    await picture(page, "board-dragging.desk-light");
    await page.mouse.up();
    await page.waitForTimeout(2500);
    await page.goto(BASE + board);
    check(
      "a card drags to the next column and stays",
      (await page.locator(".pj-col").nth(1).allInnerTexts())
        .join(" ")
        .includes(dragged),
      dragged,
    );
    await choose(page, "vt-columns", "Priority");
    check(
      "Column by changes the columns",
      (await cols()).includes("High"),
      await cols(),
    );
    await menu(page, "vt-sums");
    await page.locator("#vt-sums a", { hasText: "Estimate" }).click();
    await page.waitForURL(/sums=/);
    await page.waitForLoadState("load");
    check(
      "and Field sum totals each",
      (await page.locator(".pj-col-h").allInnerTexts()).some(
        (t) => /High/.test(t) && /13/.test(t),
      ),
      await page.locator(".pj-col-h").allInnerTexts(),
    );
    const add = page
      .locator(".pj-slot")
      .filter({ has: page.locator(".pj-col-name", { hasText: "Low" }) })
      .locator("details[data-pj-add]");
    await add.locator("summary").click();
    await add.locator("input[name=title]").fill("Paint the north pier");
    await add.locator("button.pj-add-go").click();
    await page.waitForTimeout(2500);
    const address = page
      .url()
      .replace(BASE, "")
      .replace(/[?&]done=[^&]*/, "");
    await page.goto(BASE + address);
    check(
      "Add item in a column takes its value",
      (
        await page
          .locator(".pj-slot")
          .filter({ has: page.locator(".pj-col-name", { hasText: "Low" }) })
          .allInnerTexts()
      )
        .join(" ")
        .includes("Paint the north pier"),
    );
    await four("board-priority", address);
    await save(page);
    // A limit on a column and lanes together: a phone's strip of column heads mustn't widen the page.
    const statusId = String((await fieldOf(main, "Status")).id);
    await page.goto(BASE + board);
    await page.waitForLoadState("load");
    const last = page.locator(".pj-col-top").last();
    await last.locator(".cm-b").click();
    await last.locator(".cm-menu button", { hasText: "Set limit" }).click();
    await last.locator("input[name=limit]").fill("1");
    await last.getByRole("button", { name: "Save limit" }).click();
    await page.waitForURL(/done=/);
    await page.waitForLoadState("load");
    const limited = board + "?group=" + statusId;
    const narrow = await context(session, { width: 390 });
    await narrow.page.goto(BASE + limited);
    await narrow.page.waitForLoadState("load");
    const size = await narrow.page.evaluate(() => ({
      over: document.documentElement.scrollWidth - innerWidth,
      strip: document.querySelector(".pj-heads.steered") !== null,
      limit: document.querySelector(".pj-heads .sr-only") !== null,
    }));
    check(
      "lanes with a column limit fit a phone",
      size.over <= 0 && size.strip && size.limit,
      size,
    );
    await narrow.ctx.close();
    await four("board-lanes-limit", limited);
    await four(
      "board-lanes",
      board + "?group=" + String((await fieldOf(main, "Status")).id),
    );
  });

  // A board in lanes by assignee: a card dropped in another person's lane is assigned to them.
  await section("people", async () => {
    await api("PUT", "/repos/rhea/harbor/collaborators/ines", {
      permission: "push",
    }).catch(() => undefined);
    const ic = await context(ines.session);
    await ic.page.goto(BASE + "/rhea/harbor/invitations");
    const yes = ic.page.getByRole("button", { name: /accept/i }).first();
    if ((await yes.count()) > 0) {
      await yes.click();
      await ic.page.waitForTimeout(1500);
    }
    await ic.ctx.close();
    for (const [n, who] of [
      [1, "rhea"],
      [2, "ines"],
      [3, "ines"],
    ] as const)
      await api("POST", `/repos/rhea/harbor/issues/${String(n)}/assignees`, {
        assignees: [who],
      });
    await page.waitForTimeout(3000);
    const at = await newView(main.path, "board");
    await choose(page, "vt-group", "Assignees");
    await save(page);
    const on = async (n: number): Promise<string[]> =>
      (await issueOf(n)).assignees.map((a) => a.login);
    const lane = (who: string) =>
      page
        .locator(".pj-lane")
        .filter({ has: page.locator(".pj-lane-h", { hasText: who }) });
    const card = (n: number) =>
      page.locator(".pj-card").filter({ hasText: ISSUES[n - 1]! });
    check(
      "there's a lane for each person",
      (await lane("rhea").count()) === 1 && (await lane("ines").count()) === 1,
      await page.locator(".pj-lane-h").allInnerTexts(),
    );
    await four("board-people", at);
    const drop = async (n: number, who: string, shot?: string) => {
      const c = card(n);
      await c.scrollIntoViewIfNeeded();
      const a = (await c.boundingBox())!;
      const b = (await lane(who).locator(".pj-cell").first().boundingBox())!;
      await page.mouse.move(a.x + a.width / 2, a.y + a.height - 8);
      await page.mouse.down();
      await page.mouse.move(a.x + a.width / 2 + 12, a.y + a.height, {
        steps: 3,
      });
      await page.mouse.move(b.x + b.width / 2, b.y + b.height - 12, {
        steps: 12,
      });
      if (shot !== undefined) await picture(page, shot);
      await page.mouse.up();
      await page.waitForTimeout(2500);
    };
    await drop(1, "ines", "people-dragging.desk-light");
    check(
      "dropping a card in another person's lane assigns it to them",
      same(await on(1), ["ines"]),
      await on(1),
    );
    check(
      "and says so",
      (await flash(page)).some((t) =>
        /assigned it to ines in place of rhea/.test(t),
      ),
      await flash(page),
    );
    check(
      "and the card stays there without a reload",
      (await lane("ines").innerText()).includes(ISSUES[0]!),
    );
    await picture(page, "people-dropped.desk-light");
    await page.waitForTimeout(2500);
    await page.locator(".pj-undo button").first().click();
    await page.waitForTimeout(2500);
    check("Undo gives it back", same(await on(1), ["rhea"]), [
      await on(1),
      await flash(page),
    ]);
    await card(2).locator(".pj-move-b").click();
    await picture(page, "people-menu.desk-light");
    await page
      .locator(".pj-move-menu:visible button[name=lane]", { hasText: "No one" })
      .click();
    await page.waitForTimeout(2500);
    check("the menu's No one takes it off them", (await on(2)).length === 0, [
      await on(2),
      await flash(page),
    ]);
    await page.waitForTimeout(2500);
    await card(3).locator(".pj-move-b").click();
    await page.locator(".pj-move-menu:visible button[name=to]").last().click();
    await page.waitForTimeout(2500);
    check(
      "moving to a column leaves who it's assigned to",
      same(await on(3), ["ines"]),
      [await on(3), await flash(page)],
    );
  });

  // Lanes by parent issue, and a filter for what's assigned to whoever is looking.
  await section("mine", async () => {
    await api("POST", "/repos/rhea/harbor/issues/4/assignees", {
      assignees: ["rhea"],
    });
    const sub = await issueOf(5);
    await api("POST", "/repos/rhea/harbor/issues/6/sub_issues", {
      sub_issue_id: sub.id,
    });
    await page.waitForTimeout(3000);
    const at = await newView(main.path, "board");
    await choose(page, "vt-group", "Parent issue");
    const under = page
      .locator(".pj-lane")
      .filter({ has: page.locator(".pj-lane-h", { hasText: ISSUES[5]! }) });
    check(
      "Group by Parent issue gives a parent its lane, with its sub-issue in it",
      (await under.count()) === 1 &&
        (await under.innerText()).includes(ISSUES[4]!),
      await page.locator(".pj-lane-h").allInnerTexts(),
    );
    await four("board-parent", page.url().replace(BASE, ""));
    const seen = async (p: Page) => {
      await p.goto(BASE + at + "?filter=" + encodeURIComponent("assignee:@me"));
      await p.waitForLoadState("load");
      return (await p.locator(".pj-card").allInnerTexts()).map(
        (t) => ISSUES.findIndex((i) => t.includes(i)) + 1,
      );
    };
    const mine = await seen(page);
    const real: number[] = [];
    for (let n = 1; n <= ISSUES.length; n++)
      if ((await issueOf(n)).assignees.some((x) => x.login === "rhea"))
        real.push(n);
    check(
      "assignee:@me shows what's assigned to whoever is looking, and nothing else",
      mine.length > 0 &&
        same(
          [...mine].sort((a, b) => Number(a) - Number(b)),
          real,
        ),
      [mine, real],
    );
    // On a phone, a board the filter has left a card or two opens on a column holding one, not on an empty first.
    // Their cards in Done, so the columns before it are empty under the filter.
    const st = await fieldOf(main, "Status");
    const doneId = optionOf(st, "Done")?.id;
    for (const it of (await itemsOf(main)).filter((i) =>
      real.includes(i.content?.number ?? 0),
    ))
      await api("PATCH", `${main.rest}/items/${String(it.id)}`, {
        fields: [{ id: st.id, value: doneId }],
      });
    const plain = await newView(main.path, "board");
    const { ctx: small, page: sp } = await context(session, {
      width: 390,
      dark: true,
    });
    await sp.goto(
      BASE + plain + "?filter=" + encodeURIComponent("assignee:@me"),
    );
    await sp.waitForLoadState("load");
    const first = await sp.locator(".pj-cols").evaluate((box) => {
      const frame = box.getBoundingClientRect();
      // The column most in view (a last column can't snap flush left: the one before it peeks in).
      const seen = (s: HTMLElement) => {
        const r = s.getBoundingClientRect();
        return Math.min(r.right, frame.right) - Math.max(r.left, frame.left);
      };
      const slot = [
        ...box.querySelectorAll<HTMLElement>(":scope > .pj-slot"),
      ].sort((a, b) => seen(b) - seen(a))[0];
      return {
        name: slot?.querySelector(".pj-col-name")?.textContent ?? null,
        cards: slot?.querySelectorAll(".pj-card").length ?? 0,
        firstEmpty:
          (box.querySelector(".pj-slot")?.querySelectorAll(".pj-card").length ??
            0) === 0,
      };
    });
    await picture(sp, "board-mine.phone-dark");
    check(
      "a filtered board on a phone opens on a column with a card, past the empty ones",
      first.cards > 0 && first.firstEmpty && first.name === "Done",
      first,
    );
    await small.close();
    // A column hidden while it's empty is named without a count: a zero is never shown.
    await page.goto(
      BASE + plain + "?filter=" + encodeURIComponent("assignee:@me"),
    );
    await page.waitForLoadState("load");
    await page.getByRole("button", { name: /Column “In Progress”/ }).click();
    await page.getByRole("button", { name: "Hide from view" }).click();
    await page.waitForLoadState("load");
    const hiddenRows = (
      await page.locator(".hc li .hc-name").allInnerTexts()
    ).map((t) => t.trim());
    check(
      "an empty hidden column is named without a count",
      hiddenRows.includes("In Progress"),
      hiddenRows,
    );
    await four(
      "board-hidden-empty",
      new URL(page.url()).pathname + new URL(page.url()).search,
    );
  });

  // The board's "+": every column of its field, shown or hidden from here, and a new one.
  await section("addcol", async () => {
    const board = await newView(main.path, "board");
    const plus = page.getByRole("button", {
      name: "Add a column, or show a hidden one",
    });
    await plus.click();
    const menu = page.locator(".ac-menu");
    const rows = async () =>
      await menu
        .locator(".menu-item[aria-pressed]")
        .evaluateAll((bs) =>
          bs.map((b) => [b.textContent.trim(), b.getAttribute("aria-pressed")]),
        );
    check(
      "the + lists every column of the field, each pressed while it's shown",
      same(
        (await rows()).map((r) => r[0]),
        ["No Status", "Todo", "In Progress", "Done"],
      ) && (await rows()).every((r) => r[1] === "true"),
      await rows(),
    );
    await four("add-column-menu", board, session, async (p) => {
      await p
        .getByRole("button", { name: "Add a column, or show a hidden one" })
        .click();
    });
    await menu.getByRole("button", { name: "Todo" }).click();
    await page.waitForLoadState("load");
    const heads = async () =>
      (
        await page.locator(".pj-cols > .pj-slot .pj-col-name").allInnerTexts()
      ).map((t) => t.trim());
    check(
      "pressing a shown column hides it",
      !(await heads()).includes("Todo") &&
        (await page.locator(".hc li").allInnerTexts()).some((t) =>
          /Todo/.test(t),
        ),
      await heads(),
    );
    await plus.click();
    check(
      "and it's no longer pressed",
      (await rows()).find((r) => r[0] === "Todo")?.[1] === "false",
      await rows(),
    );
    await menu.getByRole("button", { name: "Todo" }).click();
    await page.waitForLoadState("load");
    check(
      "pressing it again shows it where it was",
      same(await heads(), ["No Status", "Todo", "In Progress", "Done"]),
      await heads(),
    );
    // New column: an option of Status at its end, in every view.
    await plus.click();
    await menu.getByRole("button", { name: "New column" }).click();
    const form = page.locator(".ac-form");
    await form.getByLabel("Name").fill("Blocked");
    await form.getByLabel("Red").check();
    await form.getByLabel(/Description/).fill("Waiting on someone else");
    await four("add-column-new", board, session, async (p) => {
      await p
        .getByRole("button", { name: "Add a column, or show a hidden one" })
        .click();
      await p
        .locator(".ac-menu")
        .getByRole("button", { name: "New column" })
        .click();
      await p.locator(".ac-form").getByLabel("Name").fill("Blocked");
    });
    await form.getByRole("button", { name: "Add column" }).click();
    await page.waitForLoadState("load");
    check(
      "New column adds it at the end of the board",
      (await heads()).at(-1) === "Blocked",
      [await heads(), await flash(page)],
    );
    const status = await fieldOf(main, "Status");
    const blocked = optionOf(status, "Blocked");
    check(
      "as an option of Status, with its color and description",
      blocked !== undefined &&
        blocked.color === "RED" &&
        /Waiting on someone else/.test(JSON.stringify(blocked.description)),
      blocked,
    );
    await four("add-column-added", board);
    await plus.click();
    await menu.getByRole("button", { name: "New column" }).click();
    await form.getByLabel("Name").fill("blocked");
    await form.getByRole("button", { name: "Add column" }).click();
    await page.waitForLoadState("load");
    check(
      "a name it has already is refused, and nothing is added",
      (await heads()).filter((h) => /blocked/i.test(h)).length === 1 &&
        (await flash(page)).some((t) => /already/.test(t)),
      [await heads(), await flash(page)],
    );
    // Hide every column but one: the last can't be hidden.
    for (const name of ["No Status", "Todo", "In Progress", "Done"]) {
      await plus.click();
      await menu.getByRole("button", { name }).click();
      await page.waitForLoadState("load");
    }
    await plus.click();
    check(
      "the last shown column can't be hidden",
      await menu.getByRole("button", { name: "Blocked" }).isDisabled(),
      await rows(),
    );
    await page.keyboard.press("Escape");
  });

  // A column's menu: Archive all (what the view shows in it, with Undo), and Delete (its option, from the field).
  // A table edited as a spreadsheet (TableKeys): after roadmap and table, whose fields and values it uses.
  await section("keys", async () => {
    const table = main.path + "/views/1";
    await page.goto(BASE + table);
    const cell = (row: number, field: string) =>
      page
        .locator(".pj-row")
        .nth(row)
        .getByLabel(new RegExp("^" + field + " of"));
    const active = () =>
      page.evaluate(() => {
        const a = document.activeElement;
        const td = a?.closest("td, th");
        return {
          tag: a?.tagName ?? "",
          label:
            td?.querySelector("[aria-label]")?.getAttribute("aria-label") ?? "",
          chosen: document.querySelectorAll("[aria-selected=true]").length,
        };
      });
    const priorities = () =>
      page
        .locator(".pj-row")
        .evaluateAll((rs) =>
          rs
            .slice(0, 5)
            .map(
              (r) =>
                r.querySelector<HTMLSelectElement>(
                  "select[aria-label^=Priority]",
                )?.selectedOptions[0]?.text ?? "",
            ),
        );
    const estimates = () =>
      page
        .locator(".pj-row")
        .evaluateAll((rs) =>
          rs
            .slice(0, 5)
            .map(
              (r) =>
                r.querySelector<HTMLInputElement>("input[aria-label^=Estimate]")
                  ?.value ?? "",
            ),
        );
    const settle = async (said: RegExp) => {
      await page
        .locator("[data-pj-flash]")
        .filter({ hasText: said })
        .waitFor({ timeout: 15000 });
      await page.waitForTimeout(400);
    };
    const before = await priorities();
    const was = await estimates();

    // One tab stop: Tab reaches the first row's title, and the arrows go from cell to cell.
    await page.locator(".pj-row").first().locator(".pj-t-title a").focus();
    for (
      let i = 0;
      i < 12 && !(await active()).label.startsWith("Priority");
      i++
    )
      await page.keyboard.press("ArrowRight");
    const onCell = await active();
    check(
      "the arrow keys move from cell to cell, onto a cell and not into its control",
      onCell.label.startsWith("Priority") && onCell.tag === "TD",
      onCell,
    );
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    check(
      "and down and back up",
      (await active()).label === onCell.label,
      await active(),
    );

    // Enter edits it, Escape gives the cell back.
    await page.keyboard.press("Enter");
    const editing = await active();
    // The first Escape closes the list, the browser's own; the arrows are the table's again either way.
    await page.keyboard.press("Escape");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    check(
      "Enter goes into the cell's control, and after Escape the arrows move between cells and change nothing",
      editing.tag === "SELECT" &&
        (await active()).tag === "TD" &&
        (await active()).label === onCell.label &&
        same(await priorities(), before),
      [editing, await active(), await priorities()],
    );

    // Copy, then Shift and the arrows choose down the column; a paste sets all of them in one write.
    const copied = await page.evaluate(() => {
      const dt = new DataTransfer();
      document.activeElement?.dispatchEvent(
        new ClipboardEvent("copy", {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        }),
      );
      return dt.getData("text/plain");
    });
    check("copy takes the cell's value as it reads", copied === before[0], [
      copied,
      before[0],
    ]);
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Shift+ArrowDown");
    check(
      "Shift and an arrow choose three cells down the column",
      (await active()).chosen === 3,
      await active(),
    );
    await picture(page, "keys-chosen.desk-light");
    const paste = (text: string) =>
      page.evaluate((t) => {
        const dt = new DataTransfer();
        dt.setData("text/plain", t);
        document.activeElement?.dispatchEvent(
          new ClipboardEvent("paste", {
            clipboardData: dt,
            bubbles: true,
            cancelable: true,
          }),
        );
      }, text);
    const top = () =>
      page
        .locator(".pj-table-wrap")
        .evaluate((t) => Math.round(t.getBoundingClientRect().top));
    const stood = await top();
    await paste("low");
    await settle(/Set Priority to Low on 3 items/);
    check(
      "the answer shows without moving the table",
      (await top()) === stood,
      [stood, await top()],
    );
    const pasted = await priorities();
    check(
      "a pasted name sets the three chosen cells, in one write",
      same(pasted.slice(0, 3), ["Low", "Low", "Low"]) &&
        same(pasted.slice(3), before.slice(3)),
      [pasted, await flash(page)],
    );
    check(
      "and the keys are back on the table",
      ["TD", "A"].includes((await active()).tag),
      await active(),
    );
    await picture(page, "keys-pasted.desk-light");
    // Undo by keys alone, and back on the cell they were on.
    const left = (await active()).label;
    const onUndo = () =>
      page.evaluate(
        () =>
          document.activeElement?.closest("[data-pj-flash]") != null &&
          document.activeElement.textContent.trim() === "Undo",
      );
    let tabs = 0;
    for (; tabs < 40 && !(await onUndo()); tabs++)
      await page.keyboard.press("Shift+Tab");
    check("Undo is reached by keyboard", await onUndo(), tabs);
    await page.keyboard.press("Enter");
    await settle(/Put Priority back on 3 items/);
    check(
      "and after it the keys are back on the cell they left",
      (await active()).label === left,
      [left, await active()],
    );
    check(
      "Undo puts back what each cell held",
      same(await priorities(), before),
      await priorities(),
    );

    // Someone changes one of them between a paste and its Undo: Undo leaves theirs alone, and says so.
    const toPriority = async () => {
      await page.locator(".pj-row").first().locator(".pj-t-title a").focus();
      for (
        let i = 0;
        i < 12 && !(await active()).label.startsWith("Priority");
        i++
      )
        await page.keyboard.press("ArrowRight");
    };
    const pf = await fieldOf(main, "Priority");
    const theirs = async (row: number, name: string) => {
      const id = await page
        .locator(".pj-row")
        .nth(row)
        .getAttribute("data-item");
      await api("PATCH", `${main.rest}/items/${String(id)}`, {
        fields: [{ id: pf.id, value: optionOf(pf, name)?.id }],
      });
    };
    await toPriority();
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Shift+ArrowDown");
    await paste("low");
    await settle(/Set Priority to Low on 3 items/);
    // Neither what the paste set nor what its Undo would put back, whichever sections ran before.
    const changed = before[1] === "Medium" ? "High" : "Medium";
    await theirs(1, changed);
    await page.locator("[data-pj-flash] button", { hasText: "Undo" }).click();
    await settle(/Put Priority back on 2 items/);
    check(
      "Undo leaves what someone changed since the paste, and says so",
      same((await priorities()).slice(0, 3), [before[0], changed, before[2]]) &&
        (await flash(page)).some((t) =>
          /“.+” wasn't put back: someone changed it since\./.test(t),
        ),
      [await priorities(), await flash(page)],
    );
    await picture(page, "keys-undo-left.desk-light");
    // The page as drawn, and a change it hasn't seen: a paste doesn't write over that either.
    await theirs(0, "Low");
    await toPriority();
    await paste("Medium");
    await settle(/“.+” wasn't changed: someone changed it after you opened/);
    check(
      "a paste leaves a cell someone changed since the page was drawn, and shows theirs",
      (await priorities())[0] === "Low",
      [await priorities(), await flash(page)],
    );
    // Cells chosen, and what a paste says, as a person sees them at each width and theme.
    const choose = async (p: Page) => {
      await p.locator(".pj-row").first().locator(".pj-t-title a").focus();
      for (
        let i = 0;
        i < 12 &&
        !(
          await p.evaluate(
            () =>
              document.activeElement
                ?.closest("td")
                ?.querySelector("[aria-label]")
                ?.getAttribute("aria-label") ?? "",
          )
        ).startsWith("Priority");
        i++
      )
        await p.keyboard.press("ArrowRight");
      await p.keyboard.press("Shift+ArrowDown");
    };
    await four("keys-cells", table, session, choose);
    // Scrolled sideways on a phone, each row still says which item it is.
    const phone = await context(session, { width: 390, touch: true });
    await phone.page.goto(BASE + table);
    await phone.page.waitForLoadState("load");
    const kept = await phone.page.locator(".pj-table-wrap").evaluate((t) => {
      t.scrollLeft = t.scrollWidth;
      const title = t.querySelector(".pj-row .pj-t-title");
      return [
        t.scrollLeft,
        Math.round(
          (title?.getBoundingClientRect().left ?? -1) -
            t.getBoundingClientRect().left,
        ),
      ];
    });
    check(
      "on a phone the title stays as the table scrolls sideways",
      kept[0]! > 0 && kept[1]! >= 0 && kept[1]! <= 2,
      kept,
    );
    await picture(phone.page, "keys-sideways.phone-light");
    await phone.ctx.close();
    let turn = 0;
    await four("keys-said", table, session, async (p) => {
      await choose(p);
      await p.evaluate(
        (t) => {
          const dt = new DataTransfer();
          dt.setData("text/plain", t);
          document.activeElement?.dispatchEvent(
            new ClipboardEvent("paste", {
              clipboardData: dt,
              bubbles: true,
              cancelable: true,
            }),
          );
        },
        turn++ % 2 === 0 ? "High" : "Low",
      );
      await p
        .locator("[data-pj-flash]")
        .filter({ hasText: /Set Priority/ })
        .waitFor({ timeout: 15000 });
      await p.waitForTimeout(400);
      const clear = await p.evaluate(() => {
        const was = scrollY;
        scrollTo(0, document.documentElement.scrollHeight);
        const bottom = (sel: string) =>
          [...document.querySelectorAll(sel)].at(-1)?.getBoundingClientRect()
            .bottom ?? Infinity;
        const said =
          document.querySelector("[data-pj-flash]")?.getBoundingClientRect()
            .top ?? -1;
        const at = [bottom(".pj-row"), bottom(".pj-add-tr"), said];
        scrollTo(0, was);
        return at;
      });
      check(
        "scrolled to the end, the answer covers neither the last row nor Add item",
        clear[0]! <= clear[2]! && clear[1]! <= clear[2]!,
        clear,
      );
    });
    for (const row of [0, 1]) await theirs(row, before[row] ?? "");
    await page.goto(BASE + table);

    // What wasn't done stays said until it's dismissed.
    await toPriority();
    await theirs(0, before[0] === "High" ? "Low" : "High");
    await paste("Medium");
    await settle(/“.+” wasn't changed: someone changed it after you opened/);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    const answer = page.locator("[data-pj-flash] .flash");
    check(
      "a paste refused says so, and goes on saying it as the keys move",
      await answer.isVisible(),
      await flash(page),
    );
    await picture(page, "keys-refused.desk-light");
    await page.getByRole("button", { name: "Dismiss" }).click();
    check(
      "until it's dismissed, with the keys back on their cell",
      (await answer.count()) === 0 &&
        (await active()).label.startsWith("Priority"),
      await active(),
    );
    await theirs(0, before[0] ?? "");
    await page.goto(BASE + table);

    // A name that isn't an option pastes nothing.
    await toPriority();
    await paste("Someday");
    await page.waitForTimeout(800);
    check(
      "a value that isn't the field's pastes nothing, and says why",
      same(await priorities(), before) &&
        /isn't one of Priority's options/.test(
          await page.locator("#pj-live").innerText(),
        ),
      await page.locator("#pj-live").innerText(),
    );

    // Several lines fill down; Delete clears the chosen cells.
    await page.keyboard.press("ArrowRight");
    check(
      "the next column is Estimate",
      (await active()).label.startsWith("Estimate"),
      await active(),
    );
    await paste("13\n21\n");
    await settle(/Set Estimate on 2 items/);
    check(
      "lines pasted fill down from the cell, one a row",
      same((await estimates()).slice(0, 2), ["13", "21"]),
      await estimates(),
    );
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Delete");
    await settle(/Cleared Estimate on 2 items/);
    check(
      "Delete clears the chosen cells together",
      same((await estimates()).slice(0, 2), ["", ""]),
      await estimates(),
    );
    await page.locator("[data-pj-flash] button", { hasText: "Undo" }).click();
    await settle(/Put Estimate back on 2 items/);
    check(
      "and Undo brings back what they held before it",
      same((await estimates()).slice(0, 2), ["13", "21"]),
      await estimates(),
    );

    // Typing into a number cell starts editing it; Enter saves.
    await page.keyboard.press("5");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(1800);
    const typed = await estimates();
    check(
      "typing on a cell edits it, and Enter keeps it",
      typed.slice(0, 2).includes("5"),
      typed,
    );
    // The first rows back as the table section left them, for the sections after this one.
    for (const [i, n] of was.slice(0, 2).entries()) {
      await cell(i, "Estimate").fill(n);
      await cell(i, "Estimate").press("Tab");
      await page.waitForTimeout(1500);
    }

    // A heading dragged along the row reorders the columns, unsaved.
    await page.goto(BASE + table);
    const heads = async () =>
      (await page.locator(".pj-table thead th").allInnerTexts())
        .map((t) => t.trim())
        .filter((t) => t !== "");
    const order = await heads();
    const from = page
      .locator(".pj-table thead th[data-field]", { hasText: "Estimate" })
      .locator(".hm-b");
    const onto = page.locator(".pj-table thead th[data-field]", {
      hasText: "Priority",
    });
    const a = await from.boundingBox(),
      b = await onto.boundingBox();
    if (a !== null && b !== null) {
      await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
      await page.mouse.down();
      await page.mouse.move(a.x - 20, a.y + a.height / 2, { steps: 4 });
      await page.mouse.move(b.x + 4, b.y + b.height / 2, { steps: 6 });
      await picture(page, "keys-heading-drag.desk-light");
      await page.mouse.up();
      await page.waitForURL(/fields=/);
      await page.waitForLoadState("load");
    }
    const now = await heads();
    check(
      "a heading dragged before another moves its column there, as an unsaved change",
      now.indexOf("Estimate") === now.indexOf("Priority") - 1 &&
        order.indexOf("Estimate") > order.indexOf("Priority") &&
        (await page.locator(".pj-unsaved").count()) > 0,
      [order, now],
    );
    check(
      "and its menu didn't open on the way",
      (await page.locator(".pj-table thead [popover]:popover-open").count()) ===
        0,
    );
  });

  // A multi-select: made on its page, its options chosen by keys and pointer, copied, pasted, grouped.
  await section("multi", async () => {
    const made = await newProject("Harbor areas", [
      "rhea/harbor#1",
      "rhea/harbor#2",
      "rhea/harbor#3",
    ]);
    const table = made.path + "/views/1";
    await page.goto(BASE + table);
    await page.goto(
      BASE +
        ((await page
          .locator("a[href*='/settings/fields/new']")
          .first()
          .getAttribute("href")) ?? ""),
    );
    const fill = async (p: Page) => {
      await p.getByLabel("Name", { exact: true }).fill("Areas");
      await p.locator("input[name=type][value=MULTI_SELECT]").check();
      await p.locator("#pfn-options").fill("Docks\nTides\nTicketing\nSafety");
    };
    const asked = page.url().slice(BASE.length);
    await four("multi-new", asked, session, async (p) => {
      await fill(p);
      await p.locator("#pfn-options").scrollIntoViewIfNeeded();
    });
    await fill(page);
    await page.getByRole("button", { name: "Add field" }).click();
    await page.waitForURL((u) => !u.pathname.endsWith("/fields/new"));
    await page.waitForLoadState("load");
    const at = page.url().slice(BASE.length);
    const buttons = (p: Page) => p.locator("[data-pj-multi='Areas'] .pjm-b");
    const held = () =>
      buttons(page).evaluateAll((bs) =>
        bs.map((b) =>
          [...b.querySelectorAll(".pjm-one")]
            .map((o) => o.textContent.trim())
            .join(", "),
        ),
      );
    check(
      "a multi-select is made with its options, and its column is shown",
      same(await held(), ["", "", ""]),
      [at, await held(), await flash(page)],
    );
    const settle = async (said: RegExp) => {
      await page
        .locator("[data-pj-flash]")
        .filter({ hasText: said })
        .waitFor({ timeout: 15000 });
      await page.waitForTimeout(400);
    };
    const open = (p: Page) =>
      p.locator("[data-pj-multi] [popover]:popover-open");

    // By pointer: the list stays open while boxes are checked, and closing it saves them together.
    let writes = 0;
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url().includes(made.path)) writes++;
    });
    await buttons(page).first().click();
    await open(page).getByText("Tides").click();
    await open(page).getByText("Docks").click();
    check("nothing is saved while its list is open", writes === 0, writes);
    await page.locator("h1").first().click();
    await settle(/Set Areas/);
    check(
      "closing the list sets both options in one write, in the field's order",
      same((await held())[0], "Docks, Tides") && writes === 1,
      [await held(), writes, await flash(page)],
    );

    // By keys: to the cell, Enter opens, the arrows move, Space checks, Enter saves and gives it back.
    const label = () =>
      page.evaluate(
        () =>
          document.activeElement
            ?.closest("td")
            ?.querySelector("[aria-label]")
            ?.getAttribute("aria-label") ?? "",
      );
    const toAreas = async () => {
      await page.locator(".pj-row").first().locator(".pj-t-title a").focus();
      for (let i = 0; i < 12 && !(await label()).startsWith("Areas"); i++)
        await page.keyboard.press("ArrowRight");
    };
    await toAreas();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await open(page).waitFor();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Space");
    await picture(page, "multi-open-keys.desk-light");
    await page.keyboard.press("Enter");
    await settle(/Set Areas/);
    check(
      "by keys alone, Enter, the arrows and Space choose an option and Enter saves it",
      same(await held(), ["Docks, Tides", "Ticketing", ""]),
      await held(),
    );
    const back = await page.evaluate(
      () => document.activeElement?.closest("td")?.tagName ?? "",
    );
    check("and the keys are back on the table", back === "TD", [
      back,
      await label(),
    ]);
    const before = writes;
    await toAreas();
    await page.keyboard.press("Enter");
    await open(page).waitFor();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(800);
    check(
      "Escape closes a list nothing was changed in, and writes nothing",
      (await open(page).count()) === 0 && writes === before,
      [writes - before, await label()],
    );

    // Copied as names, and pasted over two cells in one write; Undo gives each back its own.
    await toAreas();
    const copied = await page.evaluate(() => {
      const dt = new DataTransfer();
      document.activeElement?.dispatchEvent(
        new ClipboardEvent("copy", {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        }),
      );
      return dt.getData("text/plain");
    });
    const paste = (text: string) =>
      page.evaluate((t) => {
        const dt = new DataTransfer();
        dt.setData("text/plain", t);
        document.activeElement?.dispatchEvent(
          new ClipboardEvent("paste", {
            clipboardData: dt,
            bubbles: true,
            cancelable: true,
          }),
        );
      }, text);
    check(
      "a copied cell is its options' names",
      copied === "Docks, Tides",
      copied,
    );
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Shift+ArrowDown");
    await paste(copied);
    await settle(/Set Areas .*on 2 items/);
    check(
      "pasted over two cells, both hold them",
      same(await held(), ["Docks, Tides", "Docks, Tides", "Docks, Tides"]),
      [await held(), await flash(page)],
    );
    await page.locator("[data-pj-flash] button", { hasText: "Undo" }).click();
    await settle(/Put Areas back on 2 items/);
    check(
      "and Undo puts back what each held",
      same(await held(), ["Docks, Tides", "Ticketing", ""]),
      await held(),
    );
    await toAreas();
    await paste("Docks, Cranes");
    await page.waitForTimeout(800);
    check(
      "a name that isn't an option pastes nothing, and says which",
      same((await held())[0], "Docks, Tides") &&
        /“Cranes” isn't one of Areas's options/.test(
          await page.locator("#pj-live").innerText(),
        ),
      await page.locator("#pj-live").innerText(),
    );

    await four("multi-table", at);
    await four("multi-open", at, session, async (p) => {
      await buttons(p).first().scrollIntoViewIfNeeded();
      await buttons(p).first().click();
      await open(p).waitFor();
    });

    // On a phone, the tap that opens it leaves its row "hovered": the row's other controls stay quiet,
    // so none peeks out from under the title as a stray edge.
    {
      const { ctx, page: p } = await context(session, {
        width: 390,
        touch: true,
      });
      await p.goto(BASE + at);
      await p.waitForLoadState("load");
      await buttons(p).first().scrollIntoViewIfNeeded();
      await buttons(p).first().tap();
      await open(p).waitFor();
      const edges = await buttons(p)
        .first()
        .evaluate((b) =>
          [
            ...(b
              .closest(".pj-row")
              ?.querySelectorAll(".pj-set-s, .pj-set-i") ?? []),
          ].map((c) => getComputedStyle(c).borderTopColor),
        );
      check(
        "on a phone, opening it leaves the row's other controls without an edge",
        edges.length > 0 && edges.every((c) => c === "rgba(0, 0, 0, 0)"),
        edges,
      );
      await picture(p, "multi-open-touch.phone-light");
      await ctx.close();
    }

    // Grouped by it, an item is under each option it holds.
    await page.goto(BASE + at);
    await choose(page, "vt-group", "Areas");
    const under = await page.evaluate(() => {
      const out: Record<string, number> = {};
      let name = "";
      for (const e of document.querySelectorAll(".pj-ghead, .pj-row"))
        if (e.matches(".pj-ghead"))
          out[
            (name = e.querySelector(".pj-hn-name")?.textContent.trim() ?? "?")
          ] = 0;
        else out[name] = (out[name] ?? 0) + 1;
      return out;
    });
    check(
      "grouped by it, an item is in the group of each option it holds",
      under["Docks"] === 1 && under["Tides"] === 1 && under["Ticketing"] === 1,
      under,
    );
    await four("multi-grouped", page.url().slice(BASE.length));
    const areasId = String((await fieldOf(made, "Areas")).id);
    await four("multi-field", `${made.path}/settings/fields/${areasId}`);

    // A board's columns are a single select's or an iteration's, so its menu doesn't offer Areas. An
    // address that asks for it anyway shows the board as saved, saying why, not an error page.
    const odd = await page.goto(
      `${BASE}${table}?layout=board&columns=${areasId}`,
    );
    const said = await page.locator("[data-pj-flash]").innerText();
    check(
      "a board's address with columns by a multi-select shows the view as saved, saying why",
      odd?.status() === 200 &&
        /can't do: a board's columns are a single select's or an iteration's, not Areas/.test(
          said,
        ),
      [odd?.status(), said],
    );
    await picture(page, "multi-board-columns-refused.desk-light");

    // Without JavaScript, the list opens and its Set button saves.
    const plain = await chrome.newContext({
      viewport: { width: 1440, height: 900 },
      javaScriptEnabled: false,
    });
    await plain.addCookies([
      { name: "githost_session", value: session, url: BASE },
    ]);
    const bare = await plain.newPage();
    await bare.goto(BASE + at);
    await buttons(bare).nth(2).click();
    const list = bare.locator("[data-pj-multi='Areas'] [popover]").nth(2);
    await list.getByText("Safety").click();
    await list.getByRole("button", { name: /^Set/ }).click();
    await bare.waitForLoadState("load");
    const saved = (await buttons(bare).nth(2).innerText()).trim();
    check("without JavaScript, its Set button saves", saved === "Safety", [
      saved,
      bare.url(),
    ]);
    await plain.close();
  });
  await section("colmenu", async () => {
    const st = await fieldOf(main, "Status");
    const optId = (n: string) => optionOf(st, n)?.id;
    const live = () => itemsOf(main);
    const two = (await live()).slice(0, 2);
    // Only these two there, whatever the sections before left in it.
    for (const it of await live())
      await api("PATCH", `${main.rest}/items/${String(it.id)}`, {
        fields: [
          {
            id: st.id,
            value: two.some((t) => t.id === it.id)
              ? optId("In Progress")
              : optId("Todo"),
          },
        ],
      });
    const board = await newView(main.path, "board");
    const col = (name: string) =>
      page.locator(".pj-cols > .pj-slot").filter({
        has: page.locator(".pj-col-name", {
          hasText: new RegExp(`^${name}$`),
        }),
      });
    const cards = async (name: string) => col(name).locator(".pj-card").count();
    const menuOf = (name: string) =>
      page.getByRole("button", {
        name: `Column “${name}”: limit, details, hiding, archiving and deleting`,
      });
    check(
      "In Progress holds the two items",
      (await cards("In Progress")) === 2,
      await cards("In Progress"),
    );
    await menuOf("In Progress").click();
    await four("column-menu-whole", board, session, async (p) => {
      await p
        .getByRole("button", {
          name: "Column “In Progress”: limit, details, hiding, archiving and deleting",
        })
        .click();
    });
    await page.getByRole("button", { name: "Archive all…" }).click();
    const archive = page.getByRole("button", { name: "Archive 2 items" });
    check("Archive all asks first, naming how many", await archive.isVisible());
    await four("column-archive-ask", board, session, async (p) => {
      await p
        .getByRole("button", {
          name: "Column “In Progress”: limit, details, hiding, archiving and deleting",
        })
        .click();
      await p.getByRole("button", { name: "Archive all…" }).click();
    });
    await archive.click();
    await page.waitForLoadState("load");
    const left = (await live()).map((i) => i.id);
    check(
      "Archive all archives the column's items, and says so",
      (await cards("In Progress")) === 0 &&
        two.every((i) => !left.includes(i.id)) &&
        (await flash(page)).some((t) =>
          /Archived 2 items from “In Progress”/.test(t),
        ),
      [await cards("In Progress"), await flash(page)],
    );
    await four(
      "column-archived",
      new URL(page.url()).pathname + new URL(page.url()).search,
    );
    await page.waitForTimeout(2500);
    await page.locator(".pj-undo button").first().click();
    await page.waitForTimeout(2500);
    await page.goto(BASE + board);
    await page.waitForLoadState("load");
    const restored = (await live()).map((i) => i.id);
    check(
      "Undo brings them back to the column",
      (await cards("In Progress")) === 2 &&
        two.every((i) => restored.includes(i.id)),
      [await cards("In Progress"), restored.length],
    );
    // Delete: Status loses the option in every view, and its items have no Status.
    await menuOf("In Progress").click();
    await page.getByRole("button", { name: "Delete…" }).click();
    await four("column-delete-ask", board, session, async (p) => {
      await p
        .getByRole("button", {
          name: "Column “In Progress”: limit, details, hiding, archiving and deleting",
        })
        .click();
      await p.getByRole("button", { name: "Delete…" }).click();
    });
    await page.getByRole("button", { name: "Delete column" }).click();
    await page.waitForLoadState("load");
    const after = await fieldOf(main, "Status");
    const names = (after.options ?? []).map(nameIs);
    check(
      "Delete takes the option out of Status, and the column off the board",
      !names.includes("In Progress") &&
        (await col("In Progress").count()) === 0 &&
        (await flash(page)).some((t) =>
          /Deleted the column “In Progress”/.test(t),
        ),
      [names, await flash(page)],
    );
    const back = (await live()).filter((i) => two.some((t) => t.id === i.id));
    check(
      "and its items have no Status now",
      back.length === 2 &&
        back.every(
          (i) => !JSON.stringify(i.fields ?? []).includes("In Progress"),
        ),
      back.map((i) => i.fields),
    );
    await four("column-deleted", board);
  });

  // Export view data: the view as drawn, unsaved changes too, as a CSV file.
  await section("export", async () => {
    const t = await newView(main.path, "table");
    const at = `${t}?filter=${encodeURIComponent("is:issue")}`;
    await page.goto(BASE + at);
    await page.waitForLoadState("load");
    await page
      .locator(".vt-menu-b, [popovertarget=vt-menu]")
      .first()
      .click()
      .catch(() => undefined);
    const link = page.getByRole("link", { name: "Export view data" });
    const to = await link.getAttribute("href");
    check(
      "the view menu offers Export view data, with the address's filter",
      to !== null && /\/export\?/.test(to) && to.includes("filter="),
      to,
    );
    await four("export-menu", at, session, async (p) => {
      await p
        .locator(".vt-menu-b, [popovertarget=vt-menu]")
        .first()
        .click()
        .catch(() => undefined);
    });
    const got = await page.request.get(BASE + (to ?? ""));
    const text = await got.text();
    const lines = text
      .replace(/^\uFEFF/, "")
      .trim()
      .split("\r\n");
    check(
      "it answers a CSV file named for the Project and view",
      got.status() === 200 &&
        /text\/csv/.test(got.headers()["content-type"] ?? "") &&
        /attachment; filename=.*\.csv/.test(
          got.headers()["content-disposition"] ?? "",
        ),
      [
        got.status(),
        got.headers()["content-type"],
        got.headers()["content-disposition"],
      ],
    );
    const items = (await itemsOf(main)).filter(
      (i) => i.content_type === "Issue",
    );
    check(
      "a heading, then each issue the filter shows, and no draft",
      /^Title,URL/.test(lines[0] ?? "") &&
        lines.length - 1 === items.length &&
        lines.slice(1).every((l) => /\/rhea\/harbor\/issues\/\d+/.test(l)),
      [lines[0], lines.length - 1, items.length],
    );
    // Signed out, the export of this private Project answers as its view does, and sends no file.
    const bare = (u: string) => fetch(BASE + u, { redirect: "manual" });
    const csvOf = (r: Response) =>
      /text\/csv/.test(r.headers.get("content-type") ?? "");
    const [out, seen] = await Promise.all([bare(to ?? ""), bare(at)]);
    check(
      "signed out, the export answers as the view itself does, and sends no file",
      out.status === seen.status && !csvOf(out),
      [out.status, seen.status, out.headers.get("location")],
    );
  });

  // A group folds to its heading, in a table and in a board's lanes, and stays folded through a reload.
  await section("fold", async () => {
    const fs = await fieldsOf(main);
    const id = (n: string) => String(fs.find((f) => f.name === n)?.id);
    const t = (await newView(main.path, "table")) + `?group=${id("Status")}`;
    await page.goto(BASE + t);
    await page.waitForLoadState("load");
    const first = page.locator("tbody.pj-g").first();
    const rowsIn = async () => first.locator("tr.pj-row:visible").count();
    const had = await rowsIn();
    const fold = first.locator("button[data-fold]");
    check(
      "a table's group has a fold, open",
      had > 0 && (await fold.getAttribute("aria-expanded")) === "true",
      had,
    );
    await fold.click();
    check(
      "folding hides its rows and keeps its heading",
      (await rowsIn()) === 0 &&
        (await first.locator(".pj-ghead").isVisible()) &&
        (await fold.getAttribute("aria-expanded")) === "false",
      await rowsIn(),
    );
    await page.reload();
    await page.waitForLoadState("load");
    check(
      "and it stays folded through a reload",
      (await rowsIn()) === 0,
      await rowsIn(),
    );
    await four("fold-table", t, session, async (p) => {
      await p.locator("tbody.pj-g button[data-fold]").first().click();
    });
    await fold.click();
    check(
      "unfolding shows them again",
      (await rowsIn()) === had,
      await rowsIn(),
    );
    const b = (await newView(main.path, "board")) + `?group=${id("Assignees")}`;
    await page.goto(BASE + b);
    await page.waitForLoadState("load");
    const lane = page.locator(".pj-lane").first();
    const cards = async () => lane.locator(".pj-card:visible").count();
    const before = await cards();
    await lane.locator("button[data-fold]").click();
    check(
      "a board's lane folds to its heading",
      before > 0 &&
        (await cards()) === 0 &&
        (await lane.locator(".pj-lane-h").isVisible()),
      [before, await cards()],
    );
    await four("fold-board", b, session, async (p) => {
      await p.locator(".pj-lane button[data-fold]").first().click();
    });
  });

  // Status updates: posted from the header's Add status update, shown beside the title, edited and deleted.
  await section("status", async () => {
    const view = main.path + "/views/1";
    const updates = main.path + "/updates";
    await page.goto(BASE + view);
    await page.waitForLoadState("load");
    const add = page
      .locator(".pj-head")
      .getByRole("link", { name: "Add status update" });
    check(
      "a Project with no update offers its writer Add status update",
      await add.isVisible(),
    );
    await add.click();
    await page.waitForLoadState("load");
    await four("status-empty", updates);
    const form = page.locator("form#new");
    await form.getByLabel("At risk").check();
    const target = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
    await form.getByLabel("Target date").fill(target);
    await form
      .getByLabel(/Note/)
      .fill(
        "The ferry slip is **late**: the pilings come in two weeks after we planned.",
      );
    await four("status-form", updates, session, async (p) => {
      const f = p.locator("form#new");
      await f.getByLabel("At risk").check();
      await f.getByLabel(/Note/).fill("The ferry slip is **late**.");
    });
    await form.getByRole("button", { name: "Post update" }).click();
    await page.waitForLoadState("load");
    const rows = page.locator(".psu-row");
    check(
      "Post update lists it, with its status, note and writer",
      (await rows.count()) === 1 &&
        /At risk/.test(await rows.first().innerText()) &&
        (await rows.first().locator(".psu-body strong").innerText()) ===
          "late" &&
        /rhea/.test(await rows.first().innerText()) &&
        (await flash(page)).some((t) => /Posted: At risk/.test(t)),
      [await rows.count(), await flash(page)],
    );
    await four("status-posted", updates);
    await page.goto(BASE + view);
    await page.waitForLoadState("load");
    const chip = page.locator(".pj-head a.sc");
    check(
      "the Project's header says its newest status and target",
      /At risk/.test(await chip.innerText()) &&
        /Target/.test(await chip.innerText()),
      await chip.innerText(),
    );
    await four("status-header", view);
    // Every list it's on says the same, so nobody opens it to find out.
    for (const [name, list] of [
      ["user", "/users/rhea/projects"],
      ["repository", "/rhea/harbor/projects"],
    ] as const) {
      await page.goto(BASE + list);
      await page.waitForLoadState("load");
      const row = await page
        .locator("li")
        .filter({ has: page.locator(`a[href^='${main.path}']`) })
        .first()
        .innerText();
      check(
        `the ${name}'s list of Projects says its status and target`,
        /At risk/.test(row) && /Target/.test(row),
        row,
      );
      await four(`status-list-${name}`, list);
    }
    await page.goto(BASE + updates);
    await page.waitForLoadState("load");
    await rows.first().getByRole("link", { name: /Edit/ }).click();
    await page.waitForLoadState("load");
    await page.locator(".psu-row form").getByLabel("On track").check();
    await page
      .locator(".psu-row form")
      .getByRole("button", { name: "Save update" })
      .click();
    await page.waitForLoadState("load");
    check(
      "Edit changes its status and keeps its note",
      /On track/.test(await rows.first().innerText()) &&
        /late/.test(await rows.first().innerText()),
      await rows.first().innerText(),
    );
    const listed = async () => {
      await page.goto(BASE + "/users/rhea/projects");
      const said = await page
        .locator("li")
        .filter({ has: page.locator(`a[href^='${main.path}']`) })
        .first()
        .innerText();
      await page.goto(BASE + updates);
      await page.waitForLoadState("load");
      return said;
    };
    const edited = await listed();
    check(
      "and the list follows the edit",
      /On track/.test(edited) && !/At risk/.test(edited),
      edited,
    );
    // Signed out, a private Project's updates answer as its view does.
    const [out, seen] = await Promise.all([
      fetch(BASE + updates, { redirect: "manual" }),
      fetch(BASE + view, { redirect: "manual" }),
    ]);
    check(
      "signed out, a private Project's updates answer as its view does",
      out.status === seen.status,
      [out.status, seen.status],
    );
    await rows
      .first()
      .getByRole("button", { name: /Delete/ })
      .click();
    await page.getByRole("button", { name: "Delete update" }).click();
    await page.waitForLoadState("load");
    check(
      "Delete asks first, then takes it away",
      (await rows.count()) === 0 &&
        (await flash(page)).some((t) => /Deleted the status update/.test(t)),
      await flash(page),
    );
    const bare = await listed();
    check(
      "and the list says no status once there's none",
      !/On track|At risk|Target/.test(bare),
      bare,
    );
  });

  // As real work looks: 150 items, names too long for their place, options nobody trimmed, half the dates missing.
  await section("messy", async () => {
    const big = await newProject(
      "Everything the harbor has to have done before the winter ferries start running again",
      ["Set the mooring fees"],
    );
    const me = await api<{ id: number }>("GET", "/user");
    const add = async (name: string, type: string, options?: unknown[]) =>
      api<Field>("POST", big.rest + "/fields", {
        name,
        data_type: type,
        ...(options === undefined ? {} : { single_select_options: options }),
      });
    const team = await add(
      "Which crew is looking after it this season",
      "single_select",
      [
        "Night crew, east pier and the old ferry slip",
        "Divers",
        "Office",
        "Volunteers who come on Saturdays only",
      ].map((n) => option(n, "BLUE")),
    );
    const start = await add("Start date", "date"),
      target = await add("Target date", "date"),
      hours = await add("Hours", "number"),
      notes = await add("What we know so far", "text");
    const day = (n: number) =>
      new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const LONG =
      "Replace every lamp on the breakwater, including the three that were already replaced in spring and failed again in the storm, and write down which ones they were";
    const crews = (team.options ?? []).map((o) => o.id);
    for (let i = 0; i < 150; i += 10)
      await Promise.all(
        Array.from({ length: 10 }, async (_, k) => {
          const n = i + k;
          const made = await api<{ id: number }>(
            "POST",
            `/user/${String(me.id)}/projectsV2/${big.path.split("/").pop()}/drafts`,
            {
              title:
                n % 9 === 0
                  ? `${LONG} (${String(n)})`
                  : n % 13 === 0
                    ? `harbor/berths/allocation/night_shift_override_configuration_v${String(n)}`
                    : `Check berth ${String(n)}`,
            },
          );
          const fields: unknown[] = [];
          if (n % 4 !== 3)
            fields.push({ id: team.id, value: crews[n % crews.length] });
          if (n % 2 === 0)
            fields.push({ id: start.id, value: day((n % 60) - 30) });
          if (n % 3 === 0)
            fields.push({
              id: target.id,
              value: day(
                (n % 60) -
                  30 +
                  (n % 21 === 0 ? -4 : (n % 17) * (n % 5 === 0 ? 40 : 1)),
              ),
            });
          if (n % 5 === 0) fields.push({ id: hours.id, value: n * 1.25 });
          if (n % 7 === 0)
            fields.push({
              id: notes.id,
              value:
                "The supplier says six weeks, but they said that last year too, so ring them on Monday",
            });
          if (fields.length > 0)
            await api("PATCH", `${big.rest}/items/${String(made.id)}`, {
              fields,
            });
        }),
      );
    await new Promise((go) => setTimeout(go, 61_000)); // the page's own writes start with a fresh minute
    const shown = [team, hours, notes, start, target]
      .map((f) => String(f.id))
      .join(",");
    const t = `${big.path}/views/1?fields=${shown}`;
    await four("messy-table", t);
    // A phone cuts the long title at two lines; a tap shows it whole.
    {
      const { ctx, page: p } = await context(session, {
        width: 390,
        dark: false,
      });
      await p.goto(BASE + t);
      await p.waitForLoadState("load");
      const title = p.locator(".pj-title-text");
      const cut = await title.evaluate(
        (e) => e.scrollHeight > e.clientHeight + 1,
      );
      check(
        "on a phone the long title is cut, and is a button",
        cut && (await title.getAttribute("role")) === "button",
        await title.getAttribute("aria-expanded"),
      );
      await title.click();
      const whole = await title.evaluate(
        (e) => e.scrollHeight <= e.clientHeight + 1,
      );
      check(
        "a tap shows it whole",
        whole && (await title.getAttribute("aria-expanded")) === "true",
      );
      await picture(p, "messy-title-whole.phone-light");
      await ctx.close();
    }
    await page.goto(BASE + t);
    const first = await page.locator(".pj-row").count();
    const more = page.locator(".pj-more a").first();
    check(
      "a long table says how many of 151 it shows, and offers the rest",
      (await page.locator(".pj-more").first().innerText()).includes("151"),
      [first, await page.locator(".pj-more").first().innerText()],
    );
    await more.click();
    await page.waitForLoadState("load");
    await page.waitForTimeout(500);
    check(
      "Load more shows the next ones",
      (await page.locator(".pj-row").count()) > 0,
      [await page.locator(".pj-row").count(), page.url().replace(BASE, "")],
    );
    await four(
      "messy-table-grouped",
      `${t}&group=${String(team.id)}&slice=${String(team.id)}&sums=count,${String(hours.id)}`,
    );
    const b = await newView(big.path, "board");
    await four(
      "messy-board",
      `${b}?columns=${String(team.id)}&sums=count,${String(hours.id)}`,
    );
    const r = await newView(big.path, "roadmap");
    await four("messy-roadmap", r);
    await page.goto(BASE + r);
    const drawn = await bars(page);
    check(
      "a long roadmap draws its bars, none ending before it starts",
      drawn.length > 0 && drawn.every((x) => x.e >= x.s),
      drawn.length,
    );
    await four("messy-roadmap-year", `${r}?zoom=year&group=${String(team.id)}`);
    const monday = new Date(
      Date.now() - ((new Date().getUTCDay() + 6) % 7) * 864e5,
    )
      .toISOString()
      .slice(0, 10);
    const sprint = await api<Field>("POST", big.rest + "/fields", {
      name: "Sprint",
      data_type: "iteration",
      iteration_configuration: {
        start_date: monday,
        duration: 14,
        iterations: [0, 14, 28].map((n, i) => ({
          title: `Iteration ${String(i + 1)}`,
          start_date: new Date(Date.parse(monday) + n * 864e5)
            .toISOString()
            .slice(0, 10),
          duration: 14,
        })),
      },
    });
    for (const zoom of ["month", "quarter", "year"]) {
      const at = `${r}?zoom=${zoom}&markers=milestone,iteration:${String(sprint.id)}`;
      await page.goto(BASE + at);
      await page.waitForLoadState("load");
      const [names, over] = await page.evaluate(() => {
        const boxes = (q: string) =>
          [...document.querySelectorAll(q)].map((e) =>
            e.getBoundingClientRect(),
          );
        const days = boxes(".rm-tick, .rm-today-tab");
        const its = boxes(".rm-iter");
        return [
          its.length,
          its.filter((i) =>
            days.some(
              (d) =>
                d.left < i.right &&
                i.left < d.right &&
                d.top < i.bottom - 1 &&
                i.top < d.bottom - 1,
            ),
          ).length,
        ] as const;
      });
      check(
        `iteration names leave the dates readable at ${zoom}`,
        names === 3 && over === 0,
        [names, over],
      );
      await four(`messy-iterations-${zoom}`, at);
    }
  });

  // An issue waiting on another: its card says Blocked until the other is closed.
  await section("blocked", async () => {
    const seen = async () =>
      await page
        .locator(".pj-card")
        .evaluateAll((cs) =>
          cs
            .filter(
              (c) =>
                c.querySelector(".pj-card-blocked [aria-label=Blocked]") !==
                null,
            )
            .map((c) => c.querySelector(".pj-card-t")?.textContent.trim()),
        );
    const b = await newView(main.path, "board");
    check("no card is blocked to begin with", (await seen()).length === 0);
    const other = await issueOf(2);
    await api("POST", "/repos/rhea/harbor/issues/1/dependencies/blocked_by", {
      issue_id: other.id,
    });
    await page.waitForTimeout(2500);
    await page.goto(BASE + b);
    check(
      "the waiting issue's card says Blocked, the other's doesn't",
      same(await seen(), [ISSUES[0]]),
      await seen(),
    );
    await four("blocked-board", b);
    await api("PATCH", "/repos/rhea/harbor/issues/2", { state: "closed" });
    await page.waitForTimeout(2500);
    await page.goto(BASE + b);
    check(
      "closing the other clears it",
      (await seen()).length === 0,
      await seen(),
    );
  });

  // Add item's # picker: a repository by part of its name, then an issue by words in its title.
  await section("pick", async () => {
    const p0 = await newProject("Harbor picks", []);
    await page.goto(`${BASE}${p0.path}/views/1`);
    const d = page.locator("details[data-pj-add]").last();
    await d.locator("summary").click();
    const field = d.locator("input[name=title]");
    const options = () => d.locator(".pj-pick [role=option]").allInnerTexts();
    await field.pressSequentially("#harb", { delay: 40 });
    await d.locator(".pj-pick [role=option]").first().waitFor();
    check(
      "# and part of a name lists the repository",
      (await options()).some((o) => o.trim() === "rhea/harbor"),
      await options(),
    );
    await field.press("ArrowDown");
    await field.press("Enter");
    check(
      "choosing it asks for its issues",
      (await field.inputValue()) === "rhea/harbor#",
      await field.inputValue(),
    );
    await d.locator(".pj-pick [role=option]").first().waitFor();
    check(
      "which lists them before anything is typed",
      (await options()).length >= 5,
      await options(),
    );
    await field.pressSequentially("tide", { delay: 40 });
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll(".pj-pick [role=option]")].length === 1,
    );
    check(
      "words narrow them by title",
      /#2\s*Tide alerts by text/.test((await options()).join("|")),
      await options(),
    );
    await picture(page, "pick-issues.desk-light");
    await field.press("Escape");
    check(
      "Escape closes the list and keeps Add item open",
      (await d.getAttribute("open")) !== null &&
        (await d.locator(".pj-pick").isHidden()),
    );
    await field.press("ArrowDown").catch(() => {});
    await field.fill("");
    await field.pressSequentially("rhea/harbor#tid", { delay: 40 });
    await d.locator(".pj-pick [role=option]").first().waitFor();
    await field.press("Enter");
    await page.waitForTimeout(2500);
    const items = await itemsOf(p0);
    check(
      "Enter adds the issue, not a draft",
      items.length === 1 && items[0]?.content_type === "Issue",
      items.map((i) => i.content_type),
    );
    await page.goto(`${BASE}${p0.path}/views/1`);
    const d2 = page.locator("details[data-pj-add]").last();
    await d2.locator("summary").click();
    await d2
      .locator("input[name=title]")
      .pressSequentially("rhea/harbor#3", { delay: 40 });
    await d2.locator(".pj-pick [role=option]").first().waitFor();
    check(
      "a number finds that one",
      /#3\s*Night crews/.test(
        (await d2.locator(".pj-pick [role=option]").allInnerTexts()).join("|"),
      ),
    );
    await d2.locator(".pj-pick [role=option]").first().click();
    await page.waitForTimeout(2500);
    check("a click adds it", (await itemsOf(p0)).length === 2);
    await d2
      .locator("summary")
      .click()
      .catch(() => {});
    await page.goto(`${BASE}${p0.path}/views/1`);
    const d3 = page.locator("details[data-pj-add]").last();
    await d3.locator("summary").click();
    await d3
      .locator("input[name=title]")
      .pressSequentially("#nothing-by-that-name", { delay: 20 });
    await page.waitForTimeout(1500);
    check(
      "a name nobody has says so",
      /No repository/.test(await d3.locator(".pj-pick-said").innerText()),
      await d3.locator(".pj-pick-said").innerText(),
    );
    await d3.locator("input[name=title]").fill("Hire a second pilot");
    await d3.locator("input[name=title]").press("Enter");
    await page.waitForTimeout(2500);
    check(
      "a title without # is still a draft",
      (await itemsOf(p0)).some((i) => i.content_type === "DraftIssue"),
    );
    await four("pick-open", `${p0.path}/views/1`, session, async (p) => {
      const dd = p.locator("details[data-pj-add]").last();
      await dd.locator("summary").click();
      await dd
        .locator("input[name=title]")
        .pressSequentially("rhea/harbor#", { delay: 20 });
      await dd.locator(".pj-pick [role=option]").first().waitFor();
    });
  });

  // Add item from repository: several of a repository's issues at once, from a table and a board's column.
  await section("addrepo", async () => {
    // A draft pull request beside the issues, so the chooser shows that kind too (#7, newest first).
    const tip = (await api<Ref>("GET", "/repos/rhea/harbor/git/ref/heads/main"))
      .object.sha;
    await api("POST", "/repos/rhea/harbor/git/refs", {
      ref: "refs/heads/manifest",
      sha: tip,
    });
    await api("PUT", "/repos/rhea/harbor/contents/MANIFEST.md", {
      message: "The manifest, as text",
      content: Buffer.from("# Manifest\n").toString("base64"),
      branch: "manifest",
    });
    await api("POST", "/repos/rhea/harbor/pulls", {
      title: "Manifest as text",
      head: "manifest",
      base: "main",
      draft: true,
    });
    const p0 = await newProject("Harbor batch", []);
    await page.goto(`${BASE}${p0.path}/views/1`);
    const d = page.locator("details[data-pj-add]").last();
    await d.locator("summary").click();
    await d.locator(".pj-add-more a").click();
    await page.waitForURL(/\/add/);
    await page.waitForLoadState("load");
    check(
      "Add item offers a repository's page",
      (await page.locator("h1").innerText()).includes(
        "Add items from a repository",
      ),
    );
    await page.locator("a", { hasText: "rhea/harbor" }).first().click();
    await page.waitForURL(/repo=/);
    await page.waitForLoadState("load");
    const rows = page.locator(".pjr-rows li");
    check(
      "choosing a repository lists its open issues",
      (await rows.count()) >= 4,
      await rows.allInnerTexts(),
    );
    check(
      "each row shows its kind and state, named",
      (await page.locator(".pjr-rows li .pj-state").count()) ===
        (await rows.count()) &&
        (await page
          .locator(
            ".pjr-rows li .pj-state [aria-label], .pjr-rows li .pj-state title, .pjr-rows li .pj-state .sr-only",
          )
          .count()) > 0,
      await page.locator(".pjr-rows li .pj-state").first().innerHTML(),
    );
    await page.locator(".pjr-states a", { hasText: "Closed" }).click();
    await page.waitForURL(/state=closed/);
    await page.waitForLoadState("load");
    check(
      "Closed is a plain choice, and from an empty list Open is still there",
      (await page.locator(".pjr-states a", { hasText: "Open" }).count()) ===
        1 &&
        (
          await page.locator(".pjr-states a[aria-current=page]").innerText()
        ).trim() === "Closed",
      await page
        .locator("main")
        .innerText()
        .then((t) => t.slice(0, 300)),
    );
    await page.locator(".pjr-states a", { hasText: "Open" }).click();
    await page.waitForURL(/state=open/);
    await page.waitForLoadState("load");
    await page.locator(".pjr-find input[name=repo]").fill("rhea/har");
    await page
      .waitForFunction(
        () =>
          [...document.querySelectorAll("#pjr-recent option")].some(
            (o) => (o as HTMLOptionElement).value === "rhea/harbor",
          ),
        undefined,
        { timeout: 5000 },
      )
      .catch(() => undefined);
    check(
      "the Repository field suggests the viewer's repositories as they type",
      (await page
        .locator("#pjr-recent option[value='rhea/harbor']")
        .count()) === 1,
      await page
        .locator("#pjr-recent option")
        .evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value)),
    );
    await page.locator(".pjr-find input[name=repo]").fill("rhea/harbor");
    await four("add-from-repo", page.url().replace(BASE, ""));
    for (const n of [0, 1, 2])
      await rows.nth(n).locator("input[type=checkbox]").check();
    await picture(page, "add-from-repo-ticked.desk-light");
    await page.getByRole("button", { name: "Add selected items" }).click();
    await page.waitForURL(/done=/);
    await page.waitForLoadState("load");
    check(
      "Add selected items adds them all, and says so on the view",
      (await itemsOf(p0)).length === 3 &&
        /Added 3 items/.test((await flash(page)).join(" ")),
      await flash(page),
    );
    await page.goto(`${BASE}${p0.path}/views/1/add?repo=rhea%2Fharbor`);
    const here = page.locator(".pjr-rows li.pjr-is");
    check(
      "those already in the Project are ticked, disabled and say so",
      (await here.count()) === 3 &&
        (await here.locator("input:checked:disabled").count()) === 3 &&
        (await here.locator(".pjr-already").allInnerTexts()).every(
          (t) => t.trim() === "Already added",
        ),
      await here.allInnerTexts(),
    );
    check(
      "a draft pull request shows as one",
      (await page
        .locator(".pjr-rows li .pj-state [aria-label='Draft pull request']")
        .count()) === 1,
      await page
        .locator(".pjr-rows li .pj-state [aria-label]")
        .evaluateAll((e) => e.map((x) => x.getAttribute("aria-label"))),
    );
    await picture(page, "add-from-repo-already.desk-light");
    await page
      .locator(".pjr-rows li:not(.pjr-is)")
      .first()
      .locator("input[type=checkbox]")
      .check();
    await page.getByRole("button", { name: "Add selected items" }).click();
    await page.waitForURL(/done=/);
    await page.waitForLoadState("load");
    check(
      "one more is added, and nothing is said of the others",
      (await itemsOf(p0)).length === 4 &&
        /^Added 1 item\.$/.test((await flash(page))[0] ?? ""),
      await flash(page),
    );
    const b = await newView(p0.path, "board");
    // From the last column, at 390 dark: where you land after adding, and whether the column and
    // the line saying what happened are both in sight.
    const { ctx: phone, page: pp } = await context(session, {
      width: 390,
      dark: true,
    });
    await pp.goto(BASE + b);
    await pp.waitForLoadState("load");
    const col = pp
      .locator("details[data-pj-add]")
      .filter({ has: pp.locator("summary .pj-add-l", { hasText: /to Done$/ }) })
      .first();
    await col.locator("summary").scrollIntoViewIfNeeded();
    await col.locator("summary").click();
    await col.locator(".pj-add-more a").click();
    await pp.waitForURL(/\/add/);
    await pp.waitForLoadState("load");
    await pp.locator(".pjr-find input[name=repo]").fill("rhea/harbor");
    await pp.locator(".pjr-find input[name=q]").fill("tide");
    await pp.getByRole("button", { name: "Find" }).click();
    await pp.waitForURL(/q=tide/);
    // Open or closed: blocked, before this, closes #2.
    await pp.goto(pp.url() + "&state=all");
    await pp.waitForLoadState("load");
    await pp
      .locator(".pjr-rows li")
      .first()
      .locator("input[type=checkbox]")
      .check();
    await pp.getByRole("button", { name: "Add selected items" }).click();
    await pp.waitForURL(/done=/);
    await pp.waitForLoadState("load");
    await pp.waitForTimeout(300);
    const ids = (await fieldsOf(p0)).map((f) => f.id).join(",");
    const status = (
      await api<Item[]>("GET", p0.rest + "/items?fields=" + ids)
    ).find((i) => /Tide alerts by text/.test(JSON.stringify(i)));
    check(
      "from a board's column, the items take its value",
      /Done/.test(JSON.stringify(status ?? {})),
      JSON.stringify(status ?? null).slice(-700),
    );
    const seen = await pp.evaluate(() => {
      const inView = (e: Element | null) => {
        if (e === null) return false;
        const r = e.getBoundingClientRect();
        return (
          r.right > 0 &&
          r.left < innerWidth &&
          r.bottom > 0 &&
          r.top < innerHeight
        );
      };
      const head =
        [...document.querySelectorAll(".pj-col-h")].find((h) =>
          /Done/.test(h.textContent),
        ) ?? null;
      return {
        column: inView(head),
        card: inView(document.querySelector(".pj-landed")),
        said: inView(document.querySelector("[data-pj-flash]")),
        text:
          document
            .querySelector("[data-pj-flash]")
            ?.textContent.trim()
            .replace(/\s+/g, " ") ?? "",
      };
    });
    check(
      "after adding, the column, the card and what was said are all in sight",
      seen.column && seen.card && seen.said,
      seen,
    );
    check(
      "and the line leaves out the counts that are 0",
      /^Added 1 item\./.test(seen.text) &&
        !/\b0\b|already|found/.test(seen.text),
      seen.text,
    );
    await picture(pp, "add-from-repo-landed.phone-dark");
    await phone.close();
  });

  // The order of a Project's views: dragged, and by the tab's menu.
  // GitHub's "Create new issue": Add item's title goes, by way of a repository, to that repository's
  // own New issue with this Project ticked; once it's open it lands in the column it was started from.
  await section("newissue", async () => {
    const p0 = await newProject("Harbor intake", []);
    const b = await newView(p0.path, "board");
    await page.goto(BASE + b);
    const d = page
      .locator(".pj-slot")
      .filter({ has: page.locator(".pj-col-name", { hasText: "Todo" }) })
      .locator("details[data-pj-add]");
    await d.locator("summary").click();
    await d.locator("input[name=title]").fill("Fence the fuel dock");
    await d.locator("button.pj-add-new").click();
    // Harbor intake is linked to one repository: nothing to ask, so its own New issue opens.
    await page.waitForURL(/\/rhea\/harbor\/issues\/new\?/);
    await page.waitForLoadState("load");
    const onForm = async () => ({
      title: await page.locator("#title").inputValue(),
      line: (await page.locator(".from-project").innerText()).trim(),
      ticked: await page
        .locator("input[name=project]:checked")
        .evaluateAll((x) =>
          x.map((e) => e.closest("label")?.textContent.trim()),
        ),
    });
    const straight = await onForm();
    check(
      "Create new issue goes straight to the linked repository's own New issue, with the title, this project ticked and its column named",
      straight.title === "Fence the fuel dock" &&
        straight.line.includes("for the project Harbor intake, in Todo") &&
        same(straight.ticked, ["Harbor intake"]),
      straight,
    );
    const form = new URL(page.url());
    // Change repository asks after all, starting on one, and comes back to the same form.
    await page.getByRole("link", { name: "Change repository" }).click();
    await page.waitForURL(/\/views\/\d+\/new\?/);
    await page.waitForLoadState("load");
    check(
      "Change repository asks which, starting on one",
      (await page.locator("form.pjn-f input[name=in]").inputValue()) !== "",
      await page.locator("form.pjn-f input[name=in]").inputValue(),
    );
    const chooser = new URL(page.url());
    await four("newissue", chooser.pathname + chooser.search);
    await page.locator("form.pjn-f input[name=in]").fill("rhea/harbor");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.waitForURL(/\/rhea\/harbor\/issues\/new\?/);
    await page.waitForLoadState("load");
    const again = await onForm();
    check(
      "and Continue comes back to the same form",
      same(again, straight),
      again,
    );
    await four("newissue-form", form.pathname + form.search);
    await page.locator("#body").fill("Before the spring sailings.");
    await page.getByRole("button", { name: "Open issue" }).click();
    await page.waitForURL((u) => u.pathname === b);
    await page.waitForLoadState("load");
    const made = (
      await api<{ number: number; title: string; body: string }[]>(
        "GET",
        "/repos/rhea/harbor/issues?state=open&per_page=50",
      )
    ).find((i) => i.title === "Fence the fuel dock");
    const inTodo = page
      .locator(".pj-slot")
      .filter({ has: page.locator(".pj-col-name", { hasText: "Todo" }) })
      .locator(".pj-card", { hasText: "Fence the fuel dock" });
    check(
      "Open issue opens it with its body and lands back on the board, in Todo, as an issue",
      made !== undefined &&
        made.body === "Before the spring sailings." &&
        (await inTodo.count()) === 1,
      [made?.number, await inTodo.count()],
    );
    const line = page.locator("[data-pj-flash] .flash");
    check(
      "the card is marked, and the words saying so are for a screen reader only",
      (await line.count()) === 1 &&
        (await line.evaluate((e) => e.classList.contains("sr-only"))) &&
        (await line.innerText()).includes("Fence the fuel dock"),
      await flash(page),
    );
    await picture(page, "newissue-added.desk-light");
    // A name that isn't owner/name stays on the chooser, and says how to write one.
    await page.goto(`${chooser.origin}${chooser.pathname}?in=harbor`);
    check(
      "a repository named without its owner is asked for again",
      (await page.locator("#pjn-repo-note").innerText()).includes("owner/name"),
      await page.locator("#pjn-repo-note").innerText(),
    );
    // Create more: the form comes back for the next, its title and text empty, and what the sidebar
    // chose (people, labels, type, milestone, Projects) and the column it was started from kept.
    await api("POST", "/repos/rhea/harbor/labels", {
      name: "fuel",
      color: "d4a72c",
    });
    const ms = await api<{ number: number; title: string }>(
      "POST",
      "/repos/rhea/harbor/milestones",
      { title: "Spring sailings" },
    );
    await page.goto(form.toString());
    await page.waitForLoadState("load");
    await page.locator("#title").fill("Fence the fuel pumps");
    // As a person does: open the sidebar's picker the choice is in, tick it, close it again.
    const tick = async (sel: string): Promise<void> => {
      const box = page.locator(sel).first();
      const picker = box.locator("xpath=ancestor::details[1]");
      const inPicker = (await picker.count()) > 0;
      if (inPicker) await picker.locator("> summary").click();
      await box.check();
      if (inPicker) await picker.locator("> summary").click();
    };
    await tick("input[name=assignee][value=rhea]");
    await tick("input[name=label][value=fuel]");
    const types = await page
      .locator("input[name=type]:not([value=''])")
      .count();
    const typeName =
      types > 0
        ? await page
            .locator("input[name=type]:not([value=''])")
            .first()
            .getAttribute("value")
        : null;
    if (typeName !== null) await tick(`input[name=type][value="${typeName}"]`);
    const milestone = page
      .locator("input[name=milestone], select[name=milestone]")
      .first();
    if ((await milestone.evaluate((e) => e.tagName)) === "SELECT")
      await milestone.selectOption({ label: ms.title });
    else await tick(`input[name=milestone][value^="${String(ms.number)}"]`);
    await tick("input[name=more]");
    await page.getByRole("button", { name: "Open issue" }).click();
    await page.waitForURL(/\/rhea\/harbor\/issues\/new\?/);
    await page.waitForLoadState("load");
    const kept = {
      flash: await flash(page),
      title: await page.locator("#title").inputValue(),
      body: await page.locator("#body").inputValue(),
      more: await page.locator("input[name=more]").isChecked(),
      assignee: await page
        .locator("input[name=assignee][value=rhea]")
        .first()
        .isChecked(),
      label: await page
        .locator("input[name=label][value=fuel]")
        .first()
        .isChecked(),
      type:
        typeName === null
          ? null
          : await page
              .locator(`input[name=type][value="${typeName}"]`)
              .first()
              .isChecked(),
      milestone: (
        await page
          .locator("[data-side-choice]:has(#new-milestone) .side-chosen")
          .innerText()
      ).includes(ms.title),
      line: (await page.locator(".from-project").innerText()).trim(),
      ticked: (await onForm()).ticked,
    };
    check(
      "Create more brings the form back empty, saying which it opened, with Create more still ticked",
      kept.flash.some((f) => f.includes("Opened issue #")) &&
        kept.title === "" &&
        kept.body === "" &&
        kept.more,
      kept,
    );
    check(
      "and the assignee, label, type, milestone, the Project and its column stay chosen",
      kept.assignee &&
        kept.label &&
        kept.type !== false &&
        kept.milestone &&
        same(kept.ticked, ["Harbor intake"]) &&
        kept.line.includes("in Todo"),
      kept,
    );
    const moreForm = new URL(page.url());
    await four("newissue-more", moreForm.pathname + moreForm.search);
    await page.locator("#title").fill("Light the fuel dock");
    await page.locator("input[name=more]").uncheck({ force: true });
    await page.getByRole("button", { name: "Open issue" }).click();
    await page.waitForURL((u) => u.pathname === b);
    await page.waitForLoadState("load");
    const batch = (
      await api<
        {
          title: string;
          labels: { name: string }[];
          assignees: { login: string }[];
          milestone: { title: string } | null;
          type: { name: string } | null;
        }[]
      >("GET", "/repos/rhea/harbor/issues?state=open&per_page=50")
    ).filter(
      (i) =>
        i.title === "Fence the fuel pumps" || i.title === "Light the fuel dock",
    );
    const todo = (t: string) =>
      page
        .locator(".pj-slot")
        .filter({ has: page.locator(".pj-col-name", { hasText: "Todo" }) })
        .locator(".pj-card", { hasText: t })
        .count();
    check(
      "both issues of the batch share them, and both are in the Project, in Todo",
      batch.length === 2 &&
        batch.every(
          (i) =>
            i.labels.some((l) => l.name === "fuel") &&
            i.assignees.some((a) => a.login === "rhea") &&
            i.milestone?.title === ms.title &&
            (typeName === null || i.type?.name === typeName),
        ) &&
        (await todo("Fence the fuel pumps")) === 1 &&
        (await todo("Light the fuel dock")) === 1,
      batch,
    );
  });

  await section("listpick", async () => {
    const p0 = await newProject("Harbor triage", []);
    await page.goto(BASE + "/rhea/harbor/issues");
    await page.waitForLoadState("load");
    const ticks = page.locator("input[data-pick]");
    const rows = await ticks.count();
    await ticks.nth(0).check();
    await ticks.nth(1).check();
    const said = (await page.locator("[data-pick-count]").innerText()).trim();
    check(
      "ticking two issues in the list says so beside Add to project",
      rows >= 2 && said === "2 selected",
      [rows, said],
    );
    const picked = await Promise.all(
      [0, 1].map(async (i) => Number(await ticks.nth(i).getAttribute("value"))),
    );
    await four("pick", "/rhea/harbor/issues", session, async (p) => {
      await p.locator("input[data-pick]").nth(0).check();
      await p.locator("input[data-pick]").nth(1).check();
    });
    await page.getByRole("button", { name: "Add to project…" }).click();
    await page.waitForURL(/\/projects\/add\?/);
    await page.waitForLoadState("load");
    const asked = new URL(page.url());
    check(
      "Add to project asks which, naming the two",
      (await page.locator("h1").innerText()).includes("Add to a project") &&
        picked.every((n) => page.url().includes(`n=${String(n)}`)),
      picked,
    );
    await four("pick-add", asked.pathname + asked.search);
    await page
      .locator("label.atp-row", { hasText: "Harbor triage" })
      .locator("input[type=radio]")
      .check();
    await page.getByRole("button", { name: /^Add 2 issues$/ }).click();
    await page.waitForURL((u) => u.pathname === "/rhea/harbor/issues");
    await page.waitForLoadState("load");
    const items = (await itemsOf(p0)).map((x) => x.content?.number);
    check(
      "Add puts both in the project and goes back to the list, saying so",
      picked.every((n) => items.includes(n)) &&
        (await flash(page)).some((t) =>
          t.includes("Added 2 issues to “Harbor triage”."),
        ),
      [items, await flash(page)],
    );
    const named = page.locator(".flash a", { hasText: "Harbor triage" });
    check(
      "and its name there is a link to the project",
      (await named.count()) === 1 &&
        (await named.getAttribute("href")) === p0.path,
      await named.getAttribute("href").catch(() => null),
    );
    await picture(page, "pick-added.desk-light");
    // Without script: the form still sends what was ticked.
    const ctx = await chrome.newContext({
      viewport: { width: 1440, height: 900 },
      javaScriptEnabled: false,
    });
    await ctx.addCookies([
      { name: "githost_session", value: session, url: BASE },
    ]);
    const bare = await ctx.newPage();
    await bare.goto(BASE + "/rhea/harbor/pulls?state=all");
    const prTicks = bare.locator("input[data-pick]");
    if ((await prTicks.count()) > 0) {
      await prTicks.nth(0).check();
      await bare.getByRole("button", { name: "Add to project…" }).click();
      await bare.waitForURL(/\/projects\/add\?/);
      check(
        "without script, pull requests ticked go to Add to a project too",
        (await bare.locator(".atp").first().innerText()).includes(
          "1 pull request:",
        ),
        await bare.locator(".atp").first().innerText(),
      );
    }
    await ctx.close();
  });

  await section("sidefields", async () => {
    const n = (await itemsOf(main)).find((x) => x.content_type === "Issue")
      ?.content?.number;
    if (n === undefined) throw new Error("no issue in Harbor 1.0");
    const issue = `/rhea/harbor/issues/${String(n)}`;
    await page.goto(BASE + issue);
    const link = page
      .locator(".sp-row", { hasText: "Harbor 1.0" })
      .locator("a.sp-fields", { hasText: "All fields" });
    await link.waitFor();
    await link.click();
    await page.waitForURL(/\/fields\?/);
    await page.waitForLoadState("load");
    const asked = new URL(page.url());
    const names = await page.locator(".if-name").allInnerTexts();
    check(
      "Fields, from an issue's sidebar, lists the project's own fields with their values",
      ["Status", "Priority", "Estimate", "Notes", "Target date"].every((f) =>
        names.some((x) => x.trim() === f),
      ),
      names,
    );
    await four("sidefields", asked.pathname + asked.search);
    // Values other than those it has, whatever earlier sections set.
    const estimate = page.getByLabel("Estimate", { exact: true });
    const was = Number(await estimate.inputValue());
    const want = String(was + 3);
    const priority = page.getByLabel("Priority", { exact: true });
    const had = await priority.locator("option:checked").innerText();
    const pick = had === "High" ? "Low" : "High";
    await estimate.fill(want);
    await priority.selectOption({ label: pick });
    await page.getByRole("button", { name: "Save" }).click();
    await page.waitForURL((u) => u.pathname === issue);
    await page.waitForLoadState("load");
    const said = await flash(page);
    await picture(page, "sidefields-saved.desk-light");
    await page.goto(BASE + asked.pathname + asked.search);
    const now = [
      await page.getByLabel("Estimate", { exact: true }).inputValue(),
      await page
        .getByLabel("Priority", { exact: true })
        .locator("option:checked")
        .innerText(),
    ];
    check(
      "Save sets both there and comes back to the issue saying which",
      now[0] === want &&
        now[1] === pick &&
        said.some((t) =>
          t.includes("Set Priority and Estimate in Harbor 1.0."),
        ),
      [said, now],
    );
  });

  // The item panel: an issue's text, its last comments and the Project's own fields, set there.
  await section("panel", async () => {
    const it = (await itemsOf(main)).find((x) => x.content_type === "Issue");
    const n = it?.content?.number;
    if (it === undefined || n === undefined)
      throw new Error("no issue in Harbor 1.0");
    await api("POST", `/repos/rhea/harbor/issues/${String(n)}/comments`, {
      body: "Checked on the night crew's phones: **fine**.",
    });
    const at = `${main.path}/views/1?pane=issue&itemId=${String(it.id)}`;
    await page.goto(BASE + at);
    const pane = page.locator("#pj-pane");
    await pane.waitFor();
    const said = await pane.locator(".pj-pane-comment").allInnerTexts();
    check(
      "the panel shows the issue's last comments, rendered",
      said.some((t) => t.includes("Checked on the night crew's phones: fine.")),
      said,
    );
    await four("panel", at);
    const estimate = pane.getByLabel("Estimate", { exact: true });
    const want = String(Number(await estimate.inputValue()) + 2);
    await estimate.fill(want);
    await pane.getByRole("button", { name: "Save" }).click();
    await page.waitForLoadState("load");
    await page.locator("#pj-pane").waitFor();
    const done = await flash(page);
    check(
      "a field saved in the panel stays in the panel, saying so",
      (await page
        .locator("#pj-pane")
        .getByLabel("Estimate", { exact: true })
        .inputValue()) === want &&
        done.some((t) => t.includes("Set Estimate.")),
      done,
    );
    await picture(page, "panel-saved.desk-light");
    await page
      .locator("#pj-pane-comment")
      .fill("Night crew signed off: *ship it*.");
    await page.getByRole("button", { name: "Comment" }).click();
    await page.waitForLoadState("load");
    await page.locator("#pj-pane").waitFor();
    const thread = await page.locator(".pj-pane-comment").allInnerTexts();
    check(
      "a comment posted from the panel shows in it",
      thread.some((t) => t.includes("Night crew signed off: ship it.")) &&
        (await flash(page)).some((t) => t.includes("Commented.")),
      thread,
    );
    await page.getByText("Edit title and description").click();
    await page
      .locator("#pj-pane-ebody")
      .fill("Each crew sees **its own** shifts, nobody else's.");
    await page
      .locator(".pj-pane-edit")
      .getByRole("button", { name: "Save" })
      .click();
    await page.waitForLoadState("load");
    await page.locator("#pj-pane").waitFor();
    const text = await page.locator("#pj-pane").innerText();
    check(
      "the description edited in the panel is saved",
      text.includes("Each crew sees its own shifts, nobody else's."),
      text.slice(0, 400),
    );
    await four("panel-thread", at);
  });

  // A filtered view's Add item gives the new item the filter's values, so it shows where it was added.
  await section("fills", async () => {
    const at = `${main.path}/views/1?filter=${encodeURIComponent("status:Todo priority:High")}`;
    await page.goto(BASE + at);
    const add = page.locator("details[data-pj-add]").last();
    await add.locator("summary").click();
    await add.locator("input[name=title]").fill("Chart the new moorings");
    await add.locator("input[name=title]").press("Enter");
    await page.waitForLoadState("load");
    const row = page.locator(".pj-row", { hasText: "Chart the new moorings" });
    await row
      .first()
      .waitFor({ timeout: 10_000 })
      .catch(() => undefined);
    const shown = await row.allInnerTexts();
    check(
      "an item added to a view filtered by status:Todo priority:High is Todo and High, so it stays in view",
      shown.length === 1 &&
        shown.every((t) => t.includes("Todo") && t.includes("High")),
      shown,
    );
    await four("fills", at);
  });

  // An organization's Project shared with one of its teams, and the team's page listing it.
  await section("teams", async () => {
    await call(token, "POST", "/api/v3/admin/organizations", {
      login: "harbor-co",
    }).catch(() => undefined);
    await page.goto(BASE + "/orgs/harbor-co/teams");
    await page.locator("#team-name").fill("crew");
    await page.locator("#team-name").press("Enter");
    await page.waitForURL(/\/teams\/crew/);
    await page.goto(BASE + "/orgs/harbor-co/projects");
    await page.locator("summary", { hasText: "New project" }).click();
    await page.fill("#np-title", "Dock rebuild");
    await page.getByRole("button", { name: "Create project" }).click();
    await page.waitForURL(/projects\/\d+/);
    const project = new URL(page.url()).pathname.replace(/\/views\/.*$/, "");
    const access = project + "/settings/access";
    await page.goto(BASE + access);
    await page.locator("#pja-team").selectOption("crew");
    await page.locator("#pja-team-role").selectOption("write");
    await page
      .locator("section[aria-labelledby=pja-addteam-h]")
      .getByRole("button", { name: "Give this role" })
      .click();
    await page.waitForURL(/done=/);
    const said = await flash(page);
    const listed = await page
      .locator("section[aria-labelledby=pja-teams-h] .set-row-h")
      .allInnerTexts();
    check(
      "an admin gives the crew team Write on the organization's Project, and it's listed",
      said.some((t) =>
        t.includes("Members of the crew team have the Write role here."),
      ) && listed.some((t) => t.includes("crew")),
      [said, listed],
    );
    await four("teams-access", access, session, async (p) =>
      p
        .locator("#pja-teams-h")
        .evaluate((e) => e.scrollIntoView({ block: "start" })),
    );
    await page.goto(BASE + "/orgs/harbor-co/teams/crew");
    const theirs = await page
      .locator("section[aria-labelledby=team-projects-h] li")
      .allInnerTexts();
    check(
      "the crew team's page lists the Project with its role",
      theirs.some((t) => t.includes("Dock rebuild") && t.includes("Write")),
      theirs,
    );
    await four("teams-page", "/orgs/harbor-co/teams/crew");
    await page
      .locator("section[aria-labelledby=team-projects-h] li a")
      .first()
      .click();
    await page.waitForLoadState();
    check(
      "the team's page links to the Project",
      new URL(page.url()).pathname.startsWith(project),
      page.url(),
    );
  });

  await section("order", async () => {
    const p0 = await newProject("Harbor tabs", []);
    await newView(p0.path, "board");
    await newView(p0.path, "roadmap");
    const tabs = async () =>
      (await page.locator(".vt-tab a").allInnerTexts()).map((t) => t.trim());
    await page.goto(`${BASE}${p0.path}/views/3`);
    const tab = (n: number) =>
      page.locator(`.vt-tab[data-view="${String(n)}"]`);
    await tab(3).dragTo(tab(1), { targetPosition: { x: 4, y: 12 } });
    await page.waitForURL(/done=/);
    await page.waitForLoadState("load");
    await page.goto(`${BASE}${p0.path}/views/3`);
    check(
      "a tab dragged before the first is first, after a reload",
      same(await tabs(), ["View 3", "Table", "View 2"]),
      await tabs(),
    );
    await page.locator("button[popovertarget=vt-menu]").focus();
    await page.keyboard.press("Enter");
    check(
      "the first tab has no Move left",
      (await page
        .locator("#vt-menu button", { hasText: "Move left" })
        .count()) === 0,
    );
    await picture(page, "order-menu.desk-light");
    await page.locator("#vt-menu button", { hasText: "Move right" }).focus();
    await page.keyboard.press("Enter");
    await page.waitForURL(/done=/);
    await page.waitForLoadState("load");
    await page.reload();
    check(
      "Move right puts it second, by keyboard",
      same(await tabs(), ["Table", "View 3", "View 2"]),
      await tabs(),
    );
    await page.locator("button[popovertarget=vt-menu]").click();
    await page.locator("#vt-menu button", { hasText: "Move left" }).click();
    await page.waitForURL(/done=/);
    await page.waitForLoadState("load");
    check(
      "Move left puts it back",
      same(await tabs(), ["View 3", "Table", "View 2"]),
      [await tabs(), await flash(page)],
    );
    await four("order-tabs", `${p0.path}/views/3`);
  });

  // More groups than a page holds: 130 works of one item each, every one reachable in each layout.
  await section("groups", async () => {
    const many = await newProject("Harbor works", []);
    const me = await api<{ id: number }>("GET", "/user");
    const add = async (name: string, type: string) =>
      api<Field>("POST", many.rest + "/fields", { name, data_type: type });
    const work = await add("Work", "text"),
      start = await add("Start date", "date"),
      target = await add("Target date", "date");
    const day = (n: number) =>
      new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const nameOf = (n: number) =>
      `Work ${String(n).padStart(3, "0")}${n % 11 === 0 ? ", the long one that runs along the whole east pier and back again" : ""}`;
    for (let i = 0; i < 130; i += 10)
      await Promise.all(
        Array.from({ length: 10 }, async (_, k) => {
          const n = i + k;
          const made = await api<{ id: number }>(
            "POST",
            `/user/${String(me.id)}/projectsV2/${many.path.split("/").pop()}/drafts`,
            { title: `Step for work ${String(n)}` },
          );
          await api("PATCH", `${many.rest}/items/${String(made.id)}`, {
            fields: [
              { id: work.id, value: nameOf(n) },
              ...(n % 3 === 0
                ? []
                : [
                    { id: start.id, value: day(n % 40) },
                    { id: target.id, value: day((n % 40) + 9) },
                  ]),
            ],
          });
        }),
      );
    await new Promise((go) => setTimeout(go, 61_000)); // the page's own writes start with a fresh minute
    const board = await newView(many.path, "board"),
      road = await newView(many.path, "roadmap");
    const NAMES = {
      table: ".pj-ghead .pj-hn-name",
      board: ".pj-lane-h .pj-hn-name",
      roadmap: ".rm-gname",
    };
    const want = Array.from({ length: 130 }, (_, n) => nameOf(n));
    for (const [layout, path] of [
      ["table", many.path + "/views/1"],
      ["board", board],
      ["roadmap", road],
    ] as const) {
      const by = `${path}?group=${String(work.id)}`;
      await page.goto(BASE + by);
      const names = () => page.locator(NAMES[layout]).allTextContents();
      const seen = [...(await names())];
      check(
        `${layout}: the page says which groups it shows`,
        (await page.locator(".pj-gpages").innerText()).includes("of 130"),
        [await page.locator(".pj-gpages").innerText(), seen.length],
      );
      for (
        let i = 0;
        i < 5 && (await page.locator(".pj-gpages a[rel=next]").count()) > 0;
        i++
      ) {
        await page.locator(".pj-gpages a[rel=next]").focus();
        await page.keyboard.press("Enter");
        await page.waitForURL(/groups=/);
        await page.waitForLoadState("load");
        seen.push(...(await names()));
      }
      check(
        `${layout}: every group is reached, once, in order`,
        same(seen, want),
        [seen.length, seen.at(-1)],
      );
      check(
        `${layout}: no "No Work" group when every item has one`,
        !seen.some((n) => n.startsWith("No ")),
      );
      await four(
        `groups-${layout}-last`,
        page.url().replace(BASE, ""),
        session,
        async (p) => p.locator(".pj-gpages").scrollIntoViewIfNeeded(),
      );
      if (layout === "table") {
        const status = page
          .locator(".pj-row")
          .last()
          .locator("select.pj-set-s")
          .first();
        await status.selectOption({ label: "Done" });
        await page.waitForTimeout(2500);
        check(
          "table: changing a cell on the last page stays on it",
          /groups=/.test(page.url()) && (await names()).includes(nameOf(129)),
          page.url().replace(BASE, ""),
        );
        await page.reload();
        check(
          "table: and the change is kept",
          (await page
            .locator(".pj-row")
            .last()
            .locator("select.pj-set-s")
            .first()
            .evaluate(
              (e) => (e as HTMLSelectElement).selectedOptions[0]?.label,
            )) === "Done",
        );
      }
      check(
        `${layout}: the last page offers the one before`,
        /Previous 100 groups/.test(
          await page.locator(".pj-gpages a[rel=prev]").innerText(),
        ),
        await page.locator(".pj-gpages").innerText(),
      );
      await page.locator(".pj-gpages a[rel=prev]").click();
      await page.waitForLoadState("load");
      check(
        `${layout}: Previous goes back to the first`,
        (await names())[0] === want[0] && !/groups=/.test(page.url()),
        page.url().replace(BASE, ""),
      );
    }
    await page.goto(
      `${BASE}${road}?group=${String(work.id)}&filter=${encodeURIComponent("Step for work 1")}`,
    );
    const few = await page.locator(".rm-gname").count();
    check(
      "a filter with few groups has no links to more",
      few > 0 && few <= 100 && (await page.locator(".pj-gpages").count()) === 0,
      few,
    );
  });

  // Forms a page won't take: each answer is an ordinary page with its own status, never an error page.
  await section("refused", async () => {
    const post = async (p: Page, path: string, body: string) =>
      p.evaluate(
        async ([a, b]) => {
          const f = await fetch(a!, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: b!,
          });
          return {
            status: f.status,
            text: (await f.text())
              .replace(
                /<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>|<[^>]+>/g,
                " ",
              )
              .replace(/\s+/g, " ")
              .slice(0, 3000),
          };
        },
        [BASE + path, body],
      );
    // Someone who only reads the repository, whatever earlier sections gave ines (people makes her
    // a writer).
    await api("POST", "/admin/users", { login: "otto" }).catch(() => undefined);
    const ottoLink = await call<{ url: string }>(
      session,
      "POST",
      "/api/admin/signin/links",
      { login: "otto" },
    );
    const otto = await signInByLink(BASE, ottoLink.url, "otto", "otto");
    const i = await context(otto.session);
    await i.page.goto(BASE + "/rhea/harbor/projects");
    for (const op of [
      "op=folder&name=sneaky&parent=",
      "op=link&project=1",
      "op=unlink&project=1",
    ]) {
      const r = await post(i.page, "/rhea/harbor/projects", op);
      check(
        `a reader who posts ${op.split("&")[0]!} by hand is answered "not found"`,
        r.status === 404 && /Page not found/.test(r.text),
        [r.status, r.text.slice(0, 200)],
      );
    }
    await i.ctx.close();
  });

  await section("reader", async () => {
    const closed = await context(ines.session);
    const r0 = await closed.page.goto(BASE + main.path + "/views/1");
    check(
      "a private Project isn't there for someone without access",
      r0?.status() === 404,
      r0?.status(),
    );
    await page.goto(BASE + main.path + "/settings");
    await page.locator("button[name=action][value=visibility]").first().click();
    await page.waitForTimeout(1500);
    const confirm = page.locator(
      "dialog[open] button[name=action][value=visibility], [popover]:popover-open button[name=action][value=visibility]",
    );
    if ((await confirm.count()) > 0) {
      await confirm.first().click();
      await page.waitForTimeout(1500);
    }
    await page.goto(BASE + main.path + "/settings");
    check(
      "its owner makes it public",
      (await page.locator("main").innerText()).includes(
        "This Project is public",
      ),
    );
    // A private repository someone can't read answers as a missing one, on the chooser and the # picker.
    await api("POST", "/user/repos", { name: "ledger", private: true });
    const said: string[] = [];
    for (const repo of ["rhea/ledger", "rhea/no-such-x"]) {
      const r = await closed.page.goto(
        `${BASE}${main.path}/views/1/add?repo=${encodeURIComponent(repo)}&q=manifest`,
      );
      said.push(
        `${String(r?.status())} ${(await closed.page.locator("main").innerText()).replace(repo, "<repo>").replace(/\s+/g, " ")}`,
      );
      const pick = await closed.page.evaluate(
        async (t) =>
          (await fetch(`/-/read/pick?text=${encodeURIComponent(t)}`)).text(),
        `${repo}#manifest`,
      );
      said.push(pick.replace(repo, "<repo>"));
    }
    check(
      "a private repository the reader can't see answers as a missing one",
      said[0] === said[2] &&
        said[1] === said[3] &&
        /no repository <repo> you can read/.test(said[0] ?? ""),
      said,
    );
    const p = closed.page;
    const CONTROLS =
      "button[popovertarget=vt-new], details[data-pj-add], .pj-move-b, .pj-set, [data-bar][data-edit], .rm-newfield, .rm-unset-f, button[popovertarget=vt-rename], form.rm-pop-in button";
    await page.goto(BASE + main.path + "/views/1");
    const names = () => page.locator(".vt-tab").allInnerTexts();
    const views = [
      ...new Set(
        await page
          .locator(".vt-tab a[href*='/views/']")
          .evaluateAll((as) =>
            as.map((a) =>
              Number(/views\/(\d+)/.exec((a as HTMLAnchorElement).href)?.[1]),
            ),
          ),
      ),
    ];
    for (const [who, s] of [
      ["a reader", ines.session],
      ["someone signed out", null],
    ] as const) {
      const c = await context(s);
      for (const n of views) {
        const r = await c.page.goto(`${BASE}${main.path}/views/${String(n)}`);
        const left = await c.page.locator(CONTROLS).count();
        check(
          `${who} sees view ${String(n)} with nothing to change it by`,
          r?.status() === 200 &&
            left === 0 &&
            new URL(c.page.url()).pathname ===
              `${main.path}/views/${String(n)}`,
          [r?.status(), left, c.page.url().replace(BASE, "")],
        );
      }
      await c.ctx.close();
    }
    await p.goto(BASE + main.path + "/views/1");
    await choose(p, "vt-group", "Status");
    check(
      "a reader groups it for themselves",
      (await p.locator(".pj-ghead").count()) >= 3 &&
        (await p.locator("button:has-text('Save')").count()) === 0,
    );
    const refused = await p.evaluate(async (path) => {
      const f = new URLSearchParams({ op: "view-rename", name: "Mine now" });
      const r = await fetch(path, {
        method: "POST",
        body: f,
        redirect: "follow",
      });
      return [r.status, r.url];
    }, main.path + "/views/1");
    await page.reload();
    check(
      "and a write they post by hand changes nothing",
      !(await names()).some((t) => t.includes("Mine now")),
      refused,
    );
    if (road !== "") {
      await four("reader-roadmap", road, ines.session);
      await p.goto(BASE + road);
      await p.locator(".rm-datesbtn").first().click({ force: true });
      await picture(p, "reader-dates.desk-light");
    }
    await four("reader-table", main.path + "/views/1", ines.session);
  });

  // A draft's text as it reads (#526): Markdown in its title and body, in a public Project of its own, on
  // the table, board and roadmap and in its panel, for ines, who can only read it, and for rhea, who writes.
  await section("drafts", async () => {
    const md = await newProject("Pilot notes", []);
    const board = await newView(md.path, "board");
    const road = await newView(md.path, "roadmap");
    await page.goto(BASE + road);
    await page.getByRole("button", { name: "Add date fields" }).click();
    await page.waitForURL(/done=/);
    const me = await api<{ id: number }>("GET", "/user");
    const made = await api<{ id: number }>(
      "POST",
      `/user/${String(me.id)}/projectsV2/${md.path.split("/").pop()}/drafts`,
      {
        title: "Print the `night` pilot guide",
        body: "Before the **winter** timetable:\n\n- tide tables\n- the `VHF 12` channel\n\nAs in [the old guide](https://example.com/guide).",
      },
    );
    const day = (n: number) =>
      new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    await api("PATCH", `${md.rest}/items/${String(made.id)}`, {
      fields: [
        { id: (await fieldOf(md, "Start date")).id, value: day(-2) },
        { id: (await fieldOf(md, "Target date")).id, value: day(5) },
      ],
    });
    await page.goto(BASE + md.path + "/settings");
    await page.locator("button[name=action][value=visibility]").first().click();
    await page.waitForTimeout(1500);
    const confirm = page.locator(
      "dialog[open] button[name=action][value=visibility], [popover]:popover-open button[name=action][value=visibility]",
    );
    if ((await confirm.count()) > 0) {
      await confirm.first().click();
      await page.waitForTimeout(1500);
    }
    const panel = `${md.path}/views/1?pane=issue&itemId=${String(made.id)}`;
    // Its assignees (#616), picked in the panel as an issue's are: whom the Project offers, ticked.
    // A person's Project offers its owner and whoever has a role on it, so ines is given Read first.
    await page.goto(BASE + md.path + "/settings/access");
    await page.locator("#pja-login").fill("ines");
    await page.locator("#pja-role").selectOption("read");
    await page
      .locator("section[aria-labelledby=pja-add-h]")
      .getByRole("button", { name: "Give this role" })
      .click();
    await page.waitForURL(/done=/);
    const assign = async (ticked: readonly string[]) => {
      await page.goto(BASE + panel);
      await page.locator(".pj-pane-who > summary").click();
      const boxes = page.locator(".pj-pane-who input[name=assignee]");
      const offered = await boxes.evaluateAll((es) =>
        es.map((e) => (e as HTMLInputElement).value),
      );
      for (const login of offered) {
        const box = page.locator(
          `.pj-pane-who input[name=assignee][value="${login}"]`,
        );
        if ((await box.isChecked()) !== ticked.includes(login))
          await box.click();
      }
      await Promise.all([
        page.waitForResponse((r) => r.request().method() === "POST"),
        page.getByRole("button", { name: "Apply assignees" }).click(),
      ]);
      await page.waitForLoadState("load");
      await page.locator("#pj-pane").waitFor();
      return {
        offered,
        said: (await page.locator("#pj-pane").innerText()).replace(/\s+/g, " "),
      };
    };
    const first = await assign(["rhea"]);
    check(
      "the panel offers the Project's owner and whoever has a role on it, and nobody else",
      first.offered.join(",") === "ines,rhea" &&
        /Assigned rhea\./.test(first.said) &&
        /Assigned to rhea/.test(first.said),
      first,
    );
    const assigned = await assign(["rhea", "ines"]);
    check(
      "a writer assigns the draft in its panel",
      /Assigned to (rhea ines|ines rhea)/.test(assigned.said),
      assigned.said.slice(0, 300),
    );
    await api(
      "POST",
      `/user/${String(me.id)}/projectsV2/${md.path.split("/").pop()}/drafts`,
      { title: "Order the winter buoys" },
    );
    // The same filter a view takes, over REST's q and GraphQL's items(query:).
    const rest = async (q: string) =>
      (
        await api<{ content: { title?: string } | null }[]>(
          "GET",
          `${md.rest}/items?q=${encodeURIComponent(q)}`,
        )
      ).map((i) => i.content?.title ?? "");
    const restSaw = {
      ines: await rest("assignee:ines"),
      none: await rest("no:assignee"),
      text: await rest("winter"),
    };
    check(
      "REST's q filters the items as a view's filter does",
      same(restSaw.ines, ["Print the `night` pilot guide"]) &&
        same(restSaw.none, ["Order the winter buoys"]) &&
        same(restSaw.text, ["Order the winter buoys"]),
      restSaw,
    );
    const gql = await call<{
      data?: {
        user: {
          projectV2: {
            items: {
              totalCount: number;
              nodes: {
                content: {
                  title: string;
                  assignees: { nodes: { login: string }[] };
                };
              }[];
            };
          };
        };
      };
      errors?: unknown;
    }>(token, "POST", "/api/graphql", {
      query: `query($n: Int!) { user(login: "rhea") { projectV2(number: $n) { items(first: 10, query: "assignee:@me has:assignee") { totalCount nodes { content { ... on DraftIssue { title assignees(first: 10) { nodes { login } } } } } } } } }`,
      variables: { n: Number(md.path.split("/").pop()) },
    });
    const got = gql.data?.user.projectV2.items;
    check(
      "GraphQL's items(query:) filters them too, and a draft names its assignees",
      got?.totalCount === 1 &&
        same(
          (
            got.nodes[0]?.content.assignees.nodes.map((n) => n.login) ?? []
          ).toSorted(),
          ["ines", "rhea"],
        ),
      gql,
    );
    const places = [
      ["table", md.path + "/views/1"],
      ["board", board],
      ["roadmap", road],
      ["panel", panel],
    ] as const;
    const reader = await context(ines.session);
    for (const [who, p] of [
      ["a reader", reader.page],
      ["a writer", page],
    ] as const)
      for (const [where, path] of places) {
        const r = await p.goto(BASE + path);
        const codes = await p.locator("main code").allInnerTexts();
        const text = await p.locator("main").innerText();
        check(
          `${who} reads the draft's title on the ${where} with its code as code`,
          r?.status() === 200 &&
            codes.includes("night") &&
            !text.includes("`night`"),
          [r?.status(), codes, text.slice(0, 300)],
        );
      }
    await reader.page.goto(BASE + panel);
    const body = reader.page.locator("#pj-pane");
    const read = {
      bold: await body.locator("strong", { hasText: "winter" }).count(),
      items: await body.locator("li").count(),
      code: await body.locator("code", { hasText: "VHF 12" }).count(),
      link: await body
        .locator("a[href='https://example.com/guide']", {
          hasText: "the old guide",
        })
        .count(),
      typed: /\*\*|^- /m.test(await body.innerText()),
      editable: await body.locator("textarea, input[name=title]").count(),
    };
    check(
      "a reader reads the draft's body formatted, with nothing to edit",
      read.bold === 1 &&
        read.items === 2 &&
        read.code === 1 &&
        read.link === 1 &&
        !read.typed &&
        read.editable === 0,
      read,
    );
    await page.goto(BASE + panel);
    const mine = page.locator("#pj-pane");
    const closed =
      (await mine.locator("strong", { hasText: "winter" }).count()) === 1 &&
      !(await page.locator("#pj-pane-body").isVisible());
    await mine.locator(".pj-pane-edit:not(.pj-pane-who) > summary").click();
    check(
      "a writer reads the body formatted too, and edits it as typed behind Edit",
      closed &&
        (await page.locator("#pj-pane-body").isVisible()) &&
        (await page.locator("#pj-pane-body").inputValue()).includes(
          "**winter**",
        ),
      closed,
    );
    await reader.ctx.close();
    for (const [where, path] of places)
      await four(`draft-reader-${where}`, path, ines.session);
    await four("draft-writer-panel", panel);
    await four("draft-writer-edit", panel, session, async (p) => {
      await p.locator(".pj-pane-edit:not(.pj-pane-who) > summary").click();
    });
    await four("draft-writer-assignees", panel, session, async (p) => {
      await p.locator(".pj-pane-who > summary").click();
    });
  });

  // Last, since a run of refused sign-ins slows every request after it (429).
  await section("limit", async () => {
    const post = async (p: Page, path: string, body: string) =>
      p.evaluate(
        async ([a, b]) => {
          const f = await fetch(a!, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: b!,
          });
          return {
            status: f.status,
            text: (await f.text())
              .replace(
                /<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>|<[^>]+>/g,
                " ",
              )
              .replace(/\s+/g, " ")
              .slice(0, 3000),
          };
        },
        [BASE + path, body],
      );
    const out = await context(null);
    await out.page.goto(BASE + "/signin");
    let r = { status: 0, text: "" };
    let n = 0;
    for (; n < 400; n++) {
      r = await post(out.page, "/signin", "name=rhea&token=not-a-token");
      if (r.status !== 401) break;
    }
    check(
      "signing in over the limit says to wait, with a 429",
      r.status === 429,
      [n, r.status, r.text.slice(0, 300)],
    );
    await out.ctx.close();
  });
} catch (e) {
  bad++;
  console.log("STOPPED " + String((e as Error).stack).slice(0, 900));
} finally {
  await chrome.close().catch(() => {});
  serve.kill("SIGTERM");
  await idp.close().catch(() => {});
}
for (const name of only.filter((n) => !ran.has(n)))
  check(`a section named ${name} ran`, false, "no section has that name");
console.log(bad === 0 ? "walk passed" : `walk: ${String(bad)} failed`);
process.exitCode = bad === 0 ? 0 : 1;
setTimeout(() => process.exit(), 8000).unref();
