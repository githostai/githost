// An agent's start form, opened for an issue (githost#1180): the issue first, then what it needs to run. mara opens an
// organization's agent on one and empties the field, which has to say who reads what's written; then ines, with
// nothing to run an agent on, saves a key in a page beside the form on a phone, and sees there that it can run.
//
//   node scripts/look.ts [--webkit] --walk scripts/walk-start-form.ts
import type { Locator } from "playwright-core";
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

const PHONE = { width: 390, height: 844 };

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check, context } = w;
  page.setDefaultTimeout(45_000);
  const safari = context.browser()?.browserType().name() === "webkit";
  const push = (what: Locator): Promise<void> =>
    safari ? what.tap() : what.click();
  const four = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const)
      for (const size of [{ width: 1440, height: 900 }, PHONE]) {
        await page.emulateMedia({ colorScheme });
        await page.setViewportSize(size);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(size.width)}`, over <= 0, over);
        await shot(`${name}-${String(size.width)}-${colorScheme}`, true);
      }
    await page.emulateMedia({ colorScheme: "light" });
  };
  const admin = async (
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
    if (!r.ok) throw new Error(`${method} ${path}: ${String(r.status)}`);
    return r.json().catch(() => null);
  };
  /** The issue's number, opened on its own page. */
  const open = async (repo: string, title: string): Promise<string> => {
    await page.goto(`${base}/${repo}/issues/new?blank=1`);
    await page.locator('[name="title"]').fill(title);
    await push(page.locator("form.new-issue button[type=submit]").first());
    await page.waitForURL(/\/issues\/\d+/);
    return `${repo}#${/\/issues\/(\d+)/.exec(page.url())?.[1] ?? ""}`;
  };
  /** A new agent for that issue, as its page's link makes one, up to its start form. */
  const make = async (
    settings: string,
    login: string,
    issue: string,
  ): Promise<void> => {
    const q = new URLSearchParams({
      new: "1",
      repo: issue.split("#")[0] ?? "",
      issue,
    });
    await page.goto(`${base}${settings}?${q.toString()}`);
    await page.locator("#agent-login").fill(login);
    await push(page.locator('button[value="create"]'));
    await page.locator("form[data-start-form]").waitFor();
  };
  const form = page.locator("form[data-start-form]");
  const said = async (): Promise<string> =>
    (await form.innerText()).replace(/\s+/g, " ").replaceAll("’", "'");
  const first = async (what: string, ...inOrder: string[]): Promise<void> => {
    const text = await said();
    const at = inOrder.map((x) => text.indexOf(x));
    check(
      what,
      at.every((n, i) => n >= 0 && (i === 0 || n > (at[i - 1] ?? 0))),
      { at, text: text.slice(0, 1200) },
    );
  };

  // An organization's agent, and the issue's field emptied, changed and put back.
  const lamps = await open("harbor/host", "Count the lamps on the pier");
  await make("/orgs/harbor/settings/agents", "lamplighter", lamps);
  const WORKS = `It works from ${lamps}: Count the lamps on the pier`;
  const READS = "Everyone in harbor can read what it works from.";
  const LINE = "Everyone in harbor can read the first line.";
  await first(
    "the issue comes first, with who can read it",
    WORKS,
    READS,
    "Anything the issue doesn't say?",
    "Budget",
  );
  check("the ordinary words aren't shown too", !(await said()).includes(LINE));
  check(
    "a command in the words about a computer is in code letters",
    !(await said()).includes("`") &&
      (await form.locator("code", { hasText: "claude auth login" }).count()) >
        0,
  );
  await four("organization");
  await push(form.getByText("Give it another issue"));
  const field = page.locator("#start-goal");
  for (const [what, value] of [
    ["emptied", ""],
    ["changed", "harbor/host#1"],
  ] as const) {
    await field.fill(value);
    const text = await said();
    check(
      `${what}, it asks what to do and says who reads the first line`,
      text.includes("What should it do?") &&
        text.includes(LINE) &&
        !text.includes("It works from") &&
        !text.includes("Anything the issue doesn't say?"),
      text.slice(0, 1200),
    );
  }
  await field.fill("");
  await four("emptied");
  await field.fill(lamps);
  await first("put back, it says the issue again", WORKS, READS);

  // Somebody of their own, with no way to run an agent yet.
  await admin("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await admin("POST", "/api/admin/signin/links", seed.session, {
    login: "ines",
  });
  const url =
    typeof link === "object" && link !== null && "url" in link
      ? String(link.url)
      : "";
  const ines = await signInByLink(base, url, "ines", "ines");
  await context.addCookies([
    { name: "githost_session", value: ines.session, url: base },
  ]);
  await page.goto(`${base}/new`);
  await page.locator("#repo-name").fill("tides");
  await push(page.getByRole("button", { name: "Create repository" }));
  await page.waitForURL((u) => u.pathname === "/ines/tides");
  const tables = await open("ines/tides", "Say which harbors have tide tables");
  await make("/settings/agents", "tide-reader", tables);
  await first(
    "the issue, then what it needs, then the budget",
    `It works from ${tables}: Say which harbors have tide tables`,
    "Anything the issue doesn't say?",
    "tide-reader needs a way to use Claude before it can start.",
    "Budget",
  );
  await four("no-way-yet");

  await page.setViewportSize(PHONE);
  await page.locator("#start-message").fill("Only the northern ones.");
  const ways = form.locator("[data-sf-ways]");
  const key = ways.getByRole("link", { name: "Add an API key" });
  await key.scrollIntoViewIfNeeded();
  const [beside] = await Promise.all([context.waitForEvent("page"), push(key)]);
  await beside.waitForLoadState("load");
  await beside
    .locator("#secret-value")
    .fill("sk-ant-stand-in-" + "w".repeat(40));
  await push(beside.getByRole("button", { name: /^(Add secret|Save)/ }));
  await beside.getByText("ANTHROPIC_API_KEY").first().waitFor();
  await beside.close();
  // A headless page is never hidden, so it's told that it's looked at again.
  await page.evaluate('document.dispatchEvent(new Event("visibilitychange"))');
  const now = form.locator("[data-sf-now]");
  await now.getByText(/tide-reader can run/).waitFor();
  const seen = await page.evaluate<{ top: number; bottom: number }>(
    "(({ top, bottom }) => ({ top, bottom }))(document.querySelector('[data-sf-now]').getBoundingClientRect())",
  );
  check(
    "back from saving a key, that it can run now is on the screen",
    seen.top >= 0 && seen.bottom <= PHONE.height,
    seen,
  );
  await shot("can-run-now-390-screen");
  check(
    "and what was written is still there",
    (await page.locator("#start-message").inputValue()) ===
      "Only the northern ones.",
  );
  await four("can-run-now");
}
