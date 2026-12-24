// A person tells their own old laptop from a computer they don't know, and ends what let that one in (githost#916), as
// mara on the seeded team. Each page is looked at on a desktop and a phone, light and dark.
//
//   SEED_ACCESS=1 node scripts/look.ts --walk scripts/walk-computers.ts

import type { Walk } from "./look.ts";

export const minutes = 15;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(30_000);
  const main = page.locator("main");
  const four = async (name: string) => {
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
  const says = async (what: string, re: RegExp) => {
    const t = (await main.innerText()).replace(/\s+/g, " ");
    check(what, re.test(t), t.slice(0, 2000));
  };
  const open = async (path: string) => {
    const r = await page.goto(base + path);
    check(`${path} opens`, r?.status() === 200, r?.status());
  };

  await open("/settings/runners");
  await says(
    "the old laptop says when it was last used, and by whom",
    /Maras-MacBook-Air First used (?!now)[^:]{3,30}Last used (?!now).{3,30} by mara\/first-try/,
  );
  await says(
    "the one nobody knows names the agent that worked there",
    /DESKTOP-7F2KQ1L First used .{3,30} Last used .{3,30} by harbor\/release-notes-old/,
  );
  await four("computers");
  await main.getByRole("link", { name: "DESKTOP-7F2KQ1L" }).click();
  await page.waitForURL(/\/computers\//);
  await says(
    "its page says what to do",
    /Is DESKTOP-7F2KQ1L yours\?.*the tokens of the 2 agents used on it.*harbor\/release-notes-old.*Revoke….*harbor\/reviewer.*Revoke…/,
  );
  await four("computer");
  await page.getByRole("link", { name: "Rename" }).click();
  await page.getByLabel("What to call it on githost").fill("Not mine, I think");
  await page.getByRole("button", { name: /^Save name$/ }).click();
  await page.waitForURL(/done=/);
  await says(
    "it goes by her name, and says what it calls itself",
    /This computer is called “Not mine, I think” on githost\..*You gave it this name\. It calls itself DESKTOP-7F2KQ1L\./,
  );
  await four("computer-named");
  await page.getByLabel("What to call it on githost").fill("DESKTOP-7F2KQ1L");
  await page.getByRole("button", { name: /^Save name$/ }).click();
  await page.waitForURL(/done=/);
  await says(
    "called what it calls itself again",
    /The name is what the computer calls itself/,
  );
  await main.getByRole("link", { name: "Remove computer…" }).click();
  await page.waitForURL(/confirm=remove/);
  await says(
    "removing it names whom to revoke first",
    /first revoke harbor\/release-notes-old and harbor\/reviewer, listed above/,
  );
  await four("remove");
  await main
    .getByRole("link", { name: "See its tokens (harbor/release-notes-old)" })
    .click();
  await page.waitForURL(/\/settings\/tokens\?for=/);
  await says("the link lands on that agent's tokens", /release-notes-old/);
  await four("tokens");

  // Each is revoked from there, and whoever comes back sees what's done.
  const computer = "/settings/runners/computers/nobody-knows-it";
  const revoke = async (agent: string) => {
    await open(computer);
    await main.getByRole("link", { name: `Revoke… (harbor/${agent})` }).click();
    await page.waitForURL(/confirm=revoke/);
    await main.locator('#revoke button[value="revoke"]').click();
    await page.waitForURL(/[?&]done=/);
    await open(computer);
  };
  await revoke("release-notes-old");
  await says(
    "one revoked says so, and the other is still to do",
    /the one agent below that still has access.*harbor\/release-notes-old .{0,40}Revoked.*harbor\/reviewer.*Revoke…/,
  );
  await four("one-revoked");
  await revoke("reviewer");
  await says(
    "both revoked, it says nobody there can do anything",
    /None of the 2 agents used on it can do anything anymore.*Any agents they made were revoked too\..*What somebody else did with them before that isn't undone\..*go on working until you remove them/,
  );
  await says(
    "and doesn't ask about transcripts nobody can send",
    /^(?!.*Keep transcripts from).*No transcripts from DESKTOP-7F2KQ1L come to githost/,
  );
  await four("both-revoked");
  await main
    .getByRole("link", { name: "What it changed (harbor/release-notes-old)" })
    .click();
  await page.waitForURL(
    /\/orgs\/harbor\/settings\/audit-log\?by=harbor%2Frelease-notes-old&id=\d+/,
  );
  await says(
    "the log shows that agent alone, and the way back to everything",
    /Only what harbor\/release-notes-old changed.*Show everything/,
  );
  await four("what-it-did");

  // Removed, its owner's log says which computer it was, by the name they knew it by.
  await open(`${computer}?confirm=remove`);
  await main
    .getByRole("button", { name: /^Remove DESKTOP-7F2KQ1L|^Remove computer/ })
    .click();
  await page.waitForURL((u) => !u.search.includes("confirm="));
  // Its entry is sent to the log just after.
  for (let i = 0; i < 10; i++) {
    await open("/settings/security-log");
    if ((await main.innerText()).includes("DESKTOP-7F2KQ1L")) break;
    await page.waitForTimeout(1_000);
  }
  await says(
    "the security log names the computer removed",
    /You removed the computer DESKTOP-7F2KQ1L/,
  );
  await four("security-log");

  await open("/orgs/harbor/settings/runners");
  await says("the organization's says who added it", /Added .{3,30} by you/);
  await four("organization");
}
