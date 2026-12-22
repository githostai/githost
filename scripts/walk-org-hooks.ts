// An organization's webhooks (githost#604), as mara, who owns harbor on the seeded team (scripts/look.ts --walk):
// one that hears every repository it owns and one whose address is gone, then a delivery opened, the form, and the
// question before one is deleted.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const list = "/orgs/harbor/settings/hooks";
  const everywhere = async (name: string): Promise<void> => {
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        const wide = await page.evaluate(
          "document.documentElement.scrollWidth",
        );
        check(`${name} fits ${String(width)}`, wide === width, wide);
        await shot(`${name}-${String(width)}-${theme}`, true);
      }
    }
  };
  await page.goto(base + list);
  await everywhere("none");
  const add = async (url: string, which: string): Promise<string> => {
    await page.goto(base + list + "/new");
    await page.getByLabel("Payload URL").fill(url);
    await page.getByLabel(which).check();
    await page.getByRole("button", { name: "Add webhook" }).click();
    await page.getByText("Added.").waitFor();
    return new URL(page.url()).pathname;
  };
  await page.goto(base + list + "/new");
  await everywhere("new");
  const heard = await add("https://example.com/github/events", "Everything");
  await add("https://deploy.harbor.invalid/hooks", "Just pushes");
  const call = (path: string, body: unknown): Promise<Response> =>
    fetch(`${base}/api/v3/${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  await call("orgs/harbor/repos", {
    name: "tide-tables",
    private: true,
    auto_init: true,
  });
  for (const repo of ["harbor/host", "harbor/tide-tables"])
    await call(`repos/${repo}/issues`, {
      title: "The table export drops its last row",
    });
  for (let i = 0; i < 30; i++) {
    await page.goto(base + heard);
    const text = await page.locator("main").innerText();
    if (/issues\.opened[\s\S]*issues\.opened/.test(text)) break;
    await page.waitForTimeout(1000);
  }
  const text = await page.locator("main").innerText();
  check(
    "a repository made after the webhook is named beside its deliveries",
    text.includes("harbor/tide-tables") && text.includes("harbor/host"),
    text.slice(0, 800),
  );
  await everywhere("hook");
  await page.getByRole("link", { name: "issues.opened" }).first().click();
  await page.getByText("Response", { exact: false }).first().waitFor();
  await everywhere("delivery");
  await page.goto(`${base}${heard}?confirm=delete`);
  await everywhere("delete");
  await page.goto(base + list);
  await everywhere("list");
}
