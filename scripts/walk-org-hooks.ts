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

  // Each way of changing one is in the log, for the organization's and for a repository's: somebody who had a stranger
  // in reads one page, and not every repository's webhooks.
  const send = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/api/v3/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    check(`${method} ${path}`, r.ok, r.status);
    return r;
  };
  for (const at of ["orgs/harbor", "repos/harbor/host"]) {
    const made = (await (
      await send("POST", `${at}/hooks`, {
        name: "web",
        config: { url: "https://logged.harbor.invalid/hooks" },
        events: ["push"],
      })
    ).json()) as { id: number };
    await send("PATCH", `${at}/hooks/${String(made.id)}`, { active: false });
    await send("DELETE", `${at}/hooks/${String(made.id)}`);
  }
  const all = [
    /added a webhook for logged\.harbor\.invalid to harbor\b(?!\/)/,
    /changed the webhook for logged\.harbor\.invalid on harbor\b(?!\/)/,
    /removed the webhook for logged\.harbor\.invalid from harbor\b(?!\/)/,
    /added a webhook for logged\.harbor\.invalid to harbor\/host/,
    /changed the webhook for logged\.harbor\.invalid on harbor\/host/,
    /removed the webhook for logged\.harbor\.invalid from harbor\/host/,
  ];
  let log = "";
  for (let i = 0; i < 20 && !all.every((re) => re.test(log)); i++) {
    if (i > 0) await page.waitForTimeout(1000);
    await page.goto(`${base}/orgs/harbor/settings/audit-log?what=webhook`);
    log = await page.locator("main").innerText();
  }
  for (const re of all)
    check(`the audit log has: ${re.source}`, re.test(log), log.slice(0, 1500));
  await everywhere("log");
}
