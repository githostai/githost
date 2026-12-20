// A repository's Members, signed in as mara on the seeded team (scripts/look.ts --walk): the roles are in
// order, people come before agents within one, and a long role goes on to its own pages. Made-up people only.
import type { Walk } from "./look.ts";

const ORDER = ["Admin", "Maintain", "Write", "Triage", "Read"];

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const send = async (
    method: string,
    path: string,
    body: unknown,
  ): Promise<void> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!r.ok)
      throw new Error(
        `${method} ${path}: ${String(r.status)} ${await r.text()}`,
      );
  };
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        const wide = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  // Two people in the same role as most agents, and one each by a team in the roles nobody has yet.
  const teams = [
    { who: "ines", team: "release", permission: "maintain" },
    { who: "noor", team: "helpers", permission: "triage" },
    { who: "tomas", team: "builders", permission: "push" },
  ];
  for (const { who, team, permission } of teams) {
    await send("POST", "/api/principals", {
      name: who,
      kind: "user",
      token: false,
    });
    await send("PUT", `/api/admin/orgs/harbor/members/${who}`, {
      role: "member",
    });
    await send("POST", "/api/v3/orgs/harbor/teams", { name: team });
    await send("PUT", `/api/v3/orgs/harbor/teams/${team}/memberships/${who}`, {
      role: "member",
    });
    await send("PUT", `/api/v3/orgs/harbor/teams/${team}/repos/harbor/host`, {
      permission,
    });
  }

  const r = await page.goto(`${base}/harbor/host/people`);
  check("Members opens", r?.status() === 200, r?.status());
  const heads = await page.locator("main h2").allInnerTexts();
  const found = heads
    .map((h) => ORDER.findIndex((o) => h.startsWith(o)))
    .filter((i) => i >= 0);
  check(
    "the roles are in order, highest first",
    found.length >= 4 &&
      found.every((n, i) => i === 0 || n > (found[i - 1] ?? -1)),
    heads,
  );
  const counts = await page.locator("main h2 .count-quiet").allInnerTexts();
  check(
    "each role says how many hold it, past its first rows too",
    counts.length === heads.length && counts.some((c) => Number(c) > 20),
    heads,
  );
  const text = await page.locator("main").innerText();
  check(
    "a person comes before the agents in Write",
    text.indexOf("tomas") > 0 &&
      text.indexOf("tomas") < text.indexOf("agent-page\n"),
    text.slice(0, 2500),
  );
  await four("members");

  const more = page.getByRole("link", { name: /show more/i });
  const n = await more.count();
  check("a long role has its own Show more", n > 0, n);
  await more.first().click();
  await page.waitForLoadState();
  check("it goes on with that role", page.url().includes("role="), page.url());
  const own = await page.locator("main h2 .count-quiet").allInnerTexts();
  check("the role's own list still counts it", Number(own[0]) > 20, own);
  check(
    "its way back says where it goes, and a first page is offered",
    (await page.getByRole("link", { name: "All roles" }).count()) === 1 &&
      (await page.getByRole("link", { name: "First page" }).count()) === 1,
    page.url(),
  );
  await four("members-more");
}
