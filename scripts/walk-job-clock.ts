// A running job's page while somebody watches it (githost#388): when its log hears that the job has started, and that it
// has ended, the top of the page says so with nothing reloaded, and "Running for" counts each second in between. No
// runner here takes a job, so the queued job's page is githost's own, and what it hears after that is made up here.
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
        run: echo reading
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
  const queued = await (await page.request.get(at)).text();
  let stands: "queued" | "in_progress" | "completed" = "queued";
  let started = 0;
  let reads = 0;
  const facts = (dt: string, dd: string): string =>
    queued.replace(
      /<dt([^>]*)>Running for<\/dt>\s*<dd([^>]*)>[^<]*<\/dd>/,
      `<dt$1>${dt}</dt><dd$2>${dd}</dd>`,
    );
  await page.route(at, async (route) => {
    reads += 1;
    const iso = new Date(started).toISOString();
    await route.fulfill({
      contentType: "text/html",
      body:
        stands === "queued"
          ? queued
          : stands === "in_progress"
            ? facts(
                "Running for",
                `<time datetime="${iso}" data-f="running" data-v="Started">0 s</time>`,
              )
            : facts("Took", "9 s"),
    });
  });
  await page.route(`${at}/live?**`, async (route) => {
    const step = {
      number: 1,
      name: "Read the gauge",
      status: stands,
      conclusion: stands === "completed" ? "success" : null,
      started_at: started === 0 ? null : new Date(started).toISOString(),
      completed_at: stands === "completed" ? new Date().toISOString() : null,
    };
    await route.fulfill({
      json: {
        job: { ...step, id: job, steps: stands === "queued" ? [] : [step] },
        text: stands === "completed" ? "reading\n" : "",
        next: 0,
        progress: stands === "completed" ? "stored" : "live",
        behind: false,
      },
    });
  });

  await page.goto(at);
  await page.evaluate("window.stayed = true");
  const top = page.locator('[data-live-part="job"]');
  const clock = top.locator('time[data-f="running"]');
  await top.getByText("not started").waitFor();
  await page.waitForTimeout(5_000);
  check("waiting, it's read once", reads === 1, `${String(reads)} reads`);
  await shot("queued");

  started = Date.now();
  stands = "in_progress";
  await clock.waitFor();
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
  check("it's read once as it starts", reads === 2, `${String(reads)} reads`);
  await shot("running");

  stands = "completed";
  await top.getByText("Took").waitFor();
  await page.waitForTimeout(4_000);
  check("ended, its clock is gone", (await clock.count()) === 0);
  check("it's read once as it ends", reads === 3, `${String(reads)} reads`);
  check(
    "the log it was following stays, and nothing was reloaded",
    (await page.locator(".job-log").getByText("Read the gauge").count()) > 0 &&
      (await page.evaluate<boolean>("window.stayed === true")),
  );
  await shot("ended");
}
