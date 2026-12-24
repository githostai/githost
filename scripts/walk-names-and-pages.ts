// `node scripts/look.ts --walk scripts/walk-names-and-pages.ts`: a review is asked of an agent by the name its pages
// show; a name nobody has can be put right and sent again with the words kept; and a changed web page opens from its
// diff as its readers will see it, as it was and as it is (githost#157). Made-up words only.
import type { Walk } from "./look.ts";

const REPO = "harbor/cards";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const send = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return (text === "" ? null : JSON.parse(text)) as T;
  };
  await send("POST", "/orgs/harbor/repos", {
    name: "cards",
    private: true,
    auto_init: true,
  });
  await send(
    "PUT",
    `/repos/${REPO}/collaborators/${encodeURIComponent("harbor/lead")}`,
    { permission: "push" },
  );
  const put = async (path: string, words: string, branch: string) => {
    const was = await fetch(
      `${base}/api/v3/repos/${REPO}/contents/${path}?ref=${branch}`,
      { headers: { authorization: `Bearer ${seed.token}` } },
    );
    const sha = was.ok
      ? ((await was.json()) as { sha: string }).sha
      : undefined;
    await send("PUT", `/repos/${REPO}/contents/${path}`, {
      message: `Write ${path}`,
      content: Buffer.from(
        `<!doctype html><title>Boats</title><h1>${words}</h1>\n`,
      ).toString("base64"),
      branch,
      ...(sha === undefined ? {} : { sha }),
    });
  };
  await put("berths.html", "Boats by berth", "main");
  const main = await send<{ object: { sha: string } }>(
    "GET",
    `/repos/${REPO}/git/ref/heads/main`,
  );
  await send("POST", `/repos/${REPO}/git/refs`, {
    ref: "refs/heads/numbers",
    sha: main.object.sha,
  });
  await put("berths.html", "Boats by berth and number", "numbers");
  await put("names.html", "Boats by name", "numbers");
  const { number } = await send<{ number: number }>(
    "POST",
    `/repos/${REPO}/pulls`,
    { title: "Put the numbers back", head: "numbers", base: "main" },
  );
  const at = `/${REPO}/pull/${String(number)}`;

  for (const [name, path] of [
    ["files", `${at}/files`],
    ["compare", `/${REPO}/compare?base=main&head=numbers`],
  ] as const) {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(base + path);
        const links = page.getByRole("link", { name: /^See the page/ });
        check(`${name}: both pages can be seen`, (await links.count()) === 2);
        await links.first().scrollIntoViewIfNeeded();
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    for (const [link, words] of [
      ["See the page, berths.html", "Boats by berth and number"],
      ["As it was before, berths.html", "Boats by berth"],
    ] as const) {
      await page.setViewportSize({ width: 390, height: 900 });
      await page.goto(base + path);
      await page.getByRole("link", { name: link }).click();
      const said = page.frameLocator("iframe").locator("h1");
      await said.waitFor();
      check(
        `${name}: “${link}” shows it running`,
        (await said.innerText()) === words,
        await said.innerText(),
      );
      await shot(`${name}-${link.startsWith("See") ? "now" : "before"}`);
    }
  }

  const ask = async (who: string) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(base + at);
    const form = page.locator(".review-form").first();
    await form.getByText("Request a review", { exact: false }).last().click();
    await form.locator('input[name="reviewer"]').fill(who);
    await form.locator('textarea[name="body"]').fill("You know these fields.");
    await form.locator(".rf-send").click();
    await page.waitForLoadState();
  };
  await ask("nobody-here");
  check(
    "a name nobody has is refused, and can be sent again",
    (await page.getByRole("button", { name: "Send again" }).count()) === 1,
    (await page.locator("main").innerText()).slice(0, 400),
  );
  await shot("refused");
  await page.locator('input[name="reviewer"]').fill("lead");
  await page.getByRole("button", { name: "Send again" }).click();
  await page.waitForURL((u) => u.pathname === at);
  const asked = await send<{ requested_reviewers: { login: string }[] }>(
    "GET",
    `/repos/${REPO}/pulls/${String(number)}`,
  );
  check(
    "its own name asks the agent",
    asked.requested_reviewers.some((r) => r.login === "harbor/lead"),
    asked.requested_reviewers.map((r) => r.login),
  );
  check(
    "and it says whom, in full",
    (await page.getByText("Requested a review from harbor/lead.").count()) ===
      1,
  );
  check(
    "and the words are posted once",
    (await page.getByText("You know these fields.").count()) === 1,
  );
  await shot("asked");
}
