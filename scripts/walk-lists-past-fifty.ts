// The lists of pull requests and issues of somebody who reads 60 of an organization's repositories
// (githost/githost#839), for `node scripts/look.ts --walk scripts/walk-lists-past-fifty.ts`: mara makes the repositories
// and gives harbor/lead Read on each. Asked to review and assigned in the first of them, which 59 are pushed to after,
// lead finds both in its own lists, and the list of every pull request says what it leaves out.
import type { Walk } from "./look.ts";

export const as = "harbor/lead";
export const minutes = 15;

const FIRST = "tide-00";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(45_000);
  const send = async (
    method: string,
    path: string,
    body: unknown,
  ): Promise<unknown> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const t = await r.text();
    // So many acts at once: go on when githost says a person may.
    if (r.status === 429) {
      await new Promise((go) => setTimeout(go, 20_000));
      return send(method, path, body);
    }
    if (!r.ok) throw new Error(`${method} ${path}: ${String(r.status)} ${t}`);
    return t === "" ? null : JSON.parse(t);
  };
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const write = async (repo: string, branch?: string): Promise<void> => {
    await send("PUT", `/repos/harbor/${repo}/contents/tides.md`, {
      message: "Write down the tides",
      content: Buffer.from(`High at ${branch ?? "noon"}\n`).toString("base64"),
      ...(branch === undefined ? {} : { branch }),
    });
  };

  for (let i = 0; i < 60; i++) {
    const name = `tide-${String(i).padStart(2, "0")}`;
    await send("POST", "/orgs/harbor/repos", {
      name,
      private: true,
      auto_init: true,
    });
    await send("PUT", `/repos/harbor/${name}/collaborators/harbor/lead`, {
      permission: name === FIRST ? "push" : "pull",
    });
    if (i > 0) continue;
    const head: unknown = await (
      await fetch(`${base}/api/v3/repos/harbor/${name}/git/ref/heads/main`, {
        headers: { authorization: `Bearer ${seed.token}` },
      })
    ).json();
    const sha = (head as { object: { sha: string } }).object.sha;
    await send("POST", `/repos/harbor/${name}/git/refs`, {
      ref: "refs/heads/dusk",
      sha,
    });
    await write(name, "dusk");
    await send("POST", `/repos/harbor/${name}/pulls`, {
      title: "Say when the tide turns at dusk",
      head: "dusk",
      base: "main",
    });
    await send("POST", `/repos/harbor/${name}/pulls/1/requested_reviewers`, {
      reviewers: ["harbor/lead"],
    });
    await send("POST", `/repos/harbor/${name}/issues`, {
      title: "The dawn tide is an hour off",
      assignees: ["harbor/lead"],
    });
  }

  const see = async (name: string, path: string): Promise<string> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(base + path);
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    return await main();
  };
  const said = /This list covers the 50 repositories pushed to most recently/;
  const pulls = await see("pulls", "/pulls");
  check("every pull request: says what it keeps to", said.test(pulls), pulls);
  const asked = await see(
    "asked",
    "/search?type=issues&q=is%3Apr+is%3Aopen+review-requested%3A%40me",
  );
  check(
    "a review asked in the first repository is found",
    asked.includes("Say when the tide turns at dusk") && !said.test(asked),
    asked,
  );
  const issues = await see("issues", "/issues");
  check(
    "an issue assigned in the first repository is found",
    issues.includes("The dawn tide is an hour off") && !said.test(issues),
    issues,
  );
}
