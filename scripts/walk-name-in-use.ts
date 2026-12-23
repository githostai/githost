// Restoring a deleted branch whose name somebody has used again (githost#388): Activity says so before anything is
// pressed, offers what the name held on a new branch, and leaves the one there now as it is.
//
//   node scripts/look.ts --walk scripts/walk-name-in-use.ts
import type { Walk } from "./look.ts";

const REPO = "harbor/name-in-use";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const call = async <T>(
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
    return (text === "" ? {} : JSON.parse(text)) as T;
  };
  const write = async (name: string): Promise<string> =>
    (
      await call<{ commit: { sha: string } }>(
        "PUT",
        `/repos/${REPO}/contents/${name}.md`,
        {
          message: `Write ${name}`,
          content: Buffer.from(`${name}\n`).toString("base64"),
        },
      )
    ).commit.sha;
  const branch = (name: string, sha: string): Promise<unknown> =>
    call("POST", `/repos/${REPO}/git/refs`, { ref: `refs/heads/${name}`, sha });
  const tip = async (name: string): Promise<string> =>
    (
      await call<{ object: { sha: string } }>(
        "GET",
        `/repos/${REPO}/git/ref/heads/${name}`,
      )
    ).object.sha;

  await call("POST", "/orgs/harbor/repos", {
    name: "name-in-use",
    private: true,
  });
  const first = await write("first");
  const second = await write("second");
  for (const name of ["ebb", "flood"]) {
    await branch(name, first);
    await call("DELETE", `/repos/${REPO}/git/refs/heads/${name}`);
  }
  await branch("ebb", second);

  const ask = async (name: string): Promise<void> => {
    await page.goto(
      `${base}/${REPO}/activity?ref=${encodeURIComponent(`refs/heads/${name}`)}`,
    );
    await page
      .getByRole("link", { name: /^Restore/ })
      .first()
      .click();
    await page.locator("#restore").waitFor();
  };
  const everywhere = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1440, height: 900 });
  };

  await ask("flood");
  check(
    "a name nobody uses is offered back as it was",
    (await page.getByText("flood will be created again at").count()) === 1 &&
      (await page.getByRole("radio").count()) === 2,
  );
  await everywhere("free");
  await ask("ebb");
  check(
    "a name in use says so, with a new branch alone",
    (await page.getByText("The name ebb is in use again").count()) === 1 &&
      (await page.getByRole("radio").count()) === 0,
  );
  await everywhere("in-use");
  await page.getByLabel("New branch name").fill("main");
  await page.getByRole("button", { name: "Restore to new branch" }).click();
  await page.getByText("main already exists").first().waitFor();
  await everywhere("taken");
  await page.getByLabel("New branch name").fill("ebb-before");
  await page.getByRole("button", { name: "Restore to new branch" }).click();
  await page.getByText("Restored to a new branch").first().waitFor();
  check(
    "what it held is on the new branch, and the name's branch is as it was",
    (await tip("ebb-before")) === first && (await tip("ebb")) === second,
  );
}
