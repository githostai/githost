// "Always suggest updating a branch that's behind its base" (githost#203): turned on in Settings › General, then
// Update branch pressed on a pull request no rule holds. Only made-up words.
import type { Walk } from "./look.ts";

const REPO = "harbor/slips";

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
  const four = async (name: string, path: string, to: string) => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(base + path);
        await page.evaluate(
          `document.querySelector(${JSON.stringify(to)})?.scrollIntoView({ block: "center" })`,
        );
        await page.waitForTimeout(300);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const write = (file: string, text: string, branch: string) =>
    send("PUT", `/repos/${REPO}/contents/${file}`, {
      message: `Write ${file}`,
      content: Buffer.from(`${text}\n`).toString("base64"),
      branch,
    });
  await send("POST", "/orgs/harbor/repos", {
    name: "slips",
    private: true,
    auto_init: true,
  });
  const main = await send<{ object: { sha: string } }>(
    "GET",
    `/repos/${REPO}/git/ref/heads/main`,
  );
  await send("POST", `/repos/${REPO}/git/refs`, {
    ref: "refs/heads/paint",
    sha: main.object.sha,
  });
  await write("paint.md", "Marine blue.", "paint");
  await write("rota.md", "Ines, then Tomas.", "main");
  const { number } = await send<{ number: number }>(
    "POST",
    `/repos/${REPO}/pulls`,
    { title: "Paint the north slip", head: "paint", base: "main" },
  );
  const at = `/${REPO}/pull/${String(number)}`;
  const button = page.getByRole("button", { name: "Update branch" });
  const merges = async (): Promise<void> => {
    for (let n = 0; n < 30; n++) {
      await page.goto(base + at);
      if ((await page.getByText("No conflicts").count()) > 0) return;
      await page.waitForTimeout(1000);
    }
  };
  await merges();
  check("not offered while it's off", (await button.count()) === 0);
  await page.goto(`${base}/${REPO}/settings`);
  await page
    .getByLabel("Always suggest updating a branch that's behind its base")
    .check();
  await page
    .locator("form", { has: page.locator('[name="update_branch"]') })
    .getByRole("button", { name: "Save" })
    .click();
  await page.waitForLoadState("load");
  await four("settings", `/${REPO}/settings`, '[name="update_branch"]');
  await merges();
  const box = (await page.locator("#merge").innerText()).replaceAll(
    /\s+/g,
    " ",
  );
  check(
    "it's offered, and the merge isn't held",
    box.includes("Behind main") && box.includes("Nothing blocks merging"),
    box,
  );
  await four("behind", at, "#merge");
  await button.click();
  await page.waitForLoadState("load");
  check(
    "it says it was updated",
    (await page.locator("main").innerText()).includes("Branch updated"),
  );
  await merges();
  check("up to date, it's no longer offered", (await button.count()) === 0);
  const files = await send<unknown[]>(
    "GET",
    `/repos/${REPO}/contents/?ref=paint`,
  );
  check("the branch has main's file too", files.length === 3, files.length);
}
