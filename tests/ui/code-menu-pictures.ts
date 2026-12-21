// Pictures of the Code menu open, and where codespaces are refused, on web's review serve (program#474), at 390 and 1440,
// light and dark (build web first): node tests/ui/code-menu-pictures.ts <folder>
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { chrome } from "./chrome.ts";

const out = process.argv[2] ?? "code";
mkdirSync(out, { recursive: true });
const serve = spawn(
  "node",
  [
    new URL("../../apps/web/test/review-serve.ts", import.meta.url).pathname,
    "8792",
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);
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
const b = await chrome();
try {
  for (const [repo, tag] of [
    ["atlas", "code"],
    ["empty-repo", "code-no"],
  ])
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        const ctx = await b.newContext({
          viewport: { width, height: 900 },
          colorScheme,
          bypassCSP: true,
          isMobile: width < 500,
        });
        await ctx.addCookies([
          { name: "githost_session", value: cookie, url: base },
        ]);
        const page = await ctx.newPage();
        // The no: atlas's menu, as an organization that said no answers it (the stand-in says so of empty-repo).
        if (repo === "empty-repo")
          await page.route("**/acceptance/atlas/codespaces/menu", async (r) =>
            r.fulfill({
              response: await r.fetch({
                url: `${base}/acceptance/empty-repo/codespaces/menu`,
              }),
            }),
          );
        page.on("pageerror", (e) => console.log("pageerror", e.message));
        await page.goto(`${base}/acceptance/atlas/tree`, { waitUntil: "load" });
        const button = page.locator(".code-menu > button");
        await button.focus({ timeout: 60_000 });
        await page.keyboard.press("Enter");
        await page
          .waitForSelector(".code-mine-name, .code-space-no", {
            timeout: 10_000,
          })
          .catch(() => console.log("no list"));
        const box = await page.evaluate(() => {
          const r = document
            .querySelector(".code-menu [popover]")
            ?.getBoundingClientRect();
          return {
            l: r?.left,
            r: r?.right,
            t: r?.top,
            b: r?.bottom,
            w: document.documentElement.scrollWidth,
          };
        });
        console.log(width, colorScheme, JSON.stringify(box));
        const links = await page.$$eval(".code-menu a", (as) =>
          as.map((a) => a.getAttribute("href")),
        );
        if (width === 1440 && colorScheme === "light")
          console.log(links.join("\n"));
        const cdp = await ctx.newCDPSession(page);
        const frame = new Promise<string>((ok) =>
          cdp.once("Page.screencastFrame", (f) => ok(f.data)),
        );
        await cdp.send("Page.startScreencast", {
          format: "png",
          everyNthFrame: 1,
          maxWidth: 4000,
          maxHeight: 4000,
        });
        await page.mouse.move(5, 500);
        await page.waitForTimeout(400);
        // Headless Chrome's window is never under 500 px wide, so a phone's picture is cut to the page.
        const cut = await page.evaluate(
          async ({ data, w }) => {
            const img = new Image();
            img.src = `data:image/png;base64,${data}`;
            await img.decode();
            if (img.width < w)
              throw new Error(
                `frame ${String(img.width)} px wide, wanted ${String(w)}`,
              );
            const c = document.createElement("canvas");
            c.width = w;
            c.height = img.height;
            c.getContext("2d")?.drawImage(img, 0, 0);
            return c.toDataURL("image/png").split(",")[1] ?? "";
          },
          { data: await frame, w: width },
        );
        writeFileSync(
          `${out}/${tag}-${String(width)}-${colorScheme}.png`,
          Buffer.from(cut, "base64"),
        );
        await cdp.send("Page.stopScreencast");
        await ctx.close();
      }
} finally {
  await b.close();
  serve.kill("SIGTERM");
}
