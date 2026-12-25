// A codespace that can't start (githost#1082): ines, new here, makes one for her first agent on a githost that runs no
// containers, as `look.ts` serves it. Its page, the list and the agent each say so within seconds, at every try.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-codespace-wont-start.ts
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

/** Three asks of three seconds, and the refusal's own way to the page. */
const SOON_MS = 20_000;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check, context } = w;
  const admin = async (
    method: string,
    path: string,
    token: string,
    body: unknown,
  ): Promise<string> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${method} ${path}: ${String(r.status)}`);
    return await r.text();
  };
  const words = async (): Promise<string> =>
    (await page.locator("main").first().innerText())
      .replace(/\s+/g, " ")
      .replaceAll("’", "'");
  const shots = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const)
      for (const width of [1440, 390]) {
        await page.emulateMedia({ colorScheme });
        await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  /** The page once it says the codespace didn't start, or as it is after SOON_MS. */
  const saysSo = async (what: string): Promise<void> => {
    const from = Date.now();
    await page
      .getByText(/didn.t start/)
      .first()
      .waitFor({ timeout: SOON_MS })
      .catch(() => undefined);
    const saw = await words();
    check(
      `${what}: its page says it didn't start, and why (${String(Math.round((Date.now() - from) / 1000))} s)`,
      /didn't start\.? .*container/i.test(saw),
      saw.slice(0, 500),
    );
  };

  await admin("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link: unknown = JSON.parse(
    await admin("POST", "/api/admin/signin/links", seed.session, {
      login: "ines",
    }),
  );
  const url =
    typeof link === "object" && link !== null && "url" in link
      ? String(link.url)
      : "";
  const ines = await signInByLink(base, url, "ines", "ines");
  await context.addCookies([
    { name: "githost_session", value: ines.session, url: base },
  ]);
  await page.goto(`${base}/new`);
  await page.getByLabel("Repository name").fill("tide-tables");
  await page.getByRole("button", { name: "Create repository" }).click();
  await page.waitForURL(/\/ines\/tide-tables$/);
  await page.goto(`${base}/settings/agents?new=1`);
  await page.locator("#agent-login").fill("tide-reader");
  await page.getByRole("button", { name: "Create agent" }).click();
  await page.waitForURL(/\/agents\/ines\/tide-reader/);

  for (const [name, repo] of [
    ["bare", ""],
    ["on-its-repo", "ines/tide-tables"],
  ] as const) {
    await page.goto(`${base}/codespaces/new`);
    await page.locator("#cn-repo").fill(repo);
    await page.locator("#cn-name").fill(name);
    const agents = page.locator('input[name="standingBy"]');
    if (!(await agents.isChecked())) await agents.check({ force: true });
    await page.locator("form[data-cn] button[type=submit]").click();
    await page.waitForURL((u) => !u.pathname.endsWith("/codespaces/new"));
    await saysSo(`${name}, opened`);
    await shots(`${name}-page`);
    await page
      .getByRole("button", { name: new RegExp(`^Start ${name}`) })
      .first()
      .click();
    await page.waitForTimeout(300);
    await saysSo(`${name}, started again`);
  }

  await page.goto(`${base}/codespaces`);
  const list = await words();
  check(
    "the list says neither waits for a machine, and why they couldn't start",
    !list.includes("Waiting for a machine") && /containers/.test(list),
    list.slice(0, 900),
  );
  await shots("list");

  await page.goto(`${base}/agents/ines/tide-reader`);
  const agent = await words();
  check(
    "the agent asks for no sign-in there, and says it couldn't start",
    !agent.includes("needs you to sign in to Claude in") &&
      /tide-reader is waiting, and \S+ couldn't start\./.test(agent),
    agent.slice(0, 700),
  );
  await shots("agent");
}
