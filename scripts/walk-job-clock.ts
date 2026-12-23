// A running job's page while somebody watches it (githost#388): "Running for" counts each second, and when the job
// ends the top of the page says so with nothing reloaded, as the log below it does.
//
//   node scripts/look.ts --walk scripts/walk-job-clock.ts
import type { Walk } from "./look.ts";

const REPO = "harbor/job-clock";
const WORKFLOW = `on: workflow_dispatch
jobs:
  measure:
    runs-on: ubuntu-latest
    steps:
      - name: Read the gauge
        run: for i in $(seq 40); do echo reading $i; sleep 1; done
`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const call = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(`${base}/api/v3${path}`, {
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
    return (text === "" ? {} : JSON.parse(text)) as T;
  };
  await call("POST", "/orgs/harbor/repos", {
    name: "job-clock",
    private: true,
  });
  await call("PUT", `/repos/${REPO}/contents/.github/workflows/measure.yml`, {
    message: "Measure by hand",
    content: Buffer.from(WORKFLOW).toString("base64"),
  });
  await call(
    "POST",
    `/repos/${REPO}/actions/workflows/measure.yml/dispatches`,
    {
      ref: "main",
    },
  );
  let job: number | undefined;
  for (let i = 0; i < 20 && job === undefined; i++) {
    const { workflow_runs: runs } = await call<{
      workflow_runs: { id: number }[];
    }>("GET", `/repos/${REPO}/actions/runs`);
    if (runs[0] !== undefined)
      job = (
        await call<{ jobs: { id: number }[] }>(
          "GET",
          `/repos/${REPO}/actions/runs/${String(runs[0].id)}/jobs`,
        )
      ).jobs[0]?.id;
    if (job === undefined) await page.waitForTimeout(500);
  }
  if (job === undefined) throw new Error("the run has no job");

  const at = `${base}/${REPO}/actions/jobs/${String(job)}`;
  let reads = 0;
  page.on("request", (r) => {
    if (r.url() === at) reads += 1;
  });
  const everywhere = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    }
  };

  await page.goto(at);
  await page.evaluate("window.stayed = true");
  const top = page.locator('[data-live-part="job"]');
  const clock = top.locator('time[data-f="running"]');
  await clock.waitFor();
  const before = reads;
  const seconds = async (): Promise<number> =>
    Number.parseInt((await clock.textContent()) ?? "", 10);
  const first = await seconds();
  await page.waitForTimeout(5_000);
  const later = await seconds();
  check(
    "running, its clock counts each second",
    later - first >= 4 && later - first <= 7,
    `${String(first)} s, then ${String(later)} s`,
  );
  check(
    "it isn't read again while it runs",
    reads === before && before <= 2,
    `${String(before)} reads, then ${String(reads)}`,
  );
  await everywhere("running");

  await top.getByText("Took").waitFor({ timeout: 90_000 });
  // Past its log being stored, which the page is read for once more.
  await top.getByText("View the raw log").waitFor();
  await page.waitForTimeout(6_000);
  check(
    "ended, its clock is gone and the top says how it went",
    (await clock.count()) === 0 &&
      (await top.getByText("success", { exact: true }).count()) > 0,
    await top.innerText(),
  );
  check(
    "it's read at most twice as it ends",
    reads - before >= 1 && reads - before <= 2,
    `${String(reads - before)} reads`,
  );
  check(
    "the log it was following stays, and nothing was reloaded",
    (await page.locator(".job-log").getByText("Read the gauge").count()) > 0 &&
      (await page.evaluate<boolean>("window.stayed === true")),
  );
  await everywhere("ended");
}
