// An organization's agent with nothing to run on (githost#870): its page and its start form say what it needs to its
// owner, who can set that up, and to a member who made it, who can't and is told who can. Walked on a served githost
// with mara, who owns kelp, and ines, a member. Only made-up people and organizations.
//
//   node scripts/look.ts --walk scripts/walk-org-agent-needs.ts
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check, context } = w;
  const call = async (
    method: string,
    path: string,
    token: string,
    body: unknown,
  ): Promise<unknown> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return text === "" ? null : (JSON.parse(text) as unknown);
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
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1440, height: 900 });
  };

  await call("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await call("POST", "/api/admin/signin/links", seed.session, {
    login: "ines",
  });
  const url =
    typeof link === "object" && link !== null && "url" in link
      ? String(link.url)
      : "";
  const ines = await signInByLink(base, url, "ines", "ines");
  await call("POST", "/api/v3/admin/organizations", seed.token, {
    login: "kelp",
  });
  await call("POST", "/api/v3/orgs/kelp/repos", seed.token, {
    name: "beds",
    private: true,
    auto_init: true,
  });
  // Only an owner makes an organization's agent, so ines is one for as long as that takes.
  const rank = (role: string) =>
    call("PUT", "/api/admin/orgs/kelp/members/ines", seed.token, { role });
  await rank("owner");
  await call("POST", "/api/v3/orgs/kelp/agents", ines.token, {
    name: "diver",
    repositories: ["kelp/beds"],
    role: "write",
  });
  await rank("member");

  const as = async (session: string): Promise<void> => {
    await context.addCookies([
      { name: "githost_session", value: session, url: base },
    ]);
  };
  const needs = "diver needs a way to use Claude before it can start.";

  // Its owner: what it needs, and each way they can set up.
  await as(seed.session);
  await page.goto(`${base}/agents/kelp/diver`);
  const owners = await words();
  check(
    "its page tells an owner what it needs, and leads to setting one up",
    owners.includes(needs) &&
      owners.includes(
        "A computer of kelp's or an Anthropic API key will do.",
      ) &&
      owners.includes("Set one up"),
    owners.slice(0, 900),
  );
  await shots("org-owner-page");
  await page.getByRole("link", { name: "Set one up" }).click();
  await page.waitForLoadState("load");
  const form = await words();
  check(
    "the form offers an owner a computer and a key, and no codespace",
    form.includes("Connect a computer") &&
      form.includes("Add an API key") &&
      !form.includes("Make a codespace"),
    form.slice(0, 1200),
  );
  await shots("org-owner-form");

  // A member who made it: what it needs, and who can set one up. What they ask waits.
  await as(ines.session);
  await page.goto(`${base}/agents/kelp/diver`);
  const members = await words();
  check(
    "its page tells a member what it needs, and who can set one up",
    members.includes(needs) &&
      members.includes(
        "An owner of kelp can connect a computer or add an Anthropic API key.",
      ),
    members.slice(0, 900),
  );
  await shots("org-member-page");
  await page
    .getByRole("link", { name: "What should it do?" })
    .click({ timeout: 10_000 });
  await page.waitForLoadState("load");
  const theirs = await words();
  check(
    "the form says the same, and that a start pressed now waits",
    theirs.includes("An owner of kelp can connect a computer") &&
      theirs.includes(
        "Press Start now, and diver starts by itself once they have.",
      ) &&
      !theirs.includes("Add an API key"),
    theirs.slice(0, 1200),
  );
  await shots("org-member-form");
  await page
    .getByLabel("What should it do?")
    .fill("Count the kelp beds, and write down which have grown.");
  await page.getByRole("button", { name: /^Start/ }).click();
  await page.waitForLoadState("load");
  const pressed = await words();
  check(
    "a member's Start waits, and the page says so",
    pressed.includes("diver starts as soon as it can use Claude."),
    pressed.slice(0, 1200),
  );
  // The owners hear it once (githost#870), and the member's page then says so.
  await as(seed.session);
  let line = "";
  for (let i = 0; i < 30; i++) {
    await page.goto(`${base}/notifications`);
    line = await words();
    if (line.includes("kelp/diver can't start")) break;
    await page.waitForTimeout(1_000);
  }
  const ready = page.locator(".nt-row", { hasText: "kelp/diver can't start" });
  check(
    "an owner is told once, with who asked",
    (await ready.count()) === 1 &&
      line.includes("ines asked kelp/diver to start."),
    line.slice(0, 900),
  );
  await shots("org-owner-told");
  await ready.getByRole("link", { name: /^Set one up/ }).click();
  await page.waitForURL(/ways=1/);
  const opened = await words();
  check(
    "its button opens the ways, and what was asked for whoever may read that",
    opened.includes("diver starts as soon as it can use Claude.") &&
      opened.includes("Add an API key") &&
      !opened.includes("Count the kelp beds"),
    opened.slice(0, 1200),
  );
  await as(ines.session);
  await page.goto(`${base}/agents/kelp/diver?tab=sessions&start=1`);
  const later = await words();
  check(
    "the member's page says kelp's owners have been told",
    later.includes("kelp's owners have been told that diver is waiting.") &&
      later.includes("Count the kelp beds"),
    later.slice(0, 1200),
  );
  await shots("org-member-waits");
}
