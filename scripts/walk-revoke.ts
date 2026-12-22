// Revokes a person who has agents, signed in as mara on the seeded team (scripts/look.ts --walk): the
// confirmation counts them, they stop and their pages say why, and other people's agents carry on.
// Only made-up people and organizations.
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

/** How long the agents below a revoked person may take to stop: the cascade is the queue's. */
const STOPS_WITHIN_MS = 60_000;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const main = (): Promise<string> => page.locator("main").innerText();
  const says = async (what: string, words: string): Promise<void> => {
    const text = await main();
    check(what, text.includes(words), text.slice(0, 1200));
  };
  const open = async (path: string): Promise<void> => {
    const r = await page.goto(base + path);
    check(`${path} opens`, r?.status() === 200, r?.status());
  };
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const send = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> => {
    const r = await fetch(base + path, {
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
    return JSON.parse(text) as Record<string, unknown>;
  };
  const works = async (token: string): Promise<number> =>
    (
      await fetch(`${base}/api/v3/user`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status;

  // ines owns quarry alone, and harbor beside mara. Three agents are hers: scribe, her own; relay,
  // harbor's; and relay-two, harbor's, which relay made. keeper is harbor's too, and mara's.
  await send("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await send("POST", "/api/admin/signin/links", seed.session, {
    login: "ines",
  });
  const ines = await signInByLink(base, String(link["url"]), "ines", "ines");
  await send("POST", "/api/v3/admin/organizations", ines.token, {
    login: "quarry",
  });
  await send("PUT", "/api/admin/orgs/harbor/members/ines", seed.token, {
    role: "owner",
  });
  const grant = {
    permissions: { contents: "read", issues: "write" },
    repositories: ["harbor/host"],
  };
  const agent = async (
    path: string,
    token: string,
    name: string,
  ): Promise<string> =>
    String((await send("POST", path, token, { name, grant }))["token"]);
  const orgAgents = "/api/v3/orgs/harbor/agents";
  const scribe = await agent("/api/v3/user/agents", ines.token, "scribe");
  const relay = await agent(orgAgents, ines.token, "relay");
  const relayTwo = await agent("/api/v3/user/agents", relay, "relay-two");
  const keeper = await agent(orgAgents, seed.token, "keeper");
  const hers = { scribe, relay, "relay-two": relayTwo };
  for (const [name, token] of Object.entries({ ...hers, keeper }))
    check(`${name} works before`, (await works(token)) === 200);

  await open("/ines");
  await page.getByRole("link", { name: "Revoke ines…" }).click();
  await page.waitForLoadState();
  await says("counts them", "3 agents are revoked with them");
  await says("harbor's apart", "2 of harbor's agents");
  await says("names quarry", "It leaves quarry with no owner who can act");
  await four("agents-confirm");
  await page.getByLabel("Why?").fill("Her account was taken over");
  await page.getByRole("button", { name: "Revoke ines and 3 agents" }).click();
  await page.waitForLoadState();
  await says("counts them again", "ines is revoked, with 3 agents");
  await says("names what's next", "quarry has no owner now. Name one here.");
  await four("agents-next");

  const from = Date.now();
  for (const [name, token] of Object.entries(hers)) {
    let status = await works(token);
    while (status === 200 && Date.now() - from < STOPS_WITHIN_MS) {
      await new Promise((d) => setTimeout(d, 500));
      status = await works(token);
    }
    check(
      `${name} is refused`,
      status === 401,
      `${String(status)} after ${String(Date.now() - from)} ms`,
    );
  }
  check("keeper works after", (await works(keeper)) === 200);

  for (const login of ["harbor/relay", "harbor/relay-two", "ines/scribe"]) {
    await open(`/agents/${login}`);
    await says(`${login} says why`, "ines's account was revoked");
  }
  await open("/agents/harbor/relay");
  await four("agent-stopped");
  await open("/agents/harbor/keeper");
  check("keeper isn't revoked", !(await main()).includes("was revoked"));
  await four("agent-carries-on");
}
