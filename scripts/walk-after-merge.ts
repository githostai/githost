// What comes after a commit and after a merge (githost#388): a file changed from its page on a pull request's
// branch names the pull request and leads back to it, and a merged pull request offers to delete its branch.
// Only made-up people and words.
import type { Walk } from "./look.ts";

const REPO = "harbor/tides";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const send = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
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
    return text === "" ? undefined : (JSON.parse(text) as unknown);
  };
  const put = (path: string, text: string, branch: string) =>
    send("PUT", `/repos/${REPO}/contents/${path}`, {
      message: `Add ${path}`,
      content: Buffer.from(text).toString("base64"),
      branch,
    });
  const words = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const looks = async (name: string, on: string): Promise<void> => {
    for (const [width, colorScheme] of [
      [1440, "light"],
      [1440, "dark"],
      [390, "light"],
      [390, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.locator(on).first().scrollIntoViewIfNeeded();
      check(
        `${name} fits ${String(width)}`,
        await page.evaluate<boolean>(
          "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
        ),
      );
      await shot(`${name}-${String(width)}-${colorScheme}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const branch = async (name: string): Promise<number> => {
    const main = (await send("GET", `/repos/${REPO}/git/ref/heads/main`)) as {
      readonly object: { readonly sha: string };
    };
    await send("POST", `/repos/${REPO}/git/refs`, {
      ref: `refs/heads/${name}`,
      sha: main.object.sha,
    });
    await put(`${name}.md`, `# ${name}\n`, name);
    const pull = (await send("POST", `/repos/${REPO}/pulls`, {
      title: `Say more of ${name}`,
      head: name,
      base: "main",
    })) as { readonly number: number };
    return pull.number;
  };
  await send("POST", "/orgs/harbor/repos", { name: "tides", private: true });
  await put("README.md", "# tides\n", "main");

  // A change to the pull request's branch, from the file's page.
  const n = await branch("spring-tides");
  await page.goto(`${base}/${REPO}/upload?ref=spring-tides`);
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({
      name: "high.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("# High\n"),
    });
  await page
    .getByRole("button", { name: /^Commit/ })
    .first()
    .click();
  await page.waitForURL(/to_pull=/);
  const committed = await words();
  check(
    "the page after a commit names its pull request",
    new RegExp(
      `Committed high.md to spring-tides, as [0-9a-f]{7}\\..*It's in pull request #${String(n)}\\.`,
    ).test(committed),
    committed.slice(0, 400),
  );
  await looks("committed", ".flash");
  await page.getByRole("link", { name: `pull request #${String(n)}` }).click();
  check("and leads back to it", page.url().endsWith(`/pull/${String(n)}`));

  // Merged on its page, the branch can go from there.
  const go = page.getByRole("button", { name: "Delete branch" });
  check("not while it's open", (await go.count()) === 0);
  const merge = page.getByRole("button", { name: /^Merge into/ });
  for (let left = 20; left > 0 && (await merge.count()) === 0; left--) {
    await page.waitForTimeout(1_000);
    await page.reload();
  }
  await merge.click();
  await go.waitFor();
  const card = (await page.locator("#merge").innerText()).replace(/\s+/g, " ");
  const held = await page.evaluate<string>(
    "document.activeElement?.textContent?.replace(/\\s+/g, ' ').trim() ?? ''",
  );
  check(
    "the merge is said once, where the focus is",
    card.split("into main as").length === 2 &&
      /merged this into main as/.test(held),
    { card, held },
  );
  await looks("merged", "#merge");
  await go.click();
  await page.waitForURL(/done=Deleted/);
  const gone = (await page.locator("#merge").innerText()).replace(/\s+/g, " ");
  check(
    "it says the branch is gone, and how to have it back",
    /Deleted spring-tides\. It can be restored from Branches for 90 days\./.test(
      gone,
    ) && (await go.count()) === 0,
    gone,
  );
  await looks("deleted", "#merge");
  const left = (await send("GET", `/repos/${REPO}/branches`)) as readonly {
    readonly name: string;
  }[];
  check(
    "and it is",
    left.map((b) => b.name).join(",") === "main",
    left.map((b) => b.name),
  );

  // Pushed to again after the page was drawn: it stays, and the page says so.
  const again = await branch("neap-tides");
  await send("PUT", `/repos/${REPO}/pulls/${String(again)}/merge`, {});
  await page.goto(`${base}/${REPO}/pull/${String(again)}`);
  await go.waitFor();
  await put("more.md", "# more\n", "neap-tides");
  await go.click();
  await page.waitForURL(/failed=/);
  const kept = (await page.locator("#merge").innerText()).replace(/\s+/g, " ");
  check(
    "a branch pushed to since stays",
    /The branch wasn't deleted/.test(kept),
    kept,
  );
  await shot("kept-1440-light");
}
