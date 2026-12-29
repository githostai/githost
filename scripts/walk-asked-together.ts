// A person and two agents ask mara on one issue (githost#1162), walked on a served githost: Home has one row with every
// question in it, the person's first; one agent taking its own back leaves the others; and what mara writes there answers
// them all. Only made-up people and work.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-asked-together.ts
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

const REPO = "mara/moorings";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(120_000);
  const call = async (
    method: string,
    path: string,
    token: string,
    body: object,
  ): Promise<Record<string, unknown>> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    check(`${method} ${path}`, r.ok, r.ok ? r.status : text.slice(0, 300));
    return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
  };
  await call("POST", "/api/v3/user/repos", seed.token, {
    name: "moorings",
    auto_init: true,
    private: false,
  });
  await call("PUT", "/api/admin/accounts/ines", seed.token, {
    token: false,
  });
  const link = await call("POST", "/api/admin/signin/links", seed.session, {
    login: "ines",
  });
  const ines = await signInByLink(base, String(link["url"]), "ines", "ines");
  const issue = await call("POST", `/api/v3/repos/${REPO}/issues`, seed.token, {
    title: "Show how deep each mooring is",
  });
  const number = Number(issue["number"]);
  const agents: string[] = [];
  for (const name of ["reef-chart", "kelp-notes"]) {
    const made = await call("POST", "/api/v3/user/agents", seed.token, {
      name,
    });
    await call(
      "PUT",
      `/api/v3/repos/${REPO}/collaborators/mara%2F${name}`,
      seed.token,
      { permission: "push" },
    );
    agents.push(String(made["token"]));
  }
  const comments = `/api/v3/repos/${REPO}/issues/${String(number)}/comments`;
  const asks = async (token: string, markdown: string, waits: boolean) => {
    const r = await call("POST", "/mcp", token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "comment",
        arguments: { repo: REPO, number, markdown, asks: waits },
      },
    });
    check(
      `asks: ${markdown}`,
      !JSON.stringify(r).includes('"isError":true'),
      r,
    );
  };
  await call("POST", comments, ines.token, {
    body: "@mara Is that at low water, or at high?",
  });
  await asks(agents[0] ?? "", "@mara Feet or meters?", true);
  await asks(
    agents[1] ?? "",
    "@mara Which chart do the depths come from?",
    true,
  );
  const row = page
    .locator(".wt-row")
    .filter({ hasText: "Show how deep each mooring is" });
  const says = async (what: string, has: readonly string[], not: RegExp) => {
    let text = "";
    for (let i = 0; i < 30; i++) {
      await page.goto(base + "/", { waitUntil: "domcontentloaded" });
      text = (await row.allInnerTexts()).join("\n---\n").replace(/\s+/g, " ");
      if (has.every((h) => text.includes(h)) && !not.test(text)) break;
      await page.waitForTimeout(1_000);
    }
    check(what, has.every((h) => text.includes(h)) && !not.test(text), text);
  };
  const four = async (name: string) => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await row.first().scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
      }
  };
  await says(
    "three ask: one row, the person first",
    [
      "low water",
      "Which chart",
      "And 1 more asks you here",
      "answers them all",
    ],
    /---/,
  );
  check(
    "headed by the person",
    /^ines/.test((await row.first().innerText()).trim()),
  );
  await four("three");
  await asks(agents[1] ?? "", "@mara Found it: the harbor's own.", false);
  await says(
    "one takes its own back: the others wait",
    ["low water", "Feet or meters", "answers them both"],
    /Which chart|---/,
  );
  await four("two");
  await asks(agents[0] ?? "", "@mara Meters, as on the chart.", false);
  await says(
    "the person's is left as any one question",
    ["low water"],
    /Feet or meters|answers them|---/,
  );
  await four("one");
  await call("POST", comments, seed.token, { body: "At low water." });
  await page.waitForTimeout(4_000);
  await page.goto(base + "/", { waitUntil: "domcontentloaded" });
  check("answered, nobody waits there", (await row.count()) === 0);
}
