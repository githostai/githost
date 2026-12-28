// Making an agent and giving it its first work (githost#648), for
// `node scripts/look.ts --walk scripts/walk-new-agent.ts /settings/agents`, signed in as mara on the seeded team:
// the form, two repositories named in it, one refused with why beside it and everything typed kept, Create, the
// step after it that asks what the agent should do, Not now, the agent reading the private repository it was
// named for with a token of its own, the same form from a repository's Agents page, and an
// organization's, naming a public repository it doesn't own.
import type { Walk } from "./look.ts";

export default async function walk({
  page,
  base,
  shot,
  check,
}: Walk): Promise<void> {
  page.setDefaultTimeout(45_000);
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const says = async (what: string, re: RegExp): Promise<void> => {
    const text = await main();
    check(what, re.test(text), text.slice(0, 900));
  };
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const create = () => page.locator('button[value="create"]').click();
  const make = async (name: string, visibility: string): Promise<void> => {
    await page.goto(`${base}/new`);
    await page.locator("#repo-name").fill(name);
    await page
      .locator(`input[name="visibility"][value="${visibility}"]`)
      .check();
    await page.getByRole("button", { name: "Create repository" }).click();
    await page.waitForURL((url) => url.pathname === `/mara/${name}`);
  };
  const box = (n: number) => page.locator(`#agent-repo-${String(n)}`);

  await page.goto(`${base}/settings/agents?new=1`);
  await four("form");

  await page.locator("#agent-login").fill("scout");
  await box(1).fill("harbor/host");
  await page.getByRole("button", { name: "Add another repository" }).click();
  check(
    "the new box has the keyboard",
    await page.evaluate("document.activeElement?.id === 'agent-repo-2'"),
  );
  await box(2).fill("harbor/no-such-place");
  await create();
  await says("nothing is made", /scout isn't made yet\./);
  await says(
    "why is beside it",
    /No repository by that name that you can see\./,
  );
  check(
    "what was typed is kept",
    (await page.locator("#agent-login").inputValue()) === "scout" &&
      (await box(1).inputValue()) === "harbor/host" &&
      (await box(2).inputValue()) === "harbor/no-such-place",
  );
  await four("refused");

  await box(2).fill("");
  await create();
  await page.waitForURL((url) => url.searchParams.get("made") === "1");
  await says("it's made", /scout is made/);
  await says(
    "where it works, and what it can do there",
    /Writes in harbor\/host\./,
  );
  await says("what next", /What should it do\?/);
  await four("next");
  await page.getByRole("link", { name: "Not now" }).click();
  await page.locator("#write-text").waitFor();
  await says("the way back", /scout has nothing to do yet\./);
  // Written in the message box instead: it says what a message isn't, and the words go along to the form.
  await says("a message isn't on Home", /Messages aren't on Home's list/);
  await page.locator("#write-text").fill("Count the lamps on the pier");
  await page.getByRole("link", { name: "say what scout should do" }).click();
  await page.locator("#start-message").waitFor();
  await page.waitForTimeout(800);
  const along = await page.locator("#start-message").inputValue();
  check("the words go along", along === "Count the lamps on the pier", along);
  await page.goto(`${base}/agents/mara/scout`);
  await page.locator("#write-text").fill("");
  await four("not-now");
  await page.getByRole("link", { name: "What should it do?" }).click();
  await says("the same form", /Writes in harbor\/host.*What should it do\?/);

  // Taken off a repository of its person's own since: its start form says where it works now.
  await make("garden", "private");
  await page.goto(`${base}/settings/agents?new=1&repo=mara/garden`);
  await page.locator("#agent-login").fill("gardener");
  await box(1).fill("mara/garden harbor/host");
  await create();
  await page.waitForURL((url) => url.searchParams.get("made") === "1");
  // Another owner's repository joins its list a moment after it's given, so the page is read again until it has.
  for (let i = 0; i < 10 && !/Writes in .* and /.test(await main()); i++) {
    await page.waitForTimeout(1000);
    await page.reload();
  }
  await says(
    "both are its",
    /Writes in (mara\/garden and harbor\/host|harbor\/host and mara\/garden)/,
  );
  const made = page.url();
  const off = await page.request.post(`${base}/mara/garden/settings/access`, {
    form: { action: "remove", login: "mara/gardener" },
    headers: { origin: base },
    maxRedirects: 0,
  });
  const to = off.headers()["location"] ?? "";
  check(
    "it's taken off",
    to.includes("done="),
    `${String(off.status())} ${to}`,
  );
  await page.goto(made);
  await says(
    "where it works is what it has now",
    /Writes in harbor\/host\. What should it do\?/,
  );
  await four("shut-out");

  // Being named is all it takes: with a token of its own it reads the private repository.
  await page.goto(`${base}/settings/tokens?for=mara%2Fscout&new=1`);
  await page.locator('input[name="name"]').first().fill("walk");
  await page.locator('button[value="create"]').click();
  const token = await page.locator("#new-token").inputValue();
  const read = await fetch(new URL("/api/v3/repos/harbor/host", base), {
    headers: { authorization: `Bearer ${token}` },
  });
  const repo = (await read.json()) as { private?: boolean };
  check(
    "it reads the private repository it was named for",
    read.status === 200 && repo.private === true,
    `${String(read.status)} ${JSON.stringify(repo).slice(0, 200)}`,
  );

  await page.goto(`${base}/harbor/host/agents`);
  await page.getByRole("link", { name: "make an agent" }).click();
  check(
    "from a repository, it's already named",
    (await box(1).inputValue()) === "harbor/host",
  );

  await make("commons", "public");
  await page.goto(`${base}/orgs/harbor/settings/agents?new=1`);
  await four("organization");
  await page.locator("#agent-login").fill("surveyor");
  // Somebody else's repository isn't harbor's to give: nothing is made, and why is beside its box.
  await box(1).fill("harbor/host mara/commons");
  await create();
  await says(
    "nothing is made for an organization",
    /surveyor isn't made yet\./,
  );
  await says(
    "whose repositories it can be given",
    /Only harbor's own repositories can be given here\./,
  );
  await four("not-theirs");
  await box(2).fill("");
  await create();
  await page.waitForURL((url) => url.searchParams.get("made") === "1");
  await says(
    "an organization's agent is made too",
    /surveyor is made Writes in harbor\/host\./,
  );

  // Three owners' repositories: the first two named as it's made, the third once it's made. One that can't be
  // given is said on the step after, with why, and the rest stand.
  await page.goto(`${base}/settings/agents?new=1`);
  await page.locator("#agent-login").fill("wanderer");
  await box(1).fill("mara/garden harbor/host nobody-here/plans");
  await create();
  await page.waitForURL((url) => url.searchParams.get("made") === "1");
  await says("it's made with the first two owners'", /wanderer is made/);
  await says(
    "the third owner's, refused, with why",
    /This one wasn't added: nobody-here\/plans: No repository by that name that you can see\./,
  );
  await four("three-owners");
}
