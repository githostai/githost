// `node scripts/look.ts --walk scripts/walk-workflow-off.ts`: somebody who finds a workflow they don't trust turns it
// off from its page, sees that it's off and by whom, and turns it back on (githost#990).
import type { Walk } from "./look.ts";

const REPO = "mara/walk-tide-log";
const FILES: readonly (readonly [string, string])[] = [
  [
    ".github/workflows/mirror-copy.yml",
    "name: Mirror a copy\non: [push, workflow_dispatch]\njobs:\n  copy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo copied\n",
  ],
  [
    ".github/workflows/shared-lint.yml",
    "name: Shared lint\non: [workflow_call]\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo linted\n",
  ],
];

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(30_000);
  const main = page.locator("main");
  const send = async (method: string, path: string, body: unknown) => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    check(`${method} ${path}`, r.ok, r.status);
  };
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
    check(what, re.test(t), t.slice(0, 1500));
  };

  await send("POST", "/user/repos", {
    name: REPO.split("/")[1],
    private: true,
    auto_init: true,
  });
  for (const [path, text] of FILES)
    await send("PUT", `/repos/${REPO}/contents/${path}`, {
      message: `Add ${path.split("/").pop() ?? path}`,
      content: Buffer.from(text).toString("base64"),
    });
  // Its workflows are listed once the push has been read.
  const link = main.getByRole("link", { name: /Mirror a copy/ }).first();
  for (let i = 0; i < 20; i++) {
    await page.goto(`${base}/${REPO}/actions`);
    if ((await link.count()) > 0) break;
    await page.waitForTimeout(1000);
  }

  await page.goto(`${base}/${REPO}/settings/actions`);
  await main.getByRole("link", { name: "Actions", exact: true }).last().click();
  await page.waitForURL(/\/walk-tide-log\/actions$/);
  await link.click();
  await page.waitForURL(/[?&]workflow=/);
  await four("on");
  await main.getByRole("button", { name: "Turn off" }).click();
  await page.waitForURL(/[?&]done=/);
  await says(
    "it says it's off, and by whom",
    /Mirror a copy is off\..*This workflow is off, on every branch\. Turned off by mara.*A run that had already started carries on until somebody cancels it: see those in progress and queued/,
  );
  check(
    "nothing offers to run it",
    (await main.getByText("Run workflow").count()) === 0,
  );
  await four("off");
  await page.goto(`${base}/${REPO}/actions`);
  await says("the list marks it", /Mirror a copy Off/);
  await four("list");
  await link.click();
  await page.waitForURL(/[?&]workflow=/);
  await main.getByRole("button", { name: "Turn on" }).click();
  await page.waitForURL(/[?&]done=/);
  await says("and it's on again", /Mirror a copy is on again\./);
  check(
    "with its button to run it",
    (await main.getByText("Run workflow").count()) > 0,
  );

  // One that other workflows call goes on running for them.
  await page.goto(`${base}/${REPO}/actions?workflow=shared-lint.yml`);
  await main.getByRole("button", { name: "Turn off" }).click();
  await page.waitForURL(/[?&]done=/);
  await says(
    "one others call says they still run it",
    /This workflow is off, on every branch\. Turned off by mara.*Another workflow that calls it still runs it: turn that one off too\./,
  );
  await four("called");

  await page.goto(`${base}/settings/security-log`);
  await says(
    "the log has all three",
    /turned off the workflow shared-lint\.yml on mara\/walk-tide-log.*turned the workflow mirror-copy\.yml on mara\/walk-tide-log back on.*turned off the workflow mirror-copy\.yml on mara\/walk-tide-log/,
  );
  await four("log");
  await main
    .getByRole("link", { name: "Workflow", exact: true })
    .first()
    .click();
  await page.waitForURL(/\/actions\?workflow=shared-lint\.yml$/);
  await says("an entry leads to its workflow's page", /This workflow is off/);
}
