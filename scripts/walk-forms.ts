// Every form, sent by someone who has been signed out meanwhile (scripts/look.ts --walk): what they typed is
// still there. It follows links from the pages below, as mara on the seeded team, and on each kind of form it
// hasn't met (by where it posts and its fields) types in every field, drops the session, sends it, and looks for each value in a
// field of whatever comes back. A form a script sends itself has to keep them where they were. Nothing is
// saved, so the order doesn't matter. Then it sends each again signed in, with words no name, login or
// address may have, and, where those are taken, with more than any field holds: where the answer says no, they
// have to be there too. Last, from two tabs opened before either was sent: the second mustn't replace what the
// first saved without saying so. FORMS_FROM=<path>,… starts from other pages.
import type { BrowserContext, Page, Response } from "playwright-core";
import type { Walk } from "./look.ts";

const FROM = [
  "/",
  "/new",
  "/settings/profile",
  "/settings/notifications",
  "/settings/tokens",
  "/settings/runners",
  "/settings/instance/sign-in",
  "/organizations/new",
  "/orgs/harbor/settings",
  "/orgs/harbor/people",
  "/orgs/harbor/teams",
  "/orgs/harbor/projects",
  "/orgs/harbor/settings/issue-types",
  "/harbor/host",
  "/harbor/host/settings",
  "/harbor/host/settings/access",
  "/harbor/host/settings/branches",
  "/harbor/host/settings/actions",
  "/harbor/host/settings/keys",
  "/harbor/host/settings/mirror",
  "/harbor/host/releases/new",
  "/harbor/host/issues/new",
  "/harbor/host/issues",
  "/harbor/host/pulls",
  "/harbor/host/wiki",
  "/harbor/host/branches",
  "/harbor/host/actions",
  "/harbor/host/projects",
  "/agents/mara",
  "/agents/harbor/lead",
  "/connect",
];
/** Posts and reads the walk may make, in place of a person's own limits. */
const LIFTED = {
  core: 100_000,
  graphql: 100_000,
  writes_per_minute: 100_000,
  writes_per_hour: 100_000,
};
/** Pages looked at, at most, how many at once, and how long is spent finding more. */
const MOST = 600;
const AT_ONCE = 6;
const LOOKING_MS = 8 * 60_000;

/** What a form is, whichever repository, person or number its page is about. */
interface Found {
  readonly at: number;
  readonly kind: string;
}
interface Sent {
  /** Each field typed in, by name, with what was typed. */
  readonly typed: Readonly<Record<string, string>>;
}

/** The page's forms with something to type in. Runs in the page. */
const FORMS = `(() => {
  const types = ["text", "email", "url", "tel", "number", "date", "time", "textarea"];
  const typable = (f) => types.includes(f.type) && f.name !== "" && !f.disabled && !f.readOnly &&
    f.name !== "verify" && f.name !== "code" && !/^(?:value|key)$|token|secret|password/.test(f.name);
  return [...document.forms].flatMap((form, at) => {
    if ((form.getAttribute("method") ?? "").toLowerCase() !== "post") return [];
    const names = [...new Set([...form.elements].filter(typable).map((f) => f.name.replace(/\\d+/g, "N")))].sort();
    if (names.length === 0) return [];
    const to = new URL(form.getAttribute("action") || location.href, location.href).pathname;
    const button = [...form.elements].find((e) => e.type === "submit");
    return [{ at, kind: to + " " + names.join(",") + " " + (button?.value ?? "") }];
  });
})()`;

/** What's typed in a plain field: spaces and a slash, which no name, login or branch may have. */
const WORDS = "typed words / ~ ";
/** More than any field takes. */
const LONG = "more words than fit ".repeat(4_000);

/** Types in form \`at\` and sends it, whatever its own checks would say. Runs in the page. */
const send = (at: number, words: string): string => `(() => {
  const form = document.forms[${String(at)}];
  const by = { email: "typed@example.com", url: "https://example.com/typed", tel: "5550100", number: "7", date: "2027-03-04", time: "07:45" };
  const typed = {};
  let n = 0;
  for (const f of form.elements) {
    if (!["text", "textarea", ...Object.keys(by)].includes(f.type) || f.name === "" || f.disabled || f.readOnly) continue;
    if (f.name === "verify" || f.name === "code" || /^(?:value|key)$|token|secret|password/.test(f.name)) continue;
    n += 1;
    f.value = by[f.type] ?? ${JSON.stringify(words)} + n;
    f.dispatchEvent(new Event("input", { bubbles: true }));
    typed[f.name] = f.value;
  }
  form.noValidate = true;
  const button = [...form.elements].find((e) => e.type === "submit" && !e.disabled);
  setTimeout(() => form.requestSubmit(button), 50);
  return { typed };
})()`;

/** Words as two boxes compare: a list is given back one to a line. */
const evened = (text: string): string => text.split(/\s+/).join(" ").trim();

/** A path as a kind of page: numbers, commits and the seeded names aren't what makes one. */
const kindOf = (path: string): string =>
  path
    .replace(/[0-9a-f]{40}/g, "<oid>")
    .replace(/\/[0-9a-f]{12,}(?=[/ ?]|$)/g, "/<id>")
    .replace(/\d+/g, "<n>")
    .replace(/^\/harbor\/[^/?]+/, "/<repo>")
    .replace(/^\/agents\/harbor\/[^/?]+/, "/agents/<agent>")
    .replace(/(\/(?:blob|tree|edit|commits|blame|raw)\/).*/, "$1<path>")
    .replace(/=[^&#]*/g, (v) => (v.length > 12 ? "=<v>" : v));

export default async function walk(w: Walk): Promise<void> {
  const { context, base, check, shot, page, seed } = w;
  // One account may post 80 times a minute; this posts more, and would be refused for that alone.
  const lifted = await fetch(`${base}/api/admin/users/mara/rate_limit`, {
    method: "PATCH",
    headers: {
      authorization: `Bearer ${seed.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ rate_limit: LIFTED }),
  });
  check("may post more than people do", lifted.ok, lifted.status);
  const state = await context.storageState();
  const browser = context.browser();
  if (browser === null) throw new Error("no browser");
  const started = Date.now();
  const queue = (process.env["FORMS_FROM"] ?? FROM.join(",")).split(",");
  const pages = new Set(queue.map(kindOf));
  const forms = new Set<string>();
  const met: { readonly path: string; readonly f: Found }[] = [];
  const edits: { readonly path: string; readonly f: Found }[] = [];
  let refused = 0;
  let looked = 0;
  let kept = 0;

  const open = async (p: Page, c: BrowserContext, path: string) => {
    await c.clearCookies();
    await c.addCookies(state.cookies);
    return p.goto(base + path, { waitUntil: "load", timeout: 30_000 });
  };

  const tryForm = async (
    p: Page,
    c: BrowserContext,
    path: string,
    f: Found,
    how: "signed out" | "words" | "long",
  ): Promise<"kept" | "lost" | "taken"> => {
    const signedIn = how !== "signed out";
    await open(p, c, path);
    if (!signedIn) await c.clearCookies();
    // The next page's load, listened for before it's sent: this one's has been.
    const loaded = p.waitForEvent("load", { timeout: 25_000 }).then(
      () => true,
      () => false,
    );
    let status = 200;
    const heard = (r: Response) => {
      if (r.request().isNavigationRequest()) status = r.status();
    };
    p.on("response", heard);
    const posted = p
      .waitForRequest((r) => r.method() === "POST" && r.isNavigationRequest(), {
        timeout: 3_000,
      })
      .then(
        () => true,
        () => false,
      );
    const { typed } = await p.evaluate<Sent>(
      send(f.at, how === "long" ? LONG : WORDS),
    );
    const went = await posted;
    if (went) {
      const answered = await loaded;
      check(`${path} form ${f.kind} is answered`, answered);
    }
    // A script's own: the time its answer takes, and any page it opens.
    else await p.waitForTimeout(1_500);
    p.off("response", heard);
    if (signedIn) {
      const no =
        status >= 400 ||
        (await p.evaluate<boolean>(
          `new URLSearchParams(location.search).has("failed") || document.querySelector("[data-kept]") !== null || [...document.querySelectorAll('[role="alert"], [aria-invalid="true"]')].some((e) => e.checkVisibility())`,
        ));
      if (!no) return "taken";
      refused += 1;
    }
    const there = new Set(
      await p
        .evaluate<string[]>(
          `[...document.querySelectorAll("input, textarea")].map((f) => f.value)`,
        )
        .then((v) => v.map(evened)),
    );
    // A field that takes a list (several repositories, say) comes back one box to an item: kept when each
    // of its words is back, whole or one to a box.
    const back = (v: string): boolean =>
      there.has(evened(v)) ||
      v
        .split(/[\s,]+/)
        .filter((word) => word !== "")
        .every((word) => there.has(word));
    const lost = Object.entries(typed)
      .filter(([, v]) => !back(v))
      .map(([name]) => name);
    const sent = signedIn
      ? `${how} refused, ${String(status)}`
      : went
        ? "signed out"
        : "a script's";
    check(
      `${path} form ${f.kind} (${sent}) keeps what was typed`,
      lost.length === 0,
      `lost ${lost.join(", ")}; now at ${p.url().replace(base, "")}`,
    );
    if (!signedIn) kept += 1;
    return lost.length === 0 ? "kept" : "lost";
  };

  const fresh = async () => {
    const c = await browser.newContext({ storageState: state });
    const p = await c.newPage();
    p.on("dialog", (d) => void d.accept().catch(() => undefined));
    p.setDefaultTimeout(20_000);
    return { c, p };
  };
  /**
   * Whether a second save, from a page opened before the first, replaced its words unsaid. Only an edit counts:
   * a form whose fields held something already, the first save kept, and the second's answer didn't refuse.
   */
  const twoTabs = async (
    p: Page,
    c: BrowserContext,
    path: string,
    kind: string,
  ): Promise<void> => {
    const find = async (tab: Page) => {
      await open(tab, c, path);
      const all = await tab.evaluate<Found[]>(FORMS);
      return all.find((x) => kindOf(x.kind) === kindOf(kind));
    };
    const saved = async () => {
      await open(p, c, path);
      return new Set(
        await p.evaluate<string[]>(
          `[...document.querySelectorAll("form input, form textarea")].map((f) => f.defaultValue)`,
        ),
      );
    };
    const other = await c.newPage();
    try {
      const [a, b] = [await find(p), await find(other)];
      if (a === undefined || b === undefined) return;
      const editing = await other.evaluate<boolean>(
        `[...document.forms[${String(b.at)}].elements].some((f) => (f.type === "text" || f.type === "textarea") && f.name !== "" && f.defaultValue !== "")`,
      );
      if (!editing) return;
      const post = async (tab: Page, at: number, words: string) => {
        let status = 200;
        const heard = (r: Response) => {
          if (r.request().isNavigationRequest()) status = r.status();
        };
        tab.on("response", heard);
        const loaded = tab.waitForEvent("load", { timeout: 6_000 }).then(
          () => undefined,
          () => undefined,
        );
        // What the form carried besides what was typed: its hidden fields, for a report that it replaced words.
        const sent = await tab.evaluate<Record<string, string>>(
          `Object.fromEntries([...document.forms[${String(at)}].elements].filter((f) => f.type === "hidden" && f.name !== "").map((f) => [f.name, f.value.slice(0, 80)]))`,
        );
        const { typed } = await tab.evaluate<Sent>(send(at, words));
        await loaded;
        tab.off("response", heard);
        const refused =
          status >= 400 ||
          (await tab.evaluate<boolean>(
            `document.querySelector("[data-kept], [data-conflict], [role=alert]") !== null`,
          ));
        return { words: Object.values(typed), refused, status, sent };
      };
      const first = await post(p, a.at, "first tab ");
      if (first.refused) return;
      const before = await saved();
      if (!first.words.some((v) => before.has(v))) return;
      const second = await post(other, b.at, "second tab ");
      const after = await saved();
      const lost = first.words.filter((v) => before.has(v) && !after.has(v));
      if (!second.refused && lost.length > 0)
        console.log(
          `    REPLACED ${path} form ${kind}: ${lost.join(", ")} (second sent ${JSON.stringify(second.sent)}, answered ${String(second.status)} at ${other.url()})`,
        );
      check(
        `${path} form ${kind}: a second tab doesn't replace the first unsaid`,
        second.refused || lost.length === 0,
        lost.join(", "),
      );
    } finally {
      await other.close();
    }
  };
  const again = async (): Promise<void> => {
    const { c, p } = await fresh();
    for (let m = met.shift(); m !== undefined; m = met.shift())
      try {
        const words = await tryForm(p, c, m.path, m.f, "words");
        const long =
          words === "taken"
            ? await tryForm(p, c, m.path, m.f, "long")
            : undefined;
        if (long === "taken")
          console.log(`    NEVER REFUSED ${m.path} form ${m.f.kind}`);
        edits.push(m);
      } catch (e) {
        // Another form's save took this one off its page.
        console.log(
          `    NOT TRIED ${m.path} form ${m.f.kind}: ${e instanceof Error ? (e.message.split("\n")[0] ?? "") : "failed"}`,
        );
      }
    await c.close();
  };
  const both = async (): Promise<void> => {
    const { c, p } = await fresh();
    for (let m = edits.shift(); m !== undefined; m = edits.shift())
      await twoTabs(p, c, m.path, m.f.kind).catch((e: unknown) => {
        console.log(
          `    two tabs: ${m.path} form ${m.f.kind}: ${e instanceof Error ? (e.message.split("\n")[0] ?? "") : "failed"}`,
        );
      });
    await c.close();
  };
  const worker = async (): Promise<void> => {
    const { c, p } = await fresh();
    let idle = 0;
    while (idle < 20 && looked < MOST && Date.now() - started < LOOKING_MS) {
      const path = queue.shift();
      if (path === undefined) {
        idle += 1;
        await new Promise((d) => setTimeout(d, 500));
        continue;
      }
      idle = 0;
      looked += 1;
      try {
        const r = await open(p, c, path);
        if (r?.status() !== 200) continue;
        const links = await p.evaluate<string[]>(
          `[...document.querySelectorAll("a[href]")].map((a) => new URL(a.href)).filter((u) => u.origin === location.origin).map((u) => u.pathname + u.search)`,
        );
        for (const l of links)
          if (
            !/^\/(?:docs|changelog|_astro|signin|pricing|features)(?:\/|$)|\/(?:raw|archive)\/|\.(?:patch|diff|zip|gz)$/.test(
              l,
            ) &&
            !pages.has(kindOf(l))
          ) {
            pages.add(kindOf(l));
            queue.push(l);
          }
        for (const f of await p.evaluate<Found[]>(FORMS)) {
          const kind = kindOf(f.kind);
          if (forms.has(kind)) continue;
          forms.add(kind);
          met.push({ path, f });
          await tryForm(p, c, path, f, "signed out");
        }
      } catch (e) {
        console.log(
          `    ${path}: ${e instanceof Error ? (e.message.split("\n")[0] ?? "") : "failed"}`,
        );
      }
    }
    await c.close();
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  console.log(
    `    ${String(looked)} pages, ${String(kept)} forms, ${String(queue.length)} pages not looked at`,
  );
  check("found the forms", kept > 40, kept);
  // Signed in: some of these are saved, so what they look at has to have been looked at already.
  await Promise.all(Array.from({ length: AT_ONCE }, again));
  check("some were refused", refused > 20, refused);
  await Promise.all(Array.from({ length: AT_ONCE }, both));

  // The page that gives them back, as someone sees it.
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await context.clearCookies();
      await context.addCookies(state.cookies);
      await page.goto(`${base}/harbor/host/settings/access?add=1`);
      await page.getByLabel("Login").fill("nobody-by-this-name");
      await page.getByText("Limit what they can push").click();
      await page.getByLabel("Limit pushes to refs").fill("refs/heads/agent/*");
      await context.clearCookies();
      await Promise.all([
        page.waitForLoadState("load"),
        page.locator("#grant button[type=submit]").click(),
      ]);
      await page.waitForSelector("[data-kept]");
      await shot(`kept-${String(width)}-${colorScheme}`, true);
    }

  // Words to an agent (lib/write-draft.ts): there again for whoever typed them, and for nobody else.
  await context.clearCookies();
  await context.addCookies(state.cookies);
  const to = `${base}/orgs/harbor/agents?write=harbor%2Fscout`;
  const box = page.locator("[data-row-box] textarea[data-write]");
  const held = (p: Page) =>
    p.evaluate<number>(
      `Object.keys(sessionStorage).filter((k) => k.startsWith("githost:write:")).length`,
    );
  await page.goto(to);
  await box.fill("Leave the index for now.");
  await page.goto(to);
  check(
    "words to an agent are there after a reload",
    (await box.inputValue()) === "Leave the index for now.",
  );
  await page.evaluate(
    `for (const k of Object.keys(sessionStorage)) if (k.startsWith("githost:write:")) sessionStorage.setItem(k, sessionStorage.getItem(k).replace('"mara"', '"rex"'))`,
  );
  await page.goto(to);
  check(
    "another account's words to an agent aren't shown, and go",
    (await box.inputValue()) === "" && (await held(page)) === 0,
  );
  await box.fill("Leave the index for now.");
  check("they're kept as they're typed", (await held(page)) === 1);
  // Last: it ends the session. Signed out in another tab, this one lets go of them too.
  const other = await context.newPage();
  await other.goto(`${base}/`);
  await Promise.all([
    other.waitForEvent("load"),
    other.evaluate(`document.querySelector("[data-signout]").requestSubmit()`),
  ]);
  await page.waitForTimeout(500);
  check(
    "signing out in another tab removes words to an agent",
    (await held(page)) === 0,
  );
}
