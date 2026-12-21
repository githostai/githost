// A picture of a page as a screencast frame, not a screenshot: a frame doesn't hold the machine's display
// awake while it's taken. The page is made as tall as its content (to `most`), and a frame that comes back
// scaled down (headless Chrome's window is never under 500 px wide, so a phone's page sits in a strip) is
// taken again. Answers a PNG.
import type { Page } from "playwright-core";

export async function frame(
  page: Page,
  width: number,
  most = 2400,
): Promise<Buffer> {
  const h = await page.evaluate(() => document.documentElement.scrollHeight);
  const tall = Math.min(most, Math.max(700, h));
  await page.setViewportSize({ width, height: tall });
  try {
    for (let tries = 0; tries < 5; tries++) {
      await page.waitForTimeout(500);
      const cdp = await page.context().newCDPSession(page);
      const got = new Promise<string>((ok) =>
        cdp.once("Page.screencastFrame", (f) => ok(f.data)),
      );
      await cdp.send("Page.startScreencast", {
        format: "png",
        maxWidth: 4000,
        maxHeight: 4000,
      });
      const png = await got;
      await cdp.detach();
      const cut = await page.evaluate(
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
      if (cut !== "") return Buffer.from(cut, "base64");
    }
    throw new Error(`every frame at ${String(width)} came back scaled`);
  } finally {
    await page.setViewportSize({ width, height: 900 });
  }
}
