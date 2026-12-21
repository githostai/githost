// Where an agent's work is, on its page (githost/githost#666), walked on a served githost signed in as mara
// (scripts/look.ts --walk): merged, in an open pull request, on a branch nobody has opened one from,
// then in one, then on the default branch. Only made-up people and work.
import type { Walk } from "./look.ts";

type J = Record<string, unknown>;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const call = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<J> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    check(
      `${method} ${path}`,
      r.status < 300,
      r.status < 300 ? r.status : `${String(r.status)} ${text.slice(0, 300)}`,
    );
    return r.status < 300 && text !== "" ? (JSON.parse(text) as J) : {};
  };
  const line = page.locator(".where-line");
  const says = async (agent: string, what: string, words: RegExp) => {
    await page.goto(`${base}/agents/${agent}`);
    await line
      .filter({ hasText: words })
      .waitFor()
      .catch(() => undefined);
    const saw =
      (await line.count()) === 0 ? "no line" : (await line.innerText()).trim();
    check(`${agent}: ${what}`, words.test(saw), saw);
  };

  await says("harbor/floor-schema", "merged", /Merged .+files? changed/s);
  await four("where-1-merged");
  // Pushed to again since it opened the pull request: the branch, and the pull request its commits are in.
  await says(
    "harbor/agent-page",
    "open, and pushed to since",
    /open pull request, not merged|aren't on main\. They're in An agent's page/,
  );
  await four("where-2-open");

  await call("POST", "/api/v3/user/repos", seed.token, {
    name: "tides",
    auto_init: true,
    private: true,
  });
  // Made after the repository, so its grant can name it.
  const made = await call("POST", "/api/v3/user/agents", seed.token, {
    name: "almanac",
    grant: {
      permissions: { contents: "write", pull_requests: "write" },
      repositories: ["mara/tides"],
    },
  });
  const its = typeof made.token === "string" ? made.token : "";
  const repo = "/api/v3/repos/mara/tides";
  // Named in its grant, the repository is given to it as it's made (githost#648), and the answer says
  // what wasn't.
  check(
    "it's given mara/tides as it's made",
    Array.isArray(made.not_given) && made.not_given.length === 0,
    JSON.stringify(made.not_given ?? null),
  );
  const from = Date.now();
  let sees = 0;
  while (Date.now() - from < 60_000) {
    sees = (
      await fetch(`${base}${repo}`, {
        headers: { authorization: `Bearer ${its}` },
      })
    ).status;
    if (sees === 200) break;
    await new Promise((d) => setTimeout(d, 250));
  }
  check(
    "almanac sees mara/tides",
    sees === 200,
    `${String(sees)} after ${String(Date.now() - from)} ms`,
  );
  const main = await call("GET", `${repo}/git/ref/heads/main`, its);
  const sha = (main.object as { sha?: string } | undefined)?.sha ?? "";
  await call("POST", `${repo}/git/refs`, its, {
    ref: "refs/heads/fix/day-at-midnight",
    sha,
  });
  const put = (path: string, branch: string, message: string) =>
    call("PUT", `${repo}/contents/${path}`, its, {
      message,
      branch,
      content: Buffer.from(`${message}\n`).toString("base64"),
    });
  await put(
    "src/day.ts",
    "fix/day-at-midnight",
    "Turn the day over at each harbor's own midnight",
  );
  await put(
    "test/day.ts",
    "fix/day-at-midnight",
    "Test the day at three harbors",
  );
  const almanac = "mara/almanac";
  await says(
    almanac,
    "on its branch",
    /2 commits there aren't on main\. See what changed/,
  );
  await four("where-3-branch");
  await line.getByRole("link", { name: "See what changed" }).click();
  await page.waitForLoadState();
  check(
    "See what changed leads to its changes",
    (await page.getByText("src/day.ts").count()) > 0,
    page.url(),
  );

  await call("POST", `${repo}/pulls`, its, {
    title: "Turn the day over at each harbor's own midnight",
    head: "fix/day-at-midnight",
    base: "main",
  });
  await says(almanac, "in a pull request", /open pull request, not merged/);
  await put(
    "src/zone.ts",
    "fix/day-at-midnight",
    "Read each harbor's zone once",
  );
  await says(
    almanac,
    "pushed to since",
    /3 commits there aren't on main\. They're in Turn the day over/,
  );
  await four("where-4-pushed-since");

  await put("README.md.txt", "main", "Say how a harbor's day is read");
  await says(
    almanac,
    "straight to main",
    /Pushed straight to main in mara\/tides/,
  );
  await four("where-5-main");
}
