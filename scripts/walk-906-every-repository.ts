// Taking away an agent's role on every repository from its page (githost/githost#906), for
// `node scripts/look.ts --walk scripts/walk-906-every-repository.ts /agents`, signed in as mara: her agent sweeper, with
// Admin on every repository and Write in one by name, and helper below it, with Write in that one and in another. The
// question names helper; once pressed, sweeper works only where it was added by name, and so does helper.
// Only made-up people and repositories.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(45_000);
  const send = async (
    method: string,
    path: string,
    body?: unknown,
    token = seed.token,
  ): Promise<unknown> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const t = await r.text();
    if (!r.ok) throw new Error(`${method} ${path}: ${String(r.status)} ${t}`);
    return t === "" ? null : JSON.parse(t);
  };
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const four = async (name: string, top = "#may-h"): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.evaluate(
          `document.querySelector(${JSON.stringify(top)}).scrollIntoView({ block: "start" })`,
        );
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  for (const name of ["tide-log", "tide-map"])
    await send("POST", "/api/v3/user/repos", { name, private: true });
  const made = await send("POST", "/api/v3/user/agents", {
    name: "sweeper",
    repositories: "all",
    role: "admin",
  });
  const token =
    typeof made === "object" && made !== null && "token" in made
      ? String(made.token)
      : "";
  await send(
    "POST",
    "/api/v3/user/agents",
    { name: "helper", repositories: ["mara/tide-map"], role: "write" },
    token,
  );
  const give = (agent: string, repo: string): Promise<unknown> =>
    send(
      "PUT",
      `/api/v3/repos/mara/${repo}/collaborators/${encodeURIComponent(`mara/${agent}`)}`,
      { permission: "push" },
    );
  await give("sweeper", "tide-log");
  await give("helper", "tide-log");
  // A key of its own in each: one goes with its role on every repository, and one stays (githost#902).
  for (const [repo, name] of [
    ["tide-log", "LOG_KEY"],
    ["tide-map", "MAPS_KEY"],
  ] as const) {
    const keys = `/api/repos/mara/${repo}/keys/${name}`;
    await send("PUT", keys, {
      value: "not-a-real-key-1",
      where: {
        hosts: ["api.example.com"],
        headers: [{ header: "authorization", how: "bearer" }],
        calls: null,
      },
    });
    await send(
      "PUT",
      `${keys}/agents/${encodeURIComponent("mara/sweeper")}`,
      {},
    );
  }

  // A lead of thirty: the question names a few, and the button stays in reach on a phone.
  const lead = await send("POST", "/api/v3/user/agents", {
    name: "harbormaster",
    repositories: "all",
    role: "write",
  });
  const leads =
    typeof lead === "object" && lead !== null && "token" in lead
      ? String(lead.token)
      : "";
  for (let i = 1; i <= 30; i += 1)
    await send(
      "POST",
      "/api/v3/user/agents",
      {
        name: `deckhand-${String(i)}`,
        repositories: ["mara/tide-map"],
        role: "write",
      },
      leads,
    );
  await page.goto(`${base}/agents/mara/harbormaster?confirm=take-all#take-all`);
  const many = await main();
  check(
    "thirty are counted, by repository",
    /harbormaster has no role in any of mara's repositories\. These 30 agents below it lose a role too:.*mara\/tide-map: 30 agents lose their role\..*Which agents/.test(
      many,
    ),
    many.slice(0, 1500),
  );
  await four("many", "#take-all");
  await page.setViewportSize({ width: 390, height: 900 });
  await page.getByText("Which agents", { exact: true }).click();
  await shot("many-open-390");
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.goto(`${base}/agents/mara/sweeper`);
  const away = page.getByRole("link", {
    name: "Take away… sweeper's role on every repository",
  });
  check("its page offers it", (await away.count()) === 1, await main());
  await four("offered");
  await away.click();
  await page.waitForLoadState("load");
  const asked = await main();
  check(
    "the question names who loses what",
    /Take away sweeper's role on every repository\?.*sweeper keeps its role only in mara\/tide-log\. It loses MAPS_KEY, which it had only in the others\. It keeps LOG_KEY in mara\/tide-log\..*mara\/tide-map: mara\/helper loses its role\./.test(
      asked,
    ),
    asked.slice(0, 1500),
  );
  await four("question");
  await page
    .getByRole("button", { name: "Take away its role on every repository" })
    .click();
  await page.waitForLoadState("load");
  const after = await main();
  check(
    "it says what's so now",
    /sweeper has no role on every repository now\./.test(after),
    after.slice(0, 1500),
  );
  check(
    "it isn't offered again",
    (await page
      .getByRole("link", { name: /role on every repository/ })
      .count()) === 0,
  );
  check(
    "and its key there is said not to work",
    /MAPS_KEY in mara\/tide-map It can't use this one: it has no role there now\./.test(
      after,
    ),
    after.slice(0, 1500),
  );
  await four("taken");
  for (const [repo, may] of [
    ["tide-log", true],
    ["tide-map", false],
  ] as const) {
    const r = await fetch(`${base}/api/v3/repos/mara/${repo}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    check(
      `sweeper ${may ? "still reads" : "can't read"} ${repo}`,
      r.ok === may,
      r.status,
    );
  }
}
