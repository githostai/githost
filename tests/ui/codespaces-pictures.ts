// Pictures of the codespace pages on web's review serve (program#474), at 390 and 1440, light and dark (build web first).
// node tests/ui/codespaces-pictures.ts <folder> [new|org|day:<date>]; ONLY=list,new picks pages, PAGE=/path NAME=x one page.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { chrome } from "./chrome.ts";

const out = process.argv[2] ?? "shots";
const fresh = process.argv[3] === "new";
mkdirSync(out, { recursive: true });
const serve = spawn(
  "node",
  [
    new URL("../../apps/web/test/review-serve.ts", import.meta.url).pathname,
    "8791",
    ...(fresh
      ? ["new"]
      : process.argv[3]?.startsWith("day:") === true
        ? [process.argv[3].slice(4)]
        : []),
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);
serve.stderr.on("data", (d) => console.log("serve:", String(d).trim()));
const { base, cookie } = await new Promise<{ base: string; cookie: string }>(
  (ok, no) => {
    let said = "";
    serve.on("exit", () => no(new Error("the serve ended")));
    serve.stdout.on("data", (d) => {
      said += String(d);
      const b = /^ready: (\S+)/m.exec(said)?.[1];
      const c = /githost_session=(\S+) on/.exec(said)?.[1];
      if (b !== undefined && c !== undefined) ok({ base: b, cookie: c });
    });
  },
);

const week = "/codespaces/week-numbers-3333333333333333/settings";
const day =
  process.argv[3]?.startsWith("day:") === true
    ? process.argv[3].slice(4)
    : undefined;
interface Page {
  readonly name: string;
  readonly path: string;
  readonly count?: string | undefined;
}
const every: Page[] = [
  { name: "list", path: "/codespaces" },
  { name: "saved-delete", path: "/codespaces?ask=saved&of=2#saved-delete" },
  { name: "new", path: "/codespaces/new?repo=acceptance/atlas" },
  {
    name: "new-ten",
    path: "/codespaces/new?repo=acceptance/atlas&agents=1",
    count: "10",
  },
  { name: "new-refused", path: "/codespaces/new?repo=acceptance/empty-repo" },
  { name: "new-ask", path: "/codespaces/new?repo=grace/notes" },
  { name: "settings", path: week },
  { name: "select", path: "/codespaces?select=1" },
  {
    name: "delete",
    path: "/codespaces?ask=delete&name=week-numbers-3333333333333333",
  },
  {
    name: "delete-two",
    path: "/codespaces?ask=delete&name=week-numbers-3333333333333333&name=harbor-2222222222222222",
  },
  { name: "sleep", path: "/codespaces?ask=stop&name=harbor-2222222222222222" },
  { name: "org", path: "/orgs/acceptance/settings/codespaces" },
  { name: "org-stop", path: "/orgs/acceptance/settings/codespaces?stop=31" },
  {
    name: "delete-unlooked",
    path: "/codespaces/ledger-5555555555555555/settings?confirm=delete",
  },
];
const org = process.argv[3] === "org";
const pages: Page[] =
  day !== undefined
    ? [{ name: day, path: "/settings/instance/backups", count: undefined }]
    : org
      ? [
          {
            name: "org",
            path: "/orgs/acceptance/settings/codespaces",
            count: undefined,
          },
        ]
      : fresh
        ? [{ name: "first", path: "/codespaces", count: undefined }]
        : every;
const path = process.env["PAGE"];
if (path !== undefined)
  pages.splice(0, pages.length, {
    name: process.env["NAME"] ?? "page",
    path,
    count: undefined,
  });
const only = (process.env["ONLY"] ?? "").split(",").filter((n) => n !== "");
if (only.length > 0)
  pages.splice(0, pages.length, ...pages.filter((p) => only.includes(p.name)));
const b = await chrome();
try {
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const ctx = await b.newContext({
        viewport: { width, height: 900 },
        colorScheme,
        isMobile: width < 500,
      });
      await ctx.addCookies([
        { name: "githost_session", value: cookie, url: base },
      ]);
      const page = await ctx.newPage();
      page.on("pageerror", (e) => console.log("pageerror", e.message));
      // With the page's own policy on, as every reader has it, what it refuses is said.
      page.on("console", (m) => {
        if (m.text().includes("Content Security Policy"))
          console.log("refused", m.text());
      });
      for (const p of pages) {
        const r = await page.goto(base + p.path, { waitUntil: "load" });
        if (p.count !== undefined) await page.fill("[name=count]", p.count);
        const m = await page.evaluate(() => ({
          w: document.documentElement.scrollWidth,
          h: document.documentElement.scrollHeight,
        }));
        if (r?.status() !== 200 || m.w > width)
          console.log(p.name, width, "status", r?.status(), "width", m.w);
        const tall = Math.min(3600, Math.max(700, m.h));
        await page.setViewportSize({ width, height: tall });
        // A frame can come back scaled down (the page narrow, a strip beside it): its height says so, so take it again.
        let cut = "";
        for (let tries = 0; cut === "" && tries < 5; tries++) {
          await page.waitForTimeout(500);
          const cdp = await ctx.newCDPSession(page);
          const frame = new Promise<string>((ok) =>
            cdp.once("Page.screencastFrame", (f) => ok(f.data)),
          );
          await cdp.send("Page.startScreencast", {
            format: "png",
            maxWidth: 4000,
            maxHeight: 4000,
          });
          const png = await frame;
          await cdp.detach();
          // Headless Chrome's window is never under 500 px wide, so a phone's picture is cut to the page.
          cut = await page.evaluate(
            async ({ data, w, h }) => {
              const img = new Image();
              img.src = `data:image/png;base64,${data}`;
              await img.decode();
              if (Math.abs(img.height - h) > 2 || img.width < w) return "";
              const c = document.createElement("canvas");
              c.width = w;
              c.height = img.height;
              c.getContext("2d")?.drawImage(img, 0, 0);
              return c.toDataURL("image/png").split(",")[1] ?? "";
            },
            { data: png, w: width, h: tall },
          );
        }
        if (cut === "")
          throw new Error(
            `${p.name} ${String(width)} ${colorScheme}: every frame came back scaled`,
          );
        writeFileSync(
          `${out}/${p.name}-${String(width)}-${colorScheme}.png`,
          Buffer.from(cut, "base64"),
        );
        await page.setViewportSize({ width, height: 900 });
      }
      await ctx.close();
    }
} finally {
  await b.close();
  serve.removeAllListeners("exit");
  serve.kill("SIGTERM");
  await new Promise((ok) => serve.once("exit", ok));
}
console.log("done");
