// Linking a second sign-in method and unlinking one (githost/githost#361), walked on a served githost signed
// in as mara on the seeded team (scripts/look.ts --walk). The team's stand-in provider, Harbor SSO, knows
// mara-work, a user linked to no account (scripts/demo-team.ts). mara links it from Settings › Sign-in
// methods, unlinks it again after a Confirm, and is refused, with the reason, when she tries to unlink
// her last one. Only made-up people.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(45_000);
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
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
  const says = async (what: string, re: RegExp): Promise<void> => {
    const text = await main();
    check(what, re.test(text), text.slice(0, 900));
  };
  const HERE = "/settings/sign-in";

  // 1. One sign-in method: it can't be unlinked, and the page says why.
  await page.goto(base + HERE);
  await says("one method, kept", /Your only sign-in method/);
  await says("the page says why", /can't be unlinked while it's the only one/);
  await four("signin-one");
  // Her own identity, for the refusal at the end.
  const mine = await page
    .locator("form[action^='/signin/'] input[name=intent]")
    .count();
  check("the page offers a provider to link", mine > 0, mine);

  // 2. Link another: Harbor SSO asks who, and she continues as mara-work.
  await page.getByRole("button", { name: /^Link Harbor SSO$/ }).click();
  await page.getByRole("button", { name: /^Continue as mara-work$/ }).click();
  await page.waitForURL(/\/settings\/sign-in/);
  await says("linked", /Linked\. You can now sign in with Harbor SSO/);
  await says("both are listed", /mara-work@claim\.test/);
  await four("signin-linked");

  // 3. Unlink mara-work, after a Confirm.
  const unlinkWork = page.getByRole("link", {
    name: /^Unlink Harbor SSO \(mara-work@claim\.test\)$/,
  });
  const theirs = new URL(
    (await page
      .getByRole("link", { name: /^Unlink Harbor SSO \(mara@claim\.test\)$/ })
      .getAttribute("href")) ?? "",
    base,
  ).searchParams;
  await unlinkWork.click();
  await page.waitForLoadState("load");
  await says("the confirm names it", /Unlink mara-work@claim\.test\?/);
  await four("signin-unlink");
  await page.locator("#unlink button[type=submit]").first().click();
  await page.waitForLoadState("load");
  await says(
    "unlinked",
    /Unlinked mara-work@claim\.test\. It no longer reaches your account/,
  );
  await four("signin-unlinked");

  // 4. The last can't go: the page offers no Unlink, and githost refuses one sent anyway, saying why.
  const offered = await page.getByRole("link", { name: /^Unlink / }).count();
  check("no Unlink is offered for the last", offered === 0, offered);
  await page.evaluate(
    `(() => { const f = document.createElement("form"); f.method = "post"; f.action = ${JSON.stringify(HERE)};
      for (const [k, v] of [["action", "unlink"], ["provider", ${JSON.stringify(theirs.get("provider") ?? "")}], ["subject", ${JSON.stringify(theirs.get("subject") ?? "")}]]) {
        const i = document.createElement("input"); i.type = "hidden"; i.name = k; i.value = v; f.append(i); }
      document.body.append(f); f.submit(); })()`,
  );
  await page.waitForURL(/failed=/);
  await says(
    "refused, with the reason",
    /That's your only sign-in method\. Link another before removing it\./,
  );
  await four("signin-last-refused");
}
