// A codespace of one's own, worked in by keyboard alone (program#489): what's typed goes where somebody would expect it,
// and the keyboard is never left nowhere. Each key's landing is said, and one that's wrong fails the walk.
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     WALK_IDLE_SECS=60 GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-codespace-keys.ts
// WALK_BROWSER=webkit walks it in Safari's engine.
import { chromium, webkit } from "playwright-core";
import { field, machineWalk } from "./walk-machine.ts";

const HERE = `(() => {
  let el = document.activeElement;
  if (el === null || el === document.body) return "(the page)";
  const r = el.getBoundingClientRect();
  const s = getComputedStyle(el);
  const say = (el.getAttribute("aria-label") ?? (el.labels?.[0]?.innerText || el.innerText || el.value || el.title || "")).replace(/\\s+/g, " ").slice(0, 90);
  const seen = r.width > 1 && r.height > 1 && r.bottom > 0 && r.top < innerHeight;
  const ring = (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== "none";
  return el.tagName.toLowerCase() + (el.getAttribute("role") ? "[" + el.getAttribute("role") + "]" : "") + (typeof el.className === "string" && el.className ? "." + el.className.split(" ")[0] : "") + " “" + say + "”" + (seen ? "" : " NOT SEEN") + (ring ? "" : " no ring on it");
})()`;

await machineWalk(async (w) => {
  const { base } = w;
  const api = async (method: string, path: string, body?: unknown) => {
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
  const owner = w.agent.split("/")[0] ?? "";
  // Something to move through.
  for (const path of [
    "src/tides.ts",
    "src/moon.ts",
    "docs/how.md",
    "package.json",
  ])
    await api("PUT", `/repos/${owner}/shop/contents/${path}`, {
      message: "Add " + path,
      content: Buffer.from(`// ${path}\nconst one = 1;\n`).toString("base64"),
    });
  const down = Date.now();
  const state = async () =>
    (await w.cs("view", "-c", w.codespace, "--json", "state", "-q", ".state"))
      .out;
  while ((await state()) !== "Shutdown" && Date.now() - down < 600_000) {
    await w.cs("stop", "-c", w.codespace);
    await new Promise((r) => setTimeout(r, 10_000));
  }
  const repo = await api("GET", `/repos/${owner}/shop`);
  const made = await api("POST", "/user/codespaces", {
    repository_id: field(repo, "id"),
    ref: "main",
    machine: "standard-1",
  });
  const name = String(field(made, "name"));
  const at = Date.now();
  let own = "";
  while (own !== "Available" && Date.now() - at < 600_000) {
    await new Promise((r) => setTimeout(r, 3_000));
    own = String(field(await api("GET", "/user/codespaces/" + name), "state"));
  }
  w.step("the codespace", { name, own });

  const browser = await (
    process.env["WALK_BROWSER"] === "webkit" ? webkit : chromium
  ).launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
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
  const page = await context.newPage();
  page.on("response", (r) => {
    if (
      r.url().includes("/names") ||
      (r.status() >= 400 && r.url().includes(base))
    )
      console.log(`  ${String(r.status())} ${new URL(r.url()).pathname}`);
  });
  page.setDefaultTimeout(20_000);
  const here = () => page.evaluate<string>(HERE);
  const shot = async (what: string) => {
    const b = (await page.screenshot({ type: "jpeg", quality: 60 })).toString(
      "base64",
    );
    const parts = b.match(/.{1,8000}/g) ?? [];
    parts.forEach((p, i) => {
      console.log(
        `picture ${what} ${String(i + 1)}/${String(parts.length)} ${p}`,
      );
    });
  };
  /** Presses `key`, and says where the keyboard is after it. */
  const press = async (key: string, wait = 250) => {
    await page.keyboard.press(key);
    await page.waitForTimeout(wait);
    const h = await here();
    console.log(`  ${key.padEnd(16)} → ${h}`);
    return h;
  };
  const part = async (what: string, f: () => Promise<void>) => {
    console.log(`\n## ${what}`);
    try {
      await f();
    } catch (e) {
      w.fail(`${what}: ${String(e).split("\n")[0] ?? ""}`);
    }
    await shot(what.replace(/\W+/g, "-")).catch(() => undefined);
  };

  await page.goto(`${base}/codespaces/${name}`);
  await page
    .locator(".ws-tree .mc-row-open")
    .first()
    .waitFor({ timeout: 120_000 });
  await page.waitForTimeout(4000);
  /** Fails unless the keyboard is on what it should be. */
  const on = (what: string, h: string, re: RegExp) => {
    console.log(`  ${re.test(h) ? "ok  " : "FAIL"} ${what}`);
    if (!re.test(h)) w.fail(`${what}: the keyboard is on ${h}`);
    return re.test(h);
  };
  const file = async (path: string) =>
    (await w.cs("ssh", "-c", name, "--", `cat /workspaces/shop/${path}`)).out;
  const terminal = /xterm-helper/;
  const editor = /cm-content/;
  const text = () =>
    page.evaluate<string>(
      `document.querySelector(".ws-file:not([hidden]) .cm-content")?.innerText ?? ""`,
    );

  await part("the terminal by its key", async () => {
    await press("Control+p", 700);
    await page.keyboard.type("moon");
    await page.waitForTimeout(800);
    // Its names may not have come yet: Enter is kept until they have. That can take a while here: `docker commit`
    // freezes the machine as its disk is first saved (scripts/agent-container-host.ts).
    await page.keyboard.press("Enter");
    await page
      .locator(".ws-find")
      .waitFor({ state: "detached", timeout: 60_000 })
      .catch(() => undefined);
    await page.waitForTimeout(800);
    if (!on("a file found is ready to type in", await here(), editor))
      console.log(
        "  the finder says: " +
          (await page.evaluate<string>(
            `document.querySelector(".ws-find")?.innerText ?? "(it's gone)"`,
          )),
      );
    const before = await text();
    on(
      "from the editor the key goes to the terminal, open already",
      await press("Control+Backquote", 800),
      terminal,
    );
    await page.keyboard.type("echo typed > typed.txt");
    await press("Enter", 1500);
    if ((await text()) !== before) w.fail("a command went into the file");
    on(
      "from the terminal it's back in the editor",
      await press("Control+Backquote", 800),
      editor,
    );
    await shot("put-away");
    on(
      "and to the terminal, brought back",
      await press("Control+Backquote", 800),
      terminal,
    );
    await page.keyboard.type("echo again >> typed.txt");
    await press("Enter", 1500);
    const typed = await file("typed.txt");
    if (typed.trim() !== "typed\nagain")
      w.fail(`the terminal got ${JSON.stringify(typed)}`);
    await press("F6");
  });
  await part("the row menu gives its place back", async () => {
    await page.reload();
    await page.locator(".ws-tree .mc-row-open").first().waitFor();
    await page.waitForTimeout(3000);
    on(
      "before any file is open the key goes to the terminal",
      await press("Control+Backquote", 1500),
      terminal,
    );
    on(
      "with nowhere to go back to, the bar has it",
      await press("Control+Backquote", 800),
      /ws-dockbar/,
    );
    on("the bar's own press", await press("Enter", 1000), terminal);
    await press("F6");
    await page.evaluate(
      `document.querySelector('.ws-tree [data-path="package.json"]').focus()`,
    );
    on("the row's “…”", await press("Tab"), /mc-take/);
    await press("Enter");
    on("Escape is back on it", await press("Escape", 500), /mc-take.*package/);
    await press("Enter");
    await press("ArrowDown");
    await press("ArrowDown");
    await press("Enter", 600);
    on(
      "Escape from a rename is back on the row",
      await press("Escape", 600),
      /mc-row-open.*package/,
    );
    await press("Tab");
    await press("Enter");
    await press("ArrowDown");
    await press("ArrowDown");
    await press("Enter", 600);
    await page.keyboard.press("Control+a");
    await page.keyboard.type("parcel.json");
    on("renamed, it's on it", await press("Enter", 2500), /mc-row.*parcel/);
    page.once("dialog", (d) => void d.accept());
    await press("Tab");
    await press("Enter");
    await press("End");
    on(
      "deleted, it's on the row beside it",
      await press("Enter", 2500),
      /mc-row-open/,
    );
  });
  await part("a new file is ready to type in", async () => {
    await page.locator('button[title="New file"]').focus();
    await press("Enter", 500);
    on("Escape is back on the button", await press("Escape", 500), /New file/);
    await press("Enter", 500);
    await page.keyboard.type("notes.md");
    on("the editor", await press("Enter", 3500), editor);
    await page.keyboard.type("Tide notes");
    await page.waitForTimeout(300);
    await shot("new-file");
    await press("Control+s", 2000);
    // Beside the file that shows, as its box says.
    const got = await file("src/notes.md");
    if (got.trim() !== "Tide notes") w.fail(`src/notes.md is ${got}`);
    await press("Control+p", 700);
    await page.keyboard.type("how.md");
    await page.waitForTimeout(800);
    await press("Escape", 500);
    await press("Control+p", 700);
    on(
      "from the finder the key goes to the terminal",
      await press("Control+Backquote", 1000),
      terminal,
    );
    await press("F6");
    await press("Control+p", 700);
    await page.keyboard.type("how.md");
    await page.waitForTimeout(800);
    on(
      "one to read is ready to scroll",
      await press("Enter", 2500),
      /ws-md|markdown/,
    );
  });
  await part("a commit says what came of it", async () => {
    await page.locator('.ws-side-h button:has-text("Changes")').focus();
    await press("Enter", 3000);
    for (let i = 0; i < 16; i++) {
      const h = await press("Tab", 100);
      if (/^input/.test(h)) {
        await press("Space");
        await press("Space");
      }
      if (/^textarea/.test(h)) break;
    }
    await page.keyboard.type("Notes by keyboard");
    on("what came of it", await press("Control+Enter", 8000), /ws-good/);
  });
  await browser.close();
});
