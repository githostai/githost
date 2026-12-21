// What takes a person signed in themselves, in a browser their token signed in (githost#677), as mara on the seeded
// team (scripts/look.ts --walk): her full token asks for a one-time web session, and each page whose act auth would
// refuse there says so before any press, in place of its button, with the way to sign in. Only made-up people and
// organizations.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const shots = async (name: string): Promise<void> => {
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await shot(`${name}-${String(width)}-${theme}`, true);
      }
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  const says = (text: string, what: string): boolean =>
    text.includes(
      `${what} needs you signed in with one of your sign-in methods, not a token, so a token that leaks can't do it.`,
    );

  // mara's browser, signed in by her token rather than by a sign-in method.
  const r = await fetch(`${base}/api/v3/user/web-session`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${seed.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ next: "/settings/runners" }),
  });
  const made = (await r.json()) as { readonly url?: string };
  check("her token opens a web session", r.status === 201, made);
  if (made.url === undefined) return;
  await page.context().clearCookies();
  await page.goto(made.url);
  await page.waitForURL(/\/settings\/runners/);
  const visit = async (
    path: string,
    what: string,
    name: string,
    button: string,
  ): Promise<void> => {
    await page.goto(base + path);
    await page.waitForLoadState();
    const text = await page.locator("main").innerText();
    // Its button, as a press: a heading or a sentence with the same words doesn't count.
    const offered = await page
      .locator("main")
      .getByRole(button === "Fund…" ? "link" : "button", {
        name: button,
        exact: true,
      })
      .count();
    check(
      `${path} says ${what} takes her own sign-in, and offers no ${button}`,
      (what === "Funding"
        ? text.includes("Funding needs your own sign-in too.")
        : says(text, what)) && offered === 0,
      text.slice(0, 900),
    );
    await shots(name);
  };
  await visit(
    "/settings/runners",
    "Adding a computer",
    "sif-runners",
    "Add a computer",
  );
  await visit("/settings/agents", "Making an agent", "sif-agents", "New agent");
  await visit(
    "/agents/harbor/lead?tab=sessions",
    "Funding",
    "sif-budget",
    "Fund…",
  );

  // The one button signs her out and brings her back to sign in, then here.
  await page.goto(`${base}/settings/runners`);
  await Promise.all([
    page.waitForURL(/\/signin/),
    page.getByRole("button", { name: "Sign out, then sign in" }).click(),
  ]);
  check(
    "Sign out, then sign in leads to signing in, coming back to Runners",
    page.url().includes("next=%2Fsettings%2Frunners") &&
      (await page.locator("main").innerText()).includes(
        "Sign in with one of your sign-in methods to continue to",
      ),
    page.url(),
  );
  await shots("sif-signin");
}
