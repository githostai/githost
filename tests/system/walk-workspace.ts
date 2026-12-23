// A walk, not a test: a codespace's workspace in a browser, signed in on a served githost whose agent runs in a real
// container (program#489). In Chrome and WebKit, at 1440 and 390, light and dark: its files and a real terminal, a file
// found by name and typed in while a command in the machine changes it, then saved and committed from the page.
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     pnpm exec playwright-core install --with-deps webkit &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-workspace.ts   (Linux, away.ts)
//
// It needs Chrome, and WebKit as installed above. Pictures go to $WALK_PICTURES (default .walk-pictures/), and each is
// printed as one `PICTURE <name> <base64>` line too, so a run whose files can't be fetched still has them. The model
// is a stand-in.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  chromium,
  webkit,
  type Browser,
  type Page as Tab,
} from "playwright-core";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { keepModelSecret } from "./model-secret.ts";
import { codespacePath } from "../../apps/web/src/lib/format.ts";

const PERSON = "rhea";
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, [PERSON]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: join(import.meta.dirname, "../.."),
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ACCEPTANCE_TOKEN: randomBytes(12).toString("hex"),
    ADMIN_CLAIM: code,
    GITHOST_AGENT_CONTAINERS: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const said: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  said.push(l);
  if (l.includes("[agent-containers]")) console.error(l);
});
const ready = await new Promise<boolean>((resolve) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    said.push(l);
    if (l.includes("ready")) resolve(true);
  });
  serve.on("exit", () => {
    resolve(false);
  });
});
if (!ready) {
  console.error(said.slice(-60).join("\n"));
  throw new Error("serve exited before ready");
}

const field = (o: unknown, key: string): unknown =>
  Reflect.get(Object(o), key) as unknown;
const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

async function rest(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      `${method} ${path}: ${String(res.status)} ${text.slice(0, 400)}`,
    );
  return text === "" ? null : JSON.parse(text);
}

async function startAgent(token: string, args: unknown): Promise<unknown> {
  const res = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "start_agent", arguments: args },
    }),
  });
  const result = field(await res.json(), "result");
  if (field(result, "isError") === true)
    throw new Error("start_agent: " + JSON.stringify(result).slice(0, 600));
  return field(result, "structuredContent");
}

/** One page's socket to the machine, `op` being `watch` or `shell`: what it was told, and what it says. */
class Page {
  told: unknown[] = [];
  closed: number | undefined;
  readonly #ws: WebSocket;

  constructor(op: string, session: string, agent: string) {
    const url = `${BASE.replace("http", "ws")}/-/machine/${op}?${new URLSearchParams({ agent }).toString()}`;
    // Node's WebSocket takes headers, which the standard's type doesn't say.
    const withHeaders: Record<string, unknown> = {
      headers: { Origin: BASE, Cookie: `githost_session=${session}` },
    };
    const made: unknown = Reflect.construct(WebSocket, [url, withHeaders]);
    if (!(made instanceof WebSocket)) throw new Error("no socket");
    this.#ws = made;
    this.#ws.binaryType = "arraybuffer";
    this.#ws.addEventListener("message", (e) => {
      if (typeof e.data === "string") this.told.push(JSON.parse(e.data));
    });
    this.#ws.addEventListener("close", (e) => {
      this.closed = e.code;
    });
  }

  async ready(): Promise<void> {
    await this.until("open", () => this.#ws.readyState === WebSocket.OPEN);
  }
  say(v: unknown): void {
    this.#ws.send(JSON.stringify(v));
  }
  type(text: string): void {
    this.#ws.send(new TextEncoder().encode(text));
  }
  leave(): void {
    this.#ws.close();
  }
  async until(what: string, done: () => boolean, ms = 20_000): Promise<number> {
    const from = Date.now();
    while (!done()) {
      if (Date.now() - from > ms)
        throw new Error(
          `${what}: not in ${String(ms)} ms (closed ${String(this.closed)}, told ${JSON.stringify(this.told).slice(0, 400)})`,
        );
      await sleep(10);
    }
    return Date.now() - from;
  }
  /** Wait until it's told that `file` holds `etag`. */
  hears(file: string, etag: string | null): Promise<number> {
    return this.until(`${file} is ${String(etag)}`, () =>
      this.told.some(
        (n) => field(n, "file") === file && field(n, "etag") === etag,
      ),
    );
  }
}

const PICTURES = process.env.WALK_PICTURES ?? ".walk-pictures";
mkdirSync(PICTURES, { recursive: true });
async function picture(p: Tab, name: string): Promise<void> {
  await sleep(600);
  const png = await p.screenshot();
  writeFileSync(join(PICTURES, `${name}.png`), png);
  console.log(`PICTURE ${name} ${png.toString("base64")}`);
}

/** Its terminal: a page of an agent's machine opens one when it's pressed, and joins one that's there. */
const opened = async (p: Tab): Promise<void> => {
  const press = p.getByRole("button", { name: "Open a terminal" });
  await press.or(p.locator(".mc-xterm .xterm-rows")).first().waitFor();
  if (await press.isVisible()) await press.click();
};

let failed = false;
/** What a failed step leaves: the page as it was. */
let onFail: ((what: string) => Promise<void>) | undefined;
const step = async (what: string, f: () => Promise<string>): Promise<void> => {
  try {
    console.log(`ok      ${what}: ${await f()}`);
  } catch (error) {
    failed = true;
    console.log(`FAILED  ${what}: ${String(error).slice(0, 600)}`);
    if (onFail !== undefined) await onFail(what).catch(() => undefined);
  }
};
const must = (yes: boolean, why: string): void => {
  if (!yes) throw new Error(why);
};

try {
  const { token, session } = await claimFirstAdminSession(BASE, code, PERSON);
  await keepModelSecret((method, path, body) =>
    rest(method, "/api/v3" + path, token, body),
  );
  const shop = `${PERSON}/shop`;
  await rest("POST", "/api/v3/user/repos", token, {
    name: "shop",
    auto_init: true,
  });
  const issue = await rest("POST", `/api/v3/repos/${shop}/issues`, token, {
    title: "Walk the workspace",
  });
  const made = await rest("POST", "/api/v3/user/agents", token, {
    name: "tide",
    repositories: [shop],
    role: "write",
  });
  const agent = String(field(made, "login"));
  await rest(
    "PUT",
    `/api/v3/repos/${shop}/collaborators/${encodeURIComponent(agent)}`,
    token,
    { permission: "push" },
  );
  await startAgent(token, {
    agent,
    goal: { repo: shop, number: field(issue, "number") },
    message: "walk",
  });
  const until = Date.now() + Number(process.env.WALK_MINUTES ?? "6") * 60_000;
  let up = false;
  while (Date.now() < until && !up) {
    await sleep(2_000);
    const res = await fetch(
      `${BASE}/-/machine/ls?${new URLSearchParams({ agent }).toString()}`,
      { headers: { Cookie: `githost_session=${session}`, Origin: BASE } },
    );
    up = res.ok;
  }
  must(up, "its machine never came up");
  const call = (
    op: string,
    query: Record<string, string>,
    init: RequestInit = {},
  ): Promise<Response> =>
    fetch(
      `${BASE}/-/machine/${op}?${new URLSearchParams({ agent, ...query }).toString()}`,
      {
        ...init,
        headers: {
          Cookie: `githost_session=${session}`,
          Origin: BASE,
          ...Object.fromEntries(new Headers(init.headers)),
        },
      },
    );
  const save = (path: string, body: string, etag?: string): Promise<Response> =>
    call(
      "file",
      { path },
      {
        method: "PUT",
        body,
        headers: etag === undefined ? {} : { "If-Match": etag },
      },
    );

  const clone = "shop";
  // The machine answers before the session has cloned its repository; a file written first would make the folder,
  // and the clone would then find it there and stop.
  for (;;) {
    const listed = await call("ls", { path: clone });
    if (listed.ok && (await listed.text()).includes('".git"')) break;
    must(Date.now() < until, `${clone} was never cloned`);
    await sleep(1_000);
  }
  // A file of its own for each look, so that one look's changes and commits don't meet another's.
  const looks = [
    { engine: "chrome", width: 1440, scheme: "dark" },
    { engine: "chrome", width: 390, scheme: "light" },
    { engine: "webkit", width: 1440, scheme: "light" },
    { engine: "webkit", width: 390, scheme: "dark" },
  ] as const;
  for (const [i] of looks.entries()) {
    const made = await save(
      `${clone}/look${String(i)}.ts`,
      `// Look ${String(i)}.\nexport const area = (w: number, h: number): number =>\n  w + h;\n\nexport const perimeter = (w: number, h: number): number =>\n  2 * (w + h);\n`,
    );
    must(made.ok, `look${String(i)}.ts: ${String(made.status)}`);
  }
  const shell = new Page("shell", session, agent);
  await shell.until("its shell", () =>
    shell.told.some((n) => field(n, "terminal") !== undefined),
  );

  const browsers: Record<string, Browser | undefined> = {};
  for (const [i, look] of looks.entries()) {
    const name = `${look.engine}-${String(look.width)}-${look.scheme}`;
    const phone = look.width < 500;
    const file = `look${String(i)}.ts`;
    let browser = browsers[look.engine];
    if (browser === undefined) {
      browser =
        look.engine === "chrome"
          ? await chromium.launch({ channel: "chrome" })
          : await webkit.launch();
      browsers[look.engine] = browser;
    }
    const ctx = await browser.newContext({
      viewport: { width: look.width, height: phone ? 844 : 900 },
      colorScheme: look.scheme,
      ...(phone
        ? {
            isMobile: look.engine === "chrome",
            hasTouch: true,
            deviceScaleFactor: 2,
          }
        : {}),
    });
    await ctx.addCookies([
      { name: "githost_session", value: session, url: BASE },
    ]);
    const p = await ctx.newPage();
    p.setDefaultTimeout(30_000);
    const errors: string[] = [];
    p.on("pageerror", (e) => errors.push(e.message));
    const shot = (what: string): Promise<void> => picture(p, `${name}-${what}`);
    onFail = (what) =>
      shot(
        `failed-${what
          .replace(/^[^:]*: /, "")
          .slice(0, 24)
          .replaceAll(/\W+/g, "-")}`,
      );
    const side = (label: RegExp) =>
      p
        .locator(phone ? ".ws-one" : ".ws-side-h")
        .getByRole("button", { name: label });
    const editor = p.locator(".ws-file:not([hidden]) .cm-content");

    await step(
      `${name}: it opens signed in, with its files and a terminal`,
      async () => {
        await p.goto(`${BASE}${codespacePath(agent)}`);
        await p.locator(".ws-tree .mc-row").first().waitFor();
        if (phone) await side(/^Terminal/).click();
        await opened(p);
        await p.locator(".mc-xterm .xterm-rows").waitFor();
        // Connecting says so; once it's open, nothing is said over it.
        await p
          .locator(".mc-term-state")
          .waitFor({ state: "detached", timeout: 60_000 })
          .catch(() => undefined);
        await p.locator(".mc-xterm").click();
        await p.keyboard.type("git -C shop log --oneline -1\n");
        await sleep(1500);
        await shot("terminal");
        const state = (await p.locator(".mc-term-state").allInnerTexts()).join(
          " ",
        );
        must(state === "", `the terminal says: ${state}`);
        if (phone) await side(/^Files/).click();
        await shot("arrive");
        return "tree and terminal";
      },
    );

    await step(
      `${name}: a file found by name, typed in while a command changes it`,
      async () => {
        await p.getByRole("button", { name: /^Find a file/ }).click();
        await p.keyboard.type(`shop/look${String(i)}`);
        await p.locator(".ws-find li").first().waitFor();
        await p.keyboard.press("Enter");
        await editor.waitFor();
        // A line of its own: the command changes line 3.
        await p.locator(".ws-file:not([hidden]) .cm-line").nth(0).click();
        await p.keyboard.press("End");
        await p.keyboard.type(" And mine.");
        const from = Date.now();
        shell.type(`sed -i 's/  w + h;/  w * h;/' ${clone}/${file}\r`);
        const until = Date.now() + 20_000;
        while (!(await editor.innerText()).includes("w * h")) {
          must(Date.now() < until, "the command's change never came in");
          await sleep(100);
        }
        const heard = Date.now() - from;
        const text = await editor.innerText();
        must(text.includes("And mine."), "my words stayed");
        await shot("shared");
        return `the change came in ${String(heard)} ms after it was typed, and mine stayed`;
      },
    );

    await step(
      `${name}: going to Changes saves, and a commit is made as the person`,
      async () => {
        await side(/^Changes/).click();
        const until = Date.now() + 20_000;
        for (;;) {
          const read = await call("file", {
            path: `${clone}/${file}`,
            auto: "1",
          });
          if ((await read.text()).includes("And mine.")) break;
          must(Date.now() < until, "never saved");
          await sleep(200);
        }
        const box = p.getByLabel("What you changed, for the commit");
        await box.fill(`Area multiplies (${name})`);
        await shot("changes");
        await p.getByRole("button", { name: /^Commit 1 file/ }).click();
        const said = p.locator(".ws-commit [role=status]");
        const end = Date.now() + 60_000;
        while (!(await said.innerText()).startsWith("Committed")) {
          must(
            Date.now() < end,
            "not committed: " + (await p.locator(".ws-commit").innerText()),
          );
          await sleep(200);
        }
        await shot("committed");
        return await said.innerText();
      },
    );

    await step(
      `${name}: the same line changed by both asks which to keep, and keeping both saves both`,
      async () => {
        await side(/^Files/).click();
        // Back to the file the way a person would: by name again, which brings its tab forward.
        await p.getByRole("button", { name: /^Find a file/ }).click();
        await p.keyboard.type(`shop/look${String(i)}`);
        await p.locator(".ws-find li").first().waitFor();
        await p.keyboard.press("Enter");
        await editor.waitFor();
        await p.locator(".ws-file:not([hidden]) .cm-line").nth(2).click();
        await p.keyboard.press("End");
        await p.keyboard.type(" // mine");
        shell.type(`sed -i 's/  w \\* h;/  w * h * 1;/' ${clone}/${file}\r`);
        const ask = p.locator(".ws-file:not([hidden]) .cm-clash");
        await ask.waitFor({ timeout: 20_000 });
        await shot("choose");
        await ask.getByRole("button", { name: "Keep both" }).click();
        await shot("kept");
        await p.keyboard.press("Control+s");
        const until = Date.now() + 20_000;
        for (;;) {
          const t = await (
            await call("file", { path: `${clone}/${file}`, auto: "1" })
          ).text();
          if (t.includes("// mine") && t.includes("w * h * 1")) break;
          must(Date.now() < until, "both never reached the file: " + t);
          await sleep(200);
        }
        return "asked, and both are in the file";
      },
    );

    await step(
      `${name}: an app a command starts shows beside the terminals, to open`,
      async () => {
        const port = 8100 + i;
        if (phone) await side(/^Terminal/).click();
        shell.type(
          `python3 -m http.server ${String(port)} >/dev/null 2>&1 &\r`,
        );
        const link = p.locator(".ws-app", { hasText: String(port) });
        await link.waitFor({ timeout: 30_000 });
        const href = (await link.getAttribute("href")) ?? "";
        must(href.includes(`-${String(port)}.`), `its address: ${href}`);
        await shot("running");
        shell.type(`kill %1\r`);
        return href;
      },
    );

    // githost was updated since the page was opened, so the scripts of what opens later are gone (githost/githost#867).
    await step(
      `${name}: a terminal and an editor whose scripts are gone say so, and the files stay`,
      async () => {
        const old = await ctx.newPage();
        try {
          await old.route(/\/_astro\/(?:MachineShell|CodeEditor)\./, (r) =>
            r.fulfill({ status: 404, body: "" }),
          );
          await old.goto(`${BASE}${codespacePath(agent)}`);
          await old.locator(".ws-tree .mc-row").first().waitFor();
          const missing = old.locator(".late-missing:visible");
          if (phone)
            await old
              .locator(".ws-one")
              .getByRole("button", { name: /^Terminal/ })
              .click();
          await missing.first().waitFor();
          await picture(old, `${name}-terminal-gone`);
          if (phone)
            await old
              .locator(".ws-one")
              .getByRole("button", { name: /^Files/ })
              .click();
          await old.getByRole("button", { name: /^Find a file/ }).click();
          await old.keyboard.type(`shop/look${String(i)}`);
          await old.locator(".ws-find li").first().waitFor();
          await old.keyboard.press("Enter");
          await old.locator(".ws-file:not([hidden]) .late-missing").waitFor();
          must(
            (await old.locator(".ws-tree .mc-row").count()) > 0,
            "the files went",
          );
          await picture(old, `${name}-editor-gone`);
          return await missing.first().innerText();
        } finally {
          await old.close();
        }
      },
    );

    await step(
      `${name}: a fix for something harmful is said above the terminal, which carries on`,
      async () => {
        const kept = await ctx.newPage();
        try {
          await kept.clock.install();
          let next = false;
          const say = async (
            route: Parameters<Parameters<Tab["route"]>[1]>[0],
          ): Promise<void> => {
            try {
              const res = await route.fetch();
              if (!next) return await route.fulfill({ response: res });
              await route.fulfill({
                response: res,
                headers: { ...res.headers(), "x-githost-version": "next" },
                body: (await res.text()).replace(
                  /(name="githost-version" content=")[^"]*(" data-fixes=")[^"]*/,
                  "$1next$21",
                ),
              });
            } catch (e) {
              console.log(`route: ${String(e).split("\n")[0] ?? ""}`);
            }
          };
          const path = codespacePath(agent);
          await kept.route((u) => u.pathname === path, say);
          await kept.route((u) => u.pathname === "/-/machine/ports", say);
          await kept.goto(`${BASE}${path}`);
          await kept.locator(".ws-tree .mc-row").first().waitFor();
          if (phone)
            await kept
              .locator(".ws-one")
              .getByRole("button", { name: /^Terminal/ })
              .click();
          await opened(kept);
          await kept.locator(".mc-xterm .xterm-rows").waitFor();
          next = true;
          const words = kept.getByText(/^githost was updated to fix/);
          for (let m = 0; m < 24 && (await words.count()) === 0; m++) {
            await kept.clock.runFor(30_000);
            await sleep(200);
          }
          await words.waitFor();
          const text = await words.innerText();
          const over = await kept.evaluate(
            "document.documentElement.scrollHeight - innerHeight",
          );
          must(
            Number(over) <= 0,
            `it's ${String(over)} px taller than the screen`,
          );
          must(text.includes("carries on"), text);
          await picture(kept, `${name}-updated`);
          return text;
        } finally {
          await kept.close();
        }
      },
    );

    must(errors.length === 0, `${name}: the page threw: ${errors.join(" / ")}`);
    await ctx.close();
  }
  for (const b of Object.values(browsers)) await b?.close();
  shell.leave();
} catch (error) {
  failed = true;
  console.log("FAILED  " + String(error));
  console.log(said.slice(-40).join("\n"));
} finally {
  serve.kill("SIGTERM");
}
await sleep(3_000);
process.exit(failed ? 1 : 0);
