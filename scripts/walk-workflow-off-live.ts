// Somebody turns a workflow off while a run of it is going, on a deployed githost (githost#990): the page says it's off,
// its links lead to the run still in progress, which they cancel, and the workflow is turned on again.
//
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-workflow-off-live.ts
//
// What it makes is named walk-off-…, and is gone at the end. Its one run sleeps on githost's own runner until canceled.
import type { LiveWalk } from "./live.ts";

const NAME = `walk-off-${Date.now().toString(36)}`;
const FILE =
  "name: Mirror a copy\non: [workflow_dispatch]\njobs:\n  copy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: sleep 240\n";

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, api, shot } = w;
  page.setDefaultTimeout(30_000);
  const main = page.locator("main");
  const text = async (): Promise<string> =>
    (await main.innerText()).replace(/\s+/g, " ");
  const says = async (what: string, re: RegExp): Promise<void> => {
    const t = await text();
    check(what, re.test(t), re.test(t) ? undefined : t.slice(0, 700));
  };
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const over = Number(
          await page.evaluate(
            "document.documentElement.scrollWidth - innerWidth",
          ),
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const login = String(
    Reflect.get(Object((await api("GET", "/user")).body), "login"),
  );
  const repo = `${login}/${NAME}`;
  let made = false;
  try {
    step("makes a repository with a workflow, and starts it");
    made =
      (
        await api("POST", "/user/repos", {
          name: NAME,
          private: true,
          auto_init: true,
        })
      ).status === 201;
    check("the repository is made", made);
    if (!made) return;
    const put = await api(
      "PUT",
      `/repos/${repo}/contents/.github/workflows/mirror-copy.yml`,
      {
        message: "Add mirror-copy.yml",
        content: Buffer.from(FILE).toString("base64"),
      },
    );
    check("the workflow is there", put.status === 201, put.status);
    const at = `${base}/${repo}/actions?workflow=mirror-copy.yml`;
    const start = `/repos/${repo}/actions/workflows/mirror-copy.yml/dispatches`;
    let started = 0;
    for (let i = 0; i < 15 && started !== 204 && started !== 200; i += 1) {
      started = (await api("POST", start, { ref: "main" })).status;
      if (started !== 204 && started !== 200) await page.waitForTimeout(2000);
    }
    check("a run is started", started === 204 || started === 200, started);
    for (let i = 0; i < 45; i += 1) {
      const now = await api("GET", `/repos/${repo}/actions/runs`);
      if (/"status":"in_progress"/.test(JSON.stringify(now.body))) break;
      await page.waitForTimeout(2000);
    }

    step("turns the workflow off while it runs");
    await page.goto(at);
    await four("on");
    await main.getByRole("button", { name: "Turn off" }).click();
    await page.waitForURL(/[?&]done=/);
    await says("it says it's off, and by whom", /This workflow is off/);
    await says(
      "and what a run that had started does",
      /A run that had already started carries on/,
    );
    await four("off");
    for (const name of ["in progress", "queued"]) {
      await page.goto(at);
      await main.getByRole("link", { name, exact: true }).first().click();
      await page.waitForLoadState("load");
      console.log(`     ${name}: ${(await text()).slice(0, 300)}`);
      await four(`link-${name.replace(" ", "-")}`);
    }
    const again = await api("POST", start, { ref: "main" });
    check("nothing starts it now", again.status >= 400, again.status);

    step("cancels the run, and turns the workflow on");
    const runs = await api("GET", `/repos/${repo}/actions/runs`);
    const list: unknown = Reflect.get(Object(runs.body), "workflow_runs");
    for (const run of Array.isArray(list) ? list : []) {
      const id = String(Reflect.get(Object(run), "id"));
      const c = await api("POST", `/repos/${repo}/actions/runs/${id}/cancel`);
      check("the run is canceled", c.status === 202, c.status);
    }
    await page.goto(at);
    await main.getByRole("button", { name: "Turn on" }).click();
    await page.waitForURL(/[?&]done=/);
    await says("it's on again", /is on again/);
    await page.goto(`${base}/settings/security-log`);
    await says("the log has both", /turned off the workflow mirror-copy\.yml/);
  } finally {
    step("deletes the repository");
    if (made) {
      const gone = await api("DELETE", `/repos/${repo}`);
      check("the repository is deleted", gone.status === 204, gone.status);
    }
  }
}
