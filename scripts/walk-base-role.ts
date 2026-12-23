// A role given on an organization's Project below what every member has anyway (githost#388): the Access page says it
// holds nobody back, for a team and for a member, and says nothing of the kind for somebody from outside.
//
//   node scripts/look.ts --walk scripts/walk-base-role.ts
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const send = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return (text === "" ? null : JSON.parse(text)) as T;
  };
  for (const who of ["ines", "noor"])
    await send("PUT", `/admin/accounts/${who}`, { token: false });
  await send("PUT", "/admin/orgs/harbor/members/ines", { role: "member" });
  await send("POST", "/v3/orgs/harbor/teams", { name: "gauge" });
  const ask = async <T>(query: string): Promise<T> =>
    (await send<{ data: T }>("POST", "/graphql", { query })).data;
  const org = await ask<{ organization: { id: string } }>(
    '{ organization(login: "harbor") { id } }',
  );
  const made = await ask<{
    createProjectV2: { projectV2: { number: number } };
  }>(
    `mutation { createProjectV2(input: { ownerId: "${org.organization.id}", title: "Tide tables" }) { projectV2 { number } } }`,
  );
  const at = `${base}/orgs/harbor/projects/${String(made.createProjectV2.projectV2.number)}/settings/access`;
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replaceAll(/\s+/g, " ");
  const role = async (field: string, who: string): Promise<void> => {
    const form = page.locator("form", { has: page.locator(field) });
    await form.locator(field).fill(who);
    await form.locator('select[name="role"]').selectOption("read");
    await form.getByRole("button", { name: "Give this role" }).click();
    await page.waitForLoadState("load");
  };
  await page.goto(at);
  await page.locator("#pja-base").selectOption("write");
  await page
    .locator("form", { has: page.locator("#pja-base") })
    .getByRole("button", { name: "Save" })
    .click();
  await page.waitForLoadState("load");
  await role("#pja-login", "ines");
  await role("#pja-login", "noor");
  await role("#pja-team", "gauge");
  const said = await main();
  check(
    "giving it says it holds nobody back",
    said.includes(
      "have the Read role here. It holds nobody back: every member of harbor can write to it.",
    ),
    said.slice(0, 500),
  );
  const row = async (who: string): Promise<string> =>
    (
      await page
        .locator(".pja-row")
        .filter({
          has: page.getByRole("link", { name: who, exact: true }),
        })
        .innerText()
    ).replaceAll(/\s+/g, " ");
  const more = "every member of harbor can write to it";
  for (const [who, told] of [
    ["ines", true],
    ["noor", false],
    ["gauge", true],
  ] as const)
    check(
      `${who}'s row ${told ? "says" : "doesn't say"} so`,
      (await row(who)).includes(more) === told,
      await row(who),
    );
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const tallest = await page.evaluate<number>(
        "Math.max(...[...document.querySelectorAll('.pja-row')].map((r) => r.getBoundingClientRect().height))",
      );
      check(
        `rows are as tall as what they hold, ${String(width)}`,
        tallest < 180,
        tallest,
      );
      await shot(`access-${String(width)}-${colorScheme}`, true);
    }
  }
}
