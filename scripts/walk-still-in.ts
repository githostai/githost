// Once somebody's own role in a repository, or a team's, is taken away, the page says whether they can still get in and
// what lets them (githost/githost#1071), as mara on the seeded team: ruth is there by herself and by two teams.
//
//   node scripts/look.ts --walk scripts/walk-still-in.ts
import type { Walk } from "./look.ts";

export const minutes = 15;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const send = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<void> => {
    const r = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!r.ok)
      throw new Error(
        `${method} ${path}: ${String(r.status)} ${await r.text()}`,
      );
  };
  const every = (role: string) =>
    send("PATCH", "/v3/orgs/harbor", { default_repository_permission: role });
  const give = (team: string, permission: string) =>
    send("PUT", `/v3/orgs/harbor/teams/${team}/repos/harbor/soundings`, {
      permission,
    });
  await send("POST", "/v3/orgs/harbor/repos", {
    name: "soundings",
    private: true,
    auto_init: true,
  });
  await every("none");
  for (const who of ["ines", "noor", "ruth"]) {
    await send("PUT", `/admin/accounts/${who}`, { token: false });
    await send("PUT", `/admin/orgs/harbor/members/${who}`, { role: "member" });
  }
  for (const [team, people] of [
    ["gauge", ["ines", "ruth"]],
    ["pilots", ["ruth"]],
  ] as const) {
    await send("POST", "/v3/orgs/harbor/teams", { name: team });
    for (const who of people)
      await send("PUT", `/v3/orgs/harbor/teams/${team}/memberships/${who}`, {
        role: "member",
      });
  }
  await give("gauge", "push");
  await give("pilots", "pull");
  for (const [who, permission] of [
    ["ruth", "admin"],
    ["noor", "push"],
  ])
    await send("PUT", `/v3/repos/harbor/soundings/collaborators/${who}`, {
      permission,
    });

  const at = `${base}/harbor/soundings/settings/access`;
  const flash = async (): Promise<string> =>
    (await page.locator("main .flash").first().innerText()).replaceAll(
      /\s+/g,
      " ",
    );
  const green = async (): Promise<boolean> =>
    (await page.locator("main .flash-success").count()) > 0;
  const four = async (name: string) => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const remove = async (query: string, button: RegExp) => {
    await page.goto(`${at}?${query}`);
    await page.locator("main").getByRole("button", { name: button }).click();
    await page.waitForLoadState("load");
  };
  const says = async (what: string, re: RegExp, finished: boolean) => {
    const t = await flash();
    check(what, re.test(t), t);
    check(
      `${what}: ${finished ? "green" : "not green"}`,
      (await green()) === finished,
    );
  };

  await page.goto(`${at}?confirm=remove&login=ruth`);
  const asks = (await page.locator("#remove").innerText()).replaceAll(
    /\s+/g,
    " ",
  );
  check(
    "the question says what still lets ruth in",
    /They still get in through the gauge team and the pilots team\./.test(asks),
    asks,
  );
  await four("asked");
  await remove("confirm=remove&login=ruth", /^Remove ruth$/);
  await says(
    "ruth is still in, by two teams",
    /^ruth still has Write here\. The role ruth was given here is gone\. What's left comes from the gauge team and the pilots team\. To end that too, take ruth off the teams, which also ends what the teams give ruth in other repositories\. Or take the teams out of this repository, which ends that role here for everyone on those teams\.$/,
    false,
  );
  await four("person-still-in");
  check(
    "the outcome has the focus",
    (await page.evaluate("document.activeElement?.className ?? ''"))
      ?.toString()
      .includes("flash") === true,
  );

  await remove("confirm=remove&login=noor", /^Remove noor$/);
  await says(
    "noor is out",
    /^Done\. noor can't open this repository anymore\.$/,
    true,
  );
  await four("person-out");

  await remove("confirm=remove-team&team=gauge", /^Remove from/);
  await says(
    "of the gauge team, ruth is still in",
    /^1 person on the gauge team can still get in\. The team's role here is gone\. ruth has Read through the pilots team\.$/i,
    false,
  );
  await four("team-still-in");
  await remove("confirm=remove-team&team=pilots", /^Remove from/);
  await says(
    "nobody of the pilots is",
    /^Done\. Nobody on the pilots team can open this repository anymore\.$/i,
    true,
  );
  await four("team-out");

  await every("read");
  await give("gauge", "push");
  await remove("confirm=remove-team&team=gauge", /^Remove from/);
  await says(
    "everyone keeps what every member gets",
    /^Everyone in harbor still has Read here\. The team's role here is gone\. harbor's base permissions give it to every member, on every repository\.$/,
    false,
  );
  await four("everyone-still-in");
  // An old address, opened with no outcome of its own, claims nothing.
  await page.context().clearCookies({ name: "githost_flash" });
  await page.goto(page.url());
  check(
    "opened again later, it says nothing",
    (await page.locator("main .flash").count()) === 0,
  );

  await give("gauge", "push");
  await page.goto(
    `${base}/orgs/harbor/teams/gauge?confirm=remove-team-repo&repo=soundings`,
  );
  await page
    .locator("main")
    .getByRole("button", { name: /^Remove from gauge$/i })
    .click();
  await page.waitForLoadState("load");
  await says(
    "the team's own page leads to who can reach it",
    /gauge no longer has harbor\/soundings\. Some of its people may still get in another way\. See who can reach soundings$/i,
    false,
  );
  await four("from-the-team");

  // Taking somebody off the team: what the team gives is in the question, and each repository is a look away after.
  await give("gauge", "push");
  await page.goto(
    `${base}/orgs/harbor/teams/gauge?confirm=remove-team-member&login=ruth`,
  );
  const leaving = (
    await page.locator("#remove-team-member").innerText()
  ).replaceAll(/\s+/g, " ");
  check(
    "the question names what the team gives",
    /ruth loses what the team gives at once: soundings \(Write\)\./.test(
      leaving,
    ),
    leaving,
  );
  await four("off-asked");
  await page
    .locator("main")
    .getByRole("button", { name: /^Remove from gauge$/i })
    .click();
  await page.waitForLoadState("load");
  await says(
    "off the team, something else may let ruth in",
    /ruth is off gauge, and has lost what it gave them\. Something else may still let ruth into its repositories\. Check soundings\.$/i,
    false,
  );
  await four("off");
  await page
    .locator("main .flash")
    .getByRole("link", { name: "soundings" })
    .click();
  await page.waitForLoadState("load");
  check(
    "and the link looks ruth up there",
    /ruth/.test(await page.locator('input[name="find"]').inputValue()),
    page.url(),
  );
}
