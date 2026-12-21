// A pull request whose commits reached main by a push (githost#536), in a repository of its own,
// harbor/signals: one pushed by an agent with a merge made elsewhere, failing on its head and passing on
// main; one mara fast-forwarded main to; and one merged on its page, which reads as it always did.
import type { Walk } from "./look.ts";

const REPO = "harbor/signals";

const s7 = (x: string) => x.slice(0, 7);

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const api = async <T>(
    method: string,
    path: string,
    body?: unknown,
    token = seed.token,
  ): Promise<T> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return (text === "" ? {} : JSON.parse(text)) as T;
  };
  interface Pull {
    number: number;
    head: { sha: string };
    merged: boolean;
    merge_method: string | null;
    merge_commit_sha: string | null;
  }
  const put = async (path: string, text: string, branch: string) =>
    (
      await api<{ commit: { sha: string } }>(
        "PUT",
        `/repos/${REPO}/contents/${path}`,
        {
          message: `Add ${path}`,
          branch,
          content: Buffer.from(text).toString("base64"),
        },
      )
    ).commit.sha;
  const tip = async (): Promise<string> =>
    (
      await api<{ object: { sha: string } }>(
        "GET",
        `/repos/${REPO}/git/ref/heads/main`,
      )
    ).object.sha;
  /** A pull request of `files`, one commit each, from main as it is. */
  const propose = async (
    branch: string,
    title: string,
    files: readonly string[],
  ): Promise<Pull> => {
    await api("POST", `/repos/${REPO}/git/refs`, {
      ref: `refs/heads/${branch}`,
      sha: await tip(),
    });
    for (const f of files) await put(f, `${title}\n`, branch);
    return api<Pull>("POST", `/repos/${REPO}/pulls`, {
      title,
      head: branch,
      base: "main",
      body: "So the crew reads the lights the same way.",
    });
  };
  const status = (sha: string, state: string, context: string, said: string) =>
    api("POST", `/repos/${REPO}/statuses/${sha}`, {
      state,
      context,
      description: said,
    });
  const push = (sha: string, token?: string) =>
    api("PATCH", `/repos/${REPO}/git/refs/heads/main`, { sha }, token);
  const merged = async (n: number): Promise<Pull> => {
    for (let i = 0; i < 60; i++) {
      const p = await api<Pull>("GET", `/repos/${REPO}/pulls/${String(n)}`);
      if (p.merged) return p;
      await page.waitForTimeout(500);
    }
    throw new Error(`#${String(n)} never merged`);
  };

  await api("POST", "/orgs/harbor/repos", {
    name: "signals",
    description: "Which light shows when.",
  });
  await put("README.md", "# signals\n\nWhich light shows when.\n", "main");
  const ferry = (
    await api<{ token: string }>("POST", "/orgs/harbor/agents", {
      name: "ferry",
      grant: { permissions: { contents: "write" }, repositories: [REPO] },
    })
  ).token;

  // Pushed by an agent, inside a merge commit made elsewhere.
  const byAgent = await propose("amber-blink", "Amber blinks for the pilot", [
    "amber.txt",
    "pilot.txt",
  ]);
  await status(byAgent.head.sha, "failure", "ci", "amber.txt: no such light");
  await status(byAgent.head.sha, "success", "spelling", "No mistakes");
  const other = await put("tides.txt", "High at noon\n", "main");
  const tree = (
    await api<{ tree: { sha: string } }>(
      "GET",
      `/repos/${REPO}/git/commits/${byAgent.head.sha}`,
    )
  ).tree.sha;
  const made = await api<{ sha: string }>(
    "POST",
    `/repos/${REPO}/git/commits`,
    {
      message: "Bring in the amber light",
      tree,
      parents: [other, byAgent.head.sha],
    },
    ferry,
  );
  // The same push carries a commit after the merge: the pull request names the merge, not the tip.
  const after = await api<{ sha: string }>(
    "POST",
    `/repos/${REPO}/git/commits`,
    { message: "Note the pilot's signal", tree, parents: [made.sha] },
    ferry,
  );
  await push(after.sha, ferry);
  await status(made.sha, "success", "ci", "All lights checked");
  const a = await merged(byAgent.number);
  check("the wire says push", a.merge_method === "push", a.merge_method ?? "");
  check(
    "it names the merge, not the tip",
    a.merge_commit_sha === made.sha,
    a.merge_commit_sha ?? "",
  );

  // Pushed by mara, a fast-forward: the head is the commit main is at. githost may not have counted
  // its commits before main moved, and then the header says "its commits".
  const byMe = await propose("red-storm", "Red holds steady in a storm", [
    "storm.txt",
  ]);
  await status(byMe.head.sha, "failure", "ci", "storm.txt: no such light");
  await push(byMe.head.sha);
  await merged(byMe.number);

  // Merged on its page.
  const here = await propose("green-dusk", "Green dims at dusk", ["dusk.txt"]);
  await status(here.head.sha, "success", "ci", "All lights checked");
  await api("PUT", `/repos/${REPO}/pulls/${String(here.number)}/merge`, {});
  await merged(here.number);

  const four = async (name: string, at: string, sees: readonly RegExp[]) => {
    for (const colorScheme of ["light", "dark"] as const)
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(`${base}${at}`);
        const text = (await page.locator("main").innerText()).replace(
          /\s+/g,
          " ",
        );
        for (const r of sees)
          check(
            `${name} says ${r.source} at ${String(width)} ${colorScheme}`,
            r.test(text),
            text.slice(0, 1500),
          );
        check(
          `${name} fits ${String(width)}`,
          await page.evaluate<boolean>(
            "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
          ),
        );
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
  };
  await four("pushed-by-agent", `/${REPO}/pull/${String(byAgent.number)}`, [
    /ferry .{0,12}pushed its 2 commits to main/,
    new RegExp(
      `Its commits reached main in ${s7(made.sha)}\\w*, a merge made outside githost, by a push from .{0,20}ferry .{0,12}\\. Nobody merged it here\\.`,
    ),
    new RegExp(`Checks on its head, ${s7(byAgent.head.sha)}`),
    new RegExp(`Checks on main, ${s7(made.sha)}`),
  ]);
  await four("pushed-by-you", `/${REPO}/pull/${String(byMe.number)}`, [
    /You pushed its (1 commit|commits) to main/,
    /by a push from you at \w+ ?\. Nobody merged it here\./,
    new RegExp(`Checks on ${s7(byMe.head.sha)}`),
  ]);
  await four("merged-here", `/${REPO}/pull/${String(here.number)}`, [
    /merged 1 commit into main from green-dusk/,
    /merged this into main as/,
  ]);
  await four("activity", `/${REPO}/activity`, [/signals|main/]);
}
