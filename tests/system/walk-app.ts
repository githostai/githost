// A walk, not a test: a person opens an app running in their agent's machine in their own browser, at the app's own
// address (program#474, docs/contributing/ports.md). Chrome and WebKit, each: a Vite app with its live
// updates, a form, a second app beside it trying what a page isn't allowed, an app that isn't up yet, and
// a machine that's asleep, and signing out; and what the machine's pages are told listens there. Then a codespace of
// the person's own, made as gh makes one: its app at its own name, live, and what its page is told. Prints what a page costs in requests, bytes and time.
// WALK_PICTURES=1 prints each of githost's own pages on the way as pictures too, in Chromium, 390 and 1440 wide, light
// and dark, in base64, since a run elsewhere brings back nothing but its log: `picture <name> <part>/<parts> <base64>`.
//
//   npx playwright-core install --with-deps chromium webkit &&
//     docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     WALK_IDLE_SECS=120 GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-app.ts    (Linux, away.ts)
import { execFileSync } from "node:child_process";
import { chromium, webkit, type Browser, type Page } from "playwright-core";
import { formatAppLabel } from "../../packages/lib/src/app-address.ts";
import { field, machineWalk } from "./walk-machine.ts";

await machineWalk(async (w) => {
  const { base, check, inside } = w;
  const says = (what: string, out: unknown, ok: boolean): void => {
    check(
      what,
      { code: null, out: typeof out === "string" ? out : JSON.stringify(out) },
      ok,
    );
  };
  const at = (port: number, path = "/"): string =>
    `http://${formatAppLabel({ agentId: w.agentId, port })}.localhost:${new URL(base).port}${path}`;

  const picture = async (page: Page, name: string): Promise<void> => {
    if (process.env.WALK_PICTURES !== "1") return;
    if (page.context().browser()?.browserType().name() !== "chromium") return;
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({
          width,
          height: width === 390 ? 844 : 900,
        });
        await page.emulateMedia({ colorScheme });
        const image = (
          await page.screenshot({ type: "jpeg", quality: 70, fullPage: true })
        ).toString("base64");
        const parts = image.match(/.{1,8000}/g) ?? [];
        const shot = `${name}-${String(width)}-${colorScheme}`;
        for (const [i, part] of parts.entries())
          console.log(
            `picture ${shot} ${String(i + 1)}/${String(parts.length)} ${part}`,
          );
      }
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.emulateMedia({ colorScheme: null });
  };

  const vite =
    "cd ~/app && (setsid nohup npx vite --port 5173 --strictPort > vite.log 2>&1 &)";
  const made = await inside(
    [
      "mkdir -p ~/app && cd ~/app && npm init -y > /dev/null && npm install --no-audit --no-fund vite react react-dom 2>&1 | tail -2",
      `echo '<h1 id="h">first</h1><div id="r"></div><script type="module" src="/main.js"></script>' > index.html`,
      `echo 'import * as React from "react"; import { createRoot } from "react-dom/client"; document.title = "one"; createRoot(document.getElementById("r")).render(React.createElement("p", null, "react")); import.meta.hot?.accept();' > main.js`,
      // A plain server beside it: a form, a cookie, and what it was sent, said back.
      `cat > plain.cjs <<'APP'
const http = require("http");
http.createServer((q, r) => {
  let body = "";
  q.on("data", (d) => (body += d)).on("end", () => {
    if (q.url === "/form") {
      r.setHeader("content-type", "text/html");
      return r.end('<form method="post" action="/save"><input name="a" value="1"><button>Save</button></form>');
    }
    if (q.url === "/save") {
      r.writeHead(303, { location: "http://localhost:3000/saved", "set-cookie": "mine=" + encodeURIComponent(body) });
      return r.end();
    }
    r.setHeader("content-type", "application/json");
    r.end(JSON.stringify({ method: q.method, url: q.url, headers: q.headers, body }));
  });
}).listen(3000, "127.0.0.1");
APP`,
      "(setsid nohup node plain.cjs > /dev/null 2>&1 &)",
      vite,
      "sleep 4; tail -3 vite.log",
    ].join("\n"),
  );
  check("two apps started inside", made, made.code === 0);

  const signedIn = async (browser: Browser): Promise<Page> => {
    const context = await browser.newContext();
    await context.addCookies([
      {
        name: "githost_session",
        value: w.session,
        domain: "127.0.0.1",
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
    return await context.newPage();
  };

  let edit = 0;
  for (const engine of [chromium, webkit]) {
    const name = engine.name();
    const browser = await engine.launch();
    try {
      const page = await signedIn(browser);

      // What the machine's pages are told listens there: each port by the name its program is known by, its own
      // address, and the name gh knows the machine by. On Linux the walk's machine shares the runner's network
      // (scripts/agent-container-host.ts), so the runner's own listeners are listed too, as another user's.
      await page.goto(`${base}/agents/${w.agent}/codespace`);
      const asked: unknown = await page.evaluate(
        `fetch("/-/machine/ports?agent=${encodeURIComponent(w.agent)}").then((r) => r.json())`,
      );
      const ports: unknown[] = Array.isArray(field(asked, "ports"))
        ? (field(asked, "ports") as unknown[])
        : [];
      const vite = ports.find((p) => field(p, "port") === 5173);
      says(
        `${name}: the machine's pages are told of port 5173, by its program's name, its address and gh's name for the machine`,
        { codespace: field(asked, "codespace"), vite },
        field(asked, "codespace") === w.codespace &&
          field(vite, "program") === "node vite" &&
          field(vite, "address") === at(5173).slice(0, -1),
      );
      const seen: { url: string; status: number; bytes: number }[] = [];
      const counting: Promise<unknown>[] = [];
      page.on("response", (res) => {
        counting.push(
          res
            .body()
            .catch(() => Buffer.alloc(0))
            .then((b) =>
              seen.push({
                url: res.url(),
                status: res.status(),
                bytes: b.length,
              }),
            ),
        );
      });
      const t = Date.now();
      await page.goto(at(5173), { waitUntil: "networkidle" });
      const first = Date.now() - t;
      await Promise.all(counting);
      says(
        `${name}: the Vite app, opened by somebody signed in to githost`,
        {
          at: page.url(),
          title: await page.title(),
          react: await page.locator("#r").textContent(),
        },
        page.url() === at(5173) &&
          (await page.locator("#r").textContent()) === "react",
      );
      const again = Date.now();
      await page.reload({ waitUntil: "networkidle" });
      says(
        `${name}: what it cost`,
        {
          requests: seen.length,
          bytes: seen.reduce((n, r) => n + r.bytes, 0),
          firstMs: first,
          reloadMs: Date.now() - again,
          trip: seen
            .slice(0, 4)
            .map((r) => `${String(r.status)} ${r.url.slice(0, 90)}`),
        },
        true,
      );
      const title = `edited ${String(++edit)}`;
      await inside(
        `cd ~/app && sed -i 's/document.title = "[^"]*"/document.title = "${title}"/' main.js`,
      );
      const live = await page
        .waitForFunction(`document.title === ${JSON.stringify(title)}`, null, {
          timeout: 30_000,
        })
        .then(
          () => true,
          () => false,
        );
      says(
        `${name}: an edit inside shows in the page, live`,
        await page.title(),
        live,
      );

      // A form in the other app, which redirects to its own localhost address and sets a cookie.
      await page.goto(at(3000, "/form"));
      await page.getByRole("button", { name: "Save" }).click();
      await page.waitForURL(at(3000, "/saved"));
      const told: unknown = JSON.parse((await page.textContent("body")) ?? "");
      const headers = JSON.stringify(Reflect.get(Object(told), "headers"));
      says(
        `${name}: a form posted, and where the app sent the browser`,
        told,
        headers.includes("mine=a%3D1") &&
          !headers.includes("githost_app") &&
          !headers.includes("x-githost") &&
          !headers.includes('"cf-'),
      );

      // What a page served from the machine can do to githost, and to the app beside it.
      const reach: unknown = await page.evaluate(`(async () => {
        const githost = ${JSON.stringify(base)}, other = ${JSON.stringify(at(5173))};
        const tried = async (url, init) => {
          try {
            const res = await fetch(url, { credentials: "include", ...init });
            return res.status + " " + res.type + " " + (await res.text()).slice(0, 60);
          } catch {
            return "refused";
          }
        };
        const socket = await new Promise((done) => {
          const ws = new WebSocket(other.replace("http", "ws"), "vite-hmr");
          ws.onopen = () => done("opened");
          ws.onerror = () => done("refused");
        });
        return {
          cookie: document.cookie,
          user: await tried(githost + "/api/v3/user", {}),
          home: await tried(githost + "/", {}),
          blind: await tried(githost + "/", { mode: "no-cors" }),
          other: await tried(other, {}),
          post: await tried(other, { method: "POST", body: "x" }),
          socket,
        };
      })()`);
      says(
        `${name}: what an app's page can reach of githost, and of the app beside it`,
        reach,
        !String(field(reach, "cookie")).includes("githost") &&
          ["user", "home", "other", "post", "socket"].every(
            (k) => field(reach, k) === "refused",
          ),
      );
      await page.evaluate(`(() => {
        const form = document.createElement("form");
        form.method = "post";
        form.action = ${JSON.stringify(at(5173))};
        document.body.append(form);
        form.submit();
      })()`);
      await page.waitForURL(at(5173));
      const posted = await page.textContent("body");
      await picture(page, "another-apps-page");
      says(
        `${name}: a form in one app posting to the other`,
        posted ?? "",
        posted?.includes("from its own pages only") === true,
      );

      // Not up yet, and then up.
      const late = edit === 1 ? 4100 : 4200;
      await page.goto(at(late));
      const waiting = await page.locator("h1").textContent();
      await picture(page, "nothing-listening");
      await inside(
        `(setsid nohup node -e 'require("http").createServer((q,r)=>r.end("here now")).listen(${String(late)})' > /dev/null 2>&1 &)`,
      );
      // By its text: that page's own policy refuses the script waitForFunction would run in it.
      const came = await page
        .getByText("here now", { exact: true })
        .waitFor({ timeout: 20_000 })
        .then(
          () => true,
          () => false,
        );
      says(
        `${name}: an app that isn't up yet, then is`,
        { waiting, came },
        came,
      );

      // A machine that isn't theirs, or isn't there: githost says the same for both.
      await page.goto(
        at(5173).replace(
          formatAppLabel({ agentId: w.agentId, port: 5173 }),
          formatAppLabel({ agentId: w.agentId + 1_000_000, port: 5173 }),
        ),
      );
      const none = (await page.locator("h1").textContent()) ?? "";
      await picture(page, "not-yours");
      says(
        `${name}: a machine they can't open`,
        { at: page.url().split("?")[0], none },
        none.includes("nothing here you can open"),
      );

      // Someone githost doesn't know, and githost's own processes in the machine.
      const stranger = await (await browser.newContext()).newPage();
      await stranger.goto(at(5173, "/deep?x=1"));
      says(
        `${name}: signed out, it's githost's sign-in and then back`,
        stranger.url(),
        new URL(stranger.url()).pathname === "/signin" &&
          stranger
            .url()
            .includes(encodeURIComponent(encodeURIComponent("/deep?x=1"))),
      );
      // Back from githost in a browser that kept no cookie here: one that has never been to the address.
      const noCookies = await (await browser.newContext()).newPage();
      await noCookies.goto(at(5173, "/.githost/open?code=x"));
      const blocked = (await noCookies.locator("h1").textContent()) ?? "";
      await picture(noCookies, "cookies-blocked");
      says(
        `${name}: back from githost with no cookie kept here`,
        blocked,
        blocked.includes("didn't keep a cookie"),
      );
      await page.goto(at(7703));
      says(
        `${name}: githost's own door in the machine isn't an app`,
        (await page.locator("h1").textContent()) ?? "",
        (await page.locator("h1").textContent())?.startsWith(
          "Nothing is running",
        ) === true,
      );
    } finally {
      await browser.close();
    }
  }

  const browser = await chromium.launch();
  try {
    const page = await signedIn(browser);
    // Asleep, and woken from the page. What ran there doesn't come back, so its port waits for it to be started.
    // A stop is refused while the agent works, so it's asked until the agent has gone to sleep (WALK_IDLE_SECS).
    const state = async (): Promise<string> =>
      (await w.cs("view", "-c", w.codespace, "--json", "state", "-q", ".state"))
        .out;
    const down = Date.now();
    let stopped = await w.cs("stop", "-c", w.codespace);
    while ((await state()) !== "Shutdown" && Date.now() - down < 600_000) {
      await new Promise((r) => setTimeout(r, 10_000));
      if (stopped.code !== 0) stopped = await w.cs("stop", "-c", w.codespace);
    }
    const slept = await state();
    check(
      `asleep after ${String(Math.round((Date.now() - down) / 1000))} s (${slept})`,
      stopped,
      slept === "Shutdown",
    );
    // A codespace of the person's own, made as `gh codespace create` makes one, while the agent's machine sleeps: on
    // Linux the walk's containers share the runner's network, so two at once would want one door. Docker here is
    // shared, so its container is the one that wasn't there before; its app is started there as its person would in its terminal.
    const docker = (...args: string[]): string =>
      execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();
    const containers = (): string[] =>
      docker("ps", "-q", "--filter", "name=githost-ac-")
        .split("\n")
        .filter((id) => id !== "");
    const existing = containers();
    const api = async (
      method: string,
      path: string,
      body?: unknown,
    ): Promise<unknown> => {
      const res = await fetch(base + "/api/v3" + path, {
        method,
        headers: {
          Authorization: "Bearer " + w.token,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return await res.json();
    };
    // The repository the walk made, its person's.
    const repo = await api(
      "GET",
      "/repos/" + (w.agent.split("/")[0] ?? "") + "/shop",
    );
    const made = await api("POST", "/user/codespaces", {
      repository_id: field(repo, "id"),
      ref: "main",
      machine: "standard-1",
    });
    const name = String(field(made, "name"));
    const madeAt = Date.now();
    let ownState = "";
    while (ownState !== "Available" && Date.now() - madeAt < 600_000) {
      await new Promise((r) => setTimeout(r, 3_000));
      ownState = String(
        field(await api("GET", "/user/codespaces/" + name), "state"),
      );
    }
    const container = containers().find((id) => !existing.includes(id)) ?? "";
    says(
      `a codespace of the person's own, up in ${String(Math.round((Date.now() - madeAt) / 1000))} s`,
      { name, state: ownState, container },
      ownState === "Available" && container !== "",
    );
    const ownAt = (port: number, path = "/"): string =>
      `http://${formatAppLabel({ codespace: name, port })}.localhost:${new URL(base).port}${path}`;
    const inOwn = (script: string): string =>
      docker("exec", container, "sh", "-c", script);
    const started = inOwn(
      [
        "mkdir -p /tmp/own && cd /tmp/own && npm init -y > /dev/null && npm install --no-audit --no-fund vite 2>&1 | tail -1",
        `echo '<h1 id="h">own</h1><script type="module" src="/main.js"></script>' > index.html`,
        `echo 'document.title = "own"; import.meta.hot?.accept();' > main.js`,
        "(setsid nohup npx vite --port 5174 --strictPort > vite.log 2>&1 &)",
        "sleep 4; tail -3 vite.log",
      ].join("\n"),
    );
    says("its app started in it", started, true);
    let ownEdit = 0;
    for (const engine of [chromium, webkit]) {
      const browser = await engine.launch();
      try {
        const page = await signedIn(browser);
        const engineName = engine.name();
        await page.goto(`${base}/codespaces/${name}`);
        const asked: unknown = await page.evaluate(
          `fetch("/-/machine/ports?codespace=${encodeURIComponent(name)}").then((r) => r.json())`,
        );
        const listed = (
          Array.isArray(field(asked, "ports"))
            ? (field(asked, "ports") as unknown[])
            : []
        ).find((p) => field(p, "port") === 5174);
        says(
          `${engineName}: its page is told of port 5174 at the codespace's own address`,
          { codespace: field(asked, "codespace"), listed },
          field(asked, "codespace") === name &&
            field(listed, "address") === ownAt(5174).slice(0, -1),
        );
        await page.goto(ownAt(5174), { waitUntil: "networkidle" });
        says(
          `${engineName}: its app, opened by its person`,
          {
            at: page.url(),
            h1: await page
              .locator("h1")
              .first()
              .textContent({ timeout: 10_000 })
              .catch(() => null),
          },
          page.url() === ownAt(5174) &&
            (await page.locator("#h").textContent()) === "own",
        );
        const title = `own edited ${String(++ownEdit)}`;
        inOwn(
          `cd /tmp/own && sed -i 's/document.title = "[^"]*"/document.title = "${title}"/' main.js`,
        );
        const live = await page
          .waitForFunction(
            `document.title === ${JSON.stringify(title)}`,
            null,
            { timeout: 30_000 },
          )
          .then(
            () => true,
            () => false,
          );
        says(
          `${engineName}: an edit in it shows in the page, live`,
          await page.title(),
          live,
        );
        // Another port: an origin of its own, whose pass is its own, so it goes round githost for it first.
        await page.goto(
          ownAt(5174).replace(
            formatAppLabel({ codespace: name, port: 5174 }),
            formatAppLabel({ codespace: name, port: 5175 }),
          ),
        );
        says(
          `${engineName}: another port of it is an address of its own, and waits for its app`,
          (await page.locator("h1").textContent()) ?? "",
          (await page.locator("h1").textContent())?.startsWith(
            "Nothing is running",
          ) === true,
        );
        await picture(page, "own-nothing-listening");
      } finally {
        await browser.close();
      }
    }
    const ownStopped = await w.cs("stop", "-c", name);
    check(
      "the codespace put to sleep, for the agent's machine to wake",
      ownStopped,
      ownStopped.code === 0,
    );
    const stoppedAt = Date.now();
    while (containers().includes(container) && Date.now() - stoppedAt < 120_000)
      await new Promise((r) => setTimeout(r, 2_000));

    await page.goto(at(5173, "/deep?x=1"));
    const asleep = (await page.locator("h1").textContent()) ?? "";
    await picture(page, "asleep");
    const woken = Date.now();
    await page.getByRole("button", { name: "Wake it" }).click();
    const waking = (await page.locator("h1").textContent()) ?? "";
    await picture(page, "waking");
    // What it says once it has stopped asking, three minutes on: the same page with an older start.
    const wakingAt = new URL(page.url());
    const gaveUp = new URL(wakingAt);
    gaveUp.searchParams.set("since", "1");
    await page.goto(gaveUp.href);
    const gaveUpSays = (await page.locator("h1").textContent()) ?? "";
    await picture(page, "waking-gave-up");
    wakingAt.searchParams.set("since", String(Date.now()));
    await page.goto(wakingAt.href);
    const back = await page
      .waitForURL(at(5173, "/deep?x=1"), { timeout: 120_000 })
      .then(
        () => true,
        () => false,
      );
    says(
      "asleep, woken from its page, and back at the address first asked for",
      {
        asleep,
        waking,
        back,
        seconds: Math.round((Date.now() - woken) / 1000),
        gaveUpSays,
        then: await page.locator("h1").textContent(),
      },
      asleep.endsWith("is asleep") && !asleep.startsWith("'s") && back,
    );
    const restarted = await inside(
      "cd ~/app && ([ -d node_modules ] || npm install --no-audit --no-fund 2>&1 | tail -1); " +
        vite +
        "; sleep 4; tail -3 vite.log",
    );
    check("the app started again inside", restarted, restarted.code === 0);

    // Signed out on githost, the pages it opened end within the minute a grant lasts.
    await page.goto(at(5173));
    const own = (): Promise<unknown> =>
      page.evaluate(`fetch("/main.js?" + Date.now()).then((r) => r.status)`);
    const before = await own();
    const out = await fetch(base + "/signin/out", {
      method: "POST",
      headers: { Cookie: `githost_session=${w.session}`, Origin: base },
      redirect: "manual",
    });
    const t = Date.now();
    let after = await own();
    while (after === 200 && Date.now() - t < 90_000) {
      await new Promise((r) => setTimeout(r, 2_000));
      after = await own();
    }
    const seconds = Math.round((Date.now() - t) / 1000);
    says(
      "signed out on githost, the app's page ends",
      { before, signout: out.status, after, seconds },
      before === 200 && after === 401 && seconds <= 62,
    );
  } finally {
    await browser.close();
  }
});
