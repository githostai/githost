// Deletes an organization and restores it, signed in as mara on the seeded team (scripts/look.ts --walk,
// githost#362): harbor's General settings, its Delete confirmation with what it stops, its working agents
// stopped first, the typed name,
// Your organizations after, harbor's page while it's deleted, its Restore confirmation, and harbor back.
// Only made-up people and repositories.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const main = (): Promise<string> => page.locator("main").innerText();
  const says = async (what: string, words: string): Promise<void> => {
    const text = await main();
    check(what, text.includes(words), text.slice(0, 1500));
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

  // One of its repositories is public, and a stranger opens it every way there is just before the delete:
  // a front that kept what its name stood for would go on answering after it.
  const token = { Authorization: "Bearer " + seed.token };
  const opened = await fetch(base + "/api/v3/repos/harbor/trials", {
    method: "PATCH",
    headers: { ...token, "content-type": "application/json" },
    body: JSON.stringify({ private: false }),
  });
  check("harbor/trials is made public", opened.ok, opened.status);
  const stranger = async (when: string, want: number): Promise<void> => {
    for (const [what, path] of [
      ["its page", "/harbor/trials"],
      ["REST", "/api/v3/repos/harbor/trials"],
      ["its files, over REST", "/api/v3/repos/harbor/trials/contents"],
      ["git", "/harbor/trials.git/info/refs?service=git-upload-pack"],
    ] as const) {
      let got = await fetch(base + path, { redirect: "manual" });
      // The facts a stranger is judged by hear of a repository made public a few seconds later. A 404 is never waited for.
      for (
        let left = 15;
        left > 0 && want === 200 && got.status !== want;
        left--
      ) {
        await new Promise((next) => setTimeout(next, 1000));
        got = await fetch(base + path, { redirect: "manual" });
      }
      check(
        `a public repository, signed out, ${when}: ${what} answers ${String(want)}`,
        // git asks who's there before it says a repository isn't.
        got.status === want || (want === 404 && got.status === 401),
        got.status,
      );
    }
  };
  await stranger("before", 200);

  await page.goto(base + "/orgs/harbor/settings");
  await page.getByRole("link", { name: "Delete harbor…" }).click();
  await says(
    "the confirmation says what stops",
    "Everything in harbor stops now.",
  );
  await says("and what stays", "Not harbor's, so it stays:");
  await four("org-delete-confirm");

  // Its working agents stop first, and the page comes back to the confirmation, Delete still there.
  await page.getByRole("button", { name: /^Stop its .*first$/ }).click();
  await says(
    "it says they're told to stop",
    "working agents are pushing their work and stopping.",
  );
  const quiet = async (): Promise<boolean> => {
    // A reload: going to the same address with its #danger asks the server nothing.
    await page.reload();
    return (
      (await page
        .getByRole("button", { name: /^Stop its .*first$/ })
        .count()) === 0
    );
  };
  const began = Date.now();
  let stopped = await quiet();
  while (!stopped && Date.now() - began < 90_000) {
    await page.waitForTimeout(1_000);
    stopped = await quiet();
  }
  check(
    "every working agent was told, so nothing is left to stop first",
    stopped,
    `${String(Date.now() - began)} ms`,
  );
  await says("and it says they're pushing their work", "Stopping already:");
  await four("org-delete-stopping");

  // A wrong name changes nothing.
  await page.fill("#verify", "harbour");
  await page.getByRole("button", { name: "Delete harbor" }).click();
  await says(
    "a wrong name is refused",
    "That isn't its name. Type harbor exactly.",
  );

  // The same confirmation, still open, with what was typed.
  await page.fill("#verify", "harbor");
  await page.getByRole("button", { name: "Delete harbor" }).click();
  await stranger("at once after", 404);
  await says("it lands on Your organizations", "harbor is deleted.");
  await four("org-deleted-list");

  // Nothing of it is found: over REST, git and the web, by its owner or by anyone, nor made in it.
  const git = {
    Authorization:
      "Basic " + Buffer.from("mara:" + seed.token).toString("base64"),
  };
  const refs = "/harbor/host.git/info/refs?service=git-upload-pack";
  for (const [what, path, headers] of [
    ["its repository, over REST", "/api/v3/repos/harbor/host", token],
    ["the organization, over REST", "/api/v3/orgs/harbor", token],
    ["its repositories, over REST", "/api/v3/orgs/harbor/repos", token],
    ["its agents, over REST", "/api/v3/orgs/harbor/agents", token],
    ["its repository, over git", refs, git],
    ["its repository's page, signed out", "/harbor/host", {}],
  ] as const) {
    const got = await fetch(base + path, { headers, redirect: "manual" });
    check(`${what}, answers 404`, got.status === 404, got.status);
  }

  // Nor does any page that gathers what someone follows still list it, or fail for want of it.
  for (const [name, path] of [
    ["home", "/"],
    ["agents", "/agents"],
    ["notifications", "/notifications"],
    ["search", "/search?q=floor"],
    ["profile", "/mara"],
  ] as const) {
    const answer = await page.goto(base + path);
    const links = await page.locator('main a[href^="/harbor/"]').count();
    const agents = await page
      .locator('main a[href^="/agents/harbor/"]')
      .count();
    check(
      `${path} answers, with nothing of harbor in it`,
      answer?.status() === 200 && links === 0 && agents === 0,
      `${String(answer?.status())}, ${String(links)} links to its repositories, ${String(agents)} to its agents`,
    );
    await shot(`org-deleted-${name}`, true);
  }

  await page.goto(base + "/harbor");
  await says("its page says who deleted it", "Deleted by you");
  await four("org-deleted-page");
  await page.getByRole("link", { name: "Restore harbor…" }).click();
  await says(
    "Restore says what comes back",
    "every agent stopped until someone starts it",
  );
  await four("org-restore-confirm");
  await page.getByRole("button", { name: "Restore harbor" }).click();
  await says("it's restored", "harbor is restored.");
  await stranger("once restored", 200);
  for (const [what, path, headers] of [
    ["its repository, over REST", "/api/v3/repos/harbor/host", token],
    ["its repository, over git", refs, git],
  ] as const) {
    const got = await fetch(base + path, { headers });
    check(`${what}, is found again`, got.status === 200, got.status);
  }
  await four("org-restored");
}
