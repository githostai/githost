// An agent started in its person's codespace that has no machine up yet (githost/githost#666): its page says, to
// her, that it waits on her codespace by name, and to anyone else only that it waits on her. Served without
// containers, nothing comes up behind the codespace, so the start stays held. At phone and desktop widths, light
// and dark. Only made-up people and repositories.
//
//   node scripts/look.ts --walk scripts/walk-codespace-held.ts
import type { Walk } from "./look.ts";

const SIZES = [1440, 390] as const;
const SCHEMES = ["light", "dark"] as const;

export default async function walk(w: Walk): Promise<void> {
  const { page, context, base, shot, check, seed } = w;
  page.setDefaultTimeout(45_000);
  const main = async (): Promise<string> =>
    (await page.locator("main").first().innerText())
      .replace(/\s+/g, " ")
      .trim();

  // tern made, with a codespace of mara's chosen as where it runs.
  await page.goto(`${base}/settings/agents?new=1`);
  await page.locator("#agent-login").fill("tern");
  await page.locator("#agent-repo-1").fill("harbor/host");
  await page.locator('button[value="create"]').click();
  await page.waitForLoadState("load");
  await page
    .getByRole("link", { name: /make a codespace|in a codespace/ })
    .click();
  await page.waitForLoadState("load");
  const repo = page.locator("[name=repo]");
  if ((await repo.count()) > 0 && (await repo.inputValue()) === "")
    await repo.fill("harbor/host");
  // The codespace's own page is left behind: only that one is made matters here.
  await page.locator("form[data-cn] button[type=submit]").click();
  await page
    .waitForURL((u) => !u.pathname.endsWith("/codespaces/new"))
    .catch(() => undefined);
  await page.goto(`${base}/agents/mara/tern?tab=sessions&where=1`);
  await page
    .locator(".wf-choice", { hasText: /, your codespace/ })
    .locator("input")
    .check();
  await page.getByRole("button", { name: /^Save$/ }).click();
  await page.waitForLoadState("load");
  check(
    "its place is the codespace",
    /Runs on \S+, your codespace\./.test(await main()),
  );

  const started = await fetch(`${base}/api/v3/users/mara%2Ftern/sessions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${seed.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ goal: { text: "Tidy the harbor notes" } }),
  });
  const taken = await started.text();
  check(
    "a start in her codespace is taken",
    started.ok,
    `${String(started.status)} ${taken}`,
  );
  // Where the start form sends her: the codespace's own words, and nothing of a computer that's off (seen on githost.ai).
  const session = /"id":"?([0-9a-f]{20})/.exec(taken)?.[1] ?? "";
  await page.goto(`${base}/agents/mara/tern/sessions/${session}?held=offline`);
  const first = await main();
  check(
    "its session says nothing of a computer that's off",
    !/its computer/.test(first),
    first.slice(0, 700),
  );
  // What it waits for reaches the page she's already on, a moment after the start.
  // Asked from here, since the page's own policy refuses a check evaluated in it.
  for (let i = 0; i < 30 && !/Waiting/.test(await main()); i++)
    await page.waitForTimeout(1000);
  const live = await main();
  check(
    "the open page comes to say what it waits for",
    /Waiting/.test(live),
    live.slice(0, 700),
  );
  await page.reload();
  const said = await main();
  check(
    "loaded again, it says one thing it waits for",
    /Waiting/.test(said) && !/its computer/.test(said),
    said.slice(0, 700),
  );
  await shot("session");

  // Held once the codespace's queue has said why it waits, a moment after the start.
  for (let i = 0; i < 20; i++) {
    await page.goto(`${base}/agents/mara/tern`);
    if (/Waiting/.test(await main())) break;
    await page.waitForTimeout(1000);
  }
  const views = async (who: string, says: RegExp): Promise<void> => {
    for (const width of SIZES)
      for (const scheme of SCHEMES) {
        const where = `${String(width)}-${scheme}`;
        await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
        await page.emulateMedia({ colorScheme: scheme });
        await page.goto(`${base}/agents/mara/tern`);
        await page.waitForTimeout(1200);
        const whole = await main();
        check(`${who} at ${where}`, says.test(whole), whole.slice(0, 500));
        const over = Number(
          await page.evaluate(
            "document.documentElement.scrollWidth - innerWidth",
          ),
        );
        check(`${who} fits at ${where}`, over <= 0, over);
        await shot(`${who}-${where}`);
      }
  };
  // To her: her codespace by name, and what brings it up.
  await views("hers", /Waiting/);
  // To someone else who reads the page, one of the organization's agents: only that it waits on her.
  const kept: unknown = seed;
  const tokens =
    typeof kept === "object" && kept !== null && "agents" in kept
      ? kept.agents
      : undefined;
  const token =
    typeof tokens === "object" && tokens !== null && "harbor/lead" in tokens
      ? tokens["harbor/lead"]
      : undefined;
  check("the seed kept harbor/lead's token", typeof token === "string");
  if (typeof token !== "string") return;
  const signedIn = await fetch(`${base}/signin`, {
    method: "POST",
    headers: { origin: base },
    body: new URLSearchParams({ name: "harbor/lead", token }),
    redirect: "manual",
  });
  const other = /githost_session=([^;]+)/.exec(
    signedIn.headers.get("set-cookie") ?? "",
  )?.[1];
  check("harbor/lead signs in", other !== undefined, signedIn.status);
  if (other === undefined) return;
  await context.clearCookies();
  await context.addCookies([
    { name: "githost_session", value: other, url: base },
  ]);
  // Not in tern's chain, it may not read tern's sessions: told nothing of why, and nothing of her codespace.
  await views(
    "someone-else",
    /^(?!.*(sign in to Claude|host\.|Working)).*tern started by mara/,
  );
}
