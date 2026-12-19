// A walk for scripts/look.ts: the space under written text, and the front page as it was.
import type { Walk } from "../../scripts/look.ts";

const AS_IT_WAS = ".markdown > :last-child { margin-bottom: 16px !important; }";

export default async function walk({ page, context, base, shot, check }: Walk): Promise<void> {
  const ends = async (p = page) =>
    p.evaluate(() =>
      [...document.querySelectorAll(".markdown")].map((m) => {
        const f = m.firstElementChild;
        const l = m.lastElementChild;
        return f === null || l === null
          ? "empty"
          : `${f.tagName} ${getComputedStyle(f).marginTop} / ${l.tagName} ${getComputedStyle(l).marginBottom}`;
      }),
    );
  const out = await context.browser()!.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const front = await out.newPage();
  for (const width of [1440, 390]) {
    await front.setViewportSize({ width, height: 900 });
    await front.goto(`${base}/`, { waitUntil: "networkidle" });
    const e = await ends(front);
    check(`front ${String(width)}: every comment keeps 16px`, e.length > 0 && e.every((x) => x.endsWith(" 16px")), e);
    const h = () => front.evaluate(() => document.documentElement.scrollHeight);
    const now = await h();
    const a = await front.screenshot({ fullPage: true, animations: "disabled" });
    await front.addStyleTag({ content: AS_IT_WAS });
    const b = await front.screenshot({ fullPage: true, animations: "disabled" });
    check(`front ${String(width)}: same height and picture as before`, now === (await h()) && a.equals(b), [now, await h(), a.equals(b)]);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  for (const path of ["/agents/harbor/lead", "/agents/harbor/pack-upkeep", "/notifications", "/harbor/host/wiki", "/harbor/host"]) {
    await page.goto(`${base}${path}`, { waitUntil: "networkidle" }).catch(() => undefined);
    const e = await ends();
    console.log(`note ${path}: ${JSON.stringify(e)}`);
    check(`${path}: text ends at its last line`, e.every((x) => x === "empty" || x.endsWith(" 0px")), e);
    if (e.length > 0) await shot(`ends${path.replaceAll("/", "-")}`, true);
  }
}
