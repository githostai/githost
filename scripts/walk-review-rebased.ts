// A pull request rebased after somebody approved it (githost#843): "See what's new" shows what changed in it since, not
// the whole of it again with what main gained, and says so when nothing did.
//
//   node scripts/look.ts --walk scripts/walk-review-rebased.ts
import type { Walk } from "./look.ts";

const REPO = "harbor/host";

interface Pull {
  readonly number: number;
  readonly user: { readonly login: string };
  readonly head: { readonly sha: string; readonly ref: string };
  readonly draft: boolean;
}
interface File {
  readonly filename: string;
  readonly status: string;
  readonly sha: string;
}

export default async function walk(w: Walk): Promise<void> {
  const { base, check, page, seed, shot } = w;
  page.setDefaultTimeout(20_000);
  const call = async <T>(method: string, path: string, body?: unknown) => {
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
    return JSON.parse(text) as T;
  };
  const at = `/repos/${REPO}`;
  const me = await call<{ login: string }>("GET", "/user");
  const pulls = await call<Pull[]>("GET", `${at}/pulls?state=open`);
  let found: { p: Pull; files: File[] } | undefined;
  for (const p of pulls) {
    if (p.user.login === me.login || p.draft || found !== undefined) continue;
    const files = await call<File[]>(
      "GET",
      `${at}/pulls/${String(p.number)}/files`,
    );
    if (files.every((f) => f.status === "added" || f.status === "modified"))
      found = { p, files };
  }
  if (found === undefined) throw new Error("no pull request to rebase");
  const { p, files } = found;
  const put = (file: string, branch: string): Promise<unknown> =>
    call("PUT", `${at}/contents/${file}`, {
      message: `Write ${file}`,
      content: Buffer.from(`${file}\n`).toString("base64"),
      branch,
    });
  const main = async (): Promise<string> =>
    (await call<{ object: { sha: string } }>("GET", `${at}/git/ref/heads/main`))
      .object.sha;
  /** The pull request's files on main as it is now, in one commit, force-pushed: a rebase, with `more` beside it. */
  const rebase = async (more: string[]): Promise<string> => {
    const onto = await main();
    const tree = await call<{ sha: string }>("POST", `${at}/git/trees`, {
      base_tree: onto,
      tree: [
        ...files.map((f) => ({
          path: f.filename,
          mode: "100644",
          type: "blob",
          sha: f.sha,
        })),
        ...more.map((path) => ({
          path,
          mode: "100644",
          type: "blob",
          content: `${path}\n`,
        })),
      ],
    });
    const { sha } = await call<{ sha: string }>("POST", `${at}/git/commits`, {
      message: "The change, rebased",
      tree: tree.sha,
      parents: [onto],
    });
    await call("PATCH", `${at}/git/refs/heads/${p.head.ref}`, {
      sha,
      force: true,
    });
    return sha;
  };
  const pull = `${base}/${REPO}/pull/${String(p.number)}`;
  await call("POST", `${at}/pulls/${String(p.number)}/reviews`, {
    event: "APPROVE",
    commit_id: p.head.sha,
  });

  await put("main-gained-1.md", "main");
  await put("main-gained-2.md", "main");
  const same = await rebase([]);
  await put("main-gained-3.md", "main");
  const news = page.locator(".review-form .rf-pending a", {
    hasText: "See what's new",
  });
  const open = async (): Promise<string> => {
    await page.goto(pull);
    await news.click();
    await page.waitForURL(/compare/);
    return (await page.locator("main").innerText()).replace(/\s+/g, " ");
  };
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 390, height: 844 });
  const nothing = await open();
  check(
    "rebased with nothing else changed, what's new says so and shows no file",
    nothing.includes(
      `The changes in #${String(p.number)} are the same at ${p.head.sha.slice(0, 8)} and ${same.slice(0, 8)}.`,
    ) && !nothing.includes("main-gained"),
    nothing.slice(0, 900),
  );
  await shot("rebased-same-390-light");

  const more = await rebase(["asked-for.md"]);
  const changed = await open();
  check(
    "rebased and changed, it's what changed alone",
    changed.includes(
      `What changed in #${String(p.number)} between ${p.head.sha.slice(0, 8)} and ${more.slice(0, 8)}.`,
    ) &&
      changed.includes("asked-for.md") &&
      !changed.includes("main-gained") &&
      files.every((f) => !changed.includes(f.filename)),
    changed.slice(0, 1200),
  );
  await shot("rebased-changed-390-light");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await shot("rebased-changed-1440-dark");

  await page.goto(pull);
  const line = page.locator("li", { hasText: "force-pushed" }).last();
  check(
    "the conversation's line for the force push leads to what changed too",
    (await line
      .locator("a", { hasText: "See what changed" })
      .getAttribute("href")) ===
      `/${REPO}/compare?pull=${String(p.number)}&onto=main&base=${same}&head=${more}`,
    await line.innerHTML(),
  );
  await line.scrollIntoViewIfNeeded();
  await shot("rebased-line-1440-dark");
}
