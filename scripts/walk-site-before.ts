// Before a merge, a pull request leads to the site with its changes, where its host or a workflow put the newest commit
// online (githost#1110): who reported it, which site opens, and never an older commit's. The open page follows by itself.
//
//   SEED_MORNING=1 SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-site-before.ts
//
// It runs a workflow. Inside another sandbox, as an agent's session is, the runner's own can't start and it refuses jobs:
// add GITHOST_RUNNER_ALLOW_UNISOLATED=1 there, since the only workflow run is the one below.
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 15;
const AGENT = "tide-tables";
const WORKFLOW = `on: pull_request
permissions:
  contents: read
jobs:
  preview:
    runs-on: ubuntu-latest
    environment:
      name: preview-wf-\${{ github.event.number }}
      url: \${{ steps.deploy.outputs.url }}
    steps:
      - id: deploy
        run: echo "url=https://wf.tides.example/" >> "$GITHUB_OUTPUT"
`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const token = await sessionToken(team, AGENT);
  const api = async <T>(
    path: string,
    body?: unknown,
    as = token,
    method = body === undefined ? "GET" : "POST",
  ): Promise<T> => {
    const r = await fetch(`${base}/api/v3/repos/harbor/host/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${as}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${path}: ${String(r.status)} ${text}`);
    return JSON.parse(text) as T;
  };
  const opened = await tool(team, token, "open_pull_request", {
    repo: "harbor/host",
    head: "agents/tide-tables",
    base: "main",
    title: "The tide table reads in the harbor's own zone",
    body: "High water is said in the harbor's time, wherever it's read.",
    reviewers: ["mara"],
  });
  const n = String(opened["number"]);
  const headNow = async (): Promise<string> =>
    (await api<{ head: { sha: string } }>(`pulls/${n}`)).head.sha;
  const deploy = async (
    ref: string,
    environment: string,
    as = token,
  ): Promise<number> =>
    (
      await api<{ id: number }>(
        "deployments",
        { ref, environment, required_contexts: [], auto_merge: false },
        as,
      )
    ).id;
  const stands = (
    id: number,
    state: string,
    url = `https://pr-${n}.tides.example/today`,
    as = token,
  ): Promise<unknown> =>
    api(
      `deployments/${String(id)}/statuses`,
      { state, environment_url: url, log_url: `${base}/harbor/host/actions` },
      as,
    );

  const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
  const site = page.locator(".site");
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await site.first().scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };
  const hears = async (name: string, words: string): Promise<void> => {
    const came = await page
      .locator(".site li", { hasText: words })
      .first()
      .waitFor({ timeout: 90_000 })
      .then(
        () => true,
        () => false,
      );
    check(
      `${name}: the open page says so by itself`,
      came,
      (await site.count()) === 0 ? "" : flat(await site.innerText()),
    );
    await four(name);
  };

  await page.goto(`${base}/harbor/host/pull/${n}`);
  await page.locator("#merge").waitFor();
  check("with nothing reported, it says nothing", (await site.count()) === 0);

  const first = await headNow();
  const preview = await deploy(first, `preview-${n}`);
  await stands(preview, "in_progress");
  await hears("going", `being deployed to preview-${n}.`);
  await stands(preview, "failure");
  await hears("failed", `couldn't be deployed to preview-${n}.`);
  const second = await deploy(first, `preview-${n}`);
  await stands(second, "success");
  await hears("online", `Open pr-${n}.tides.example`);
  const link = site.getByRole("link", { name: "Open" });
  check(
    "it opens the address, and gives the site nothing of where it was pressed",
    (await link.getAttribute("href")) ===
      `https://pr-${n}.tides.example/today` &&
      /noopener noreferrer/.test((await link.getAttribute("rel")) ?? ""),
  );
  const says = flat(await site.innerText());
  check(
    "the agent that did the work reported it, and it says so",
    /Reported by .*tide-tables.*, whose work this is,/.test(says) &&
      says.includes(`for the newest changes, ${first.slice(0, 8)}`),
    says,
  );

  // Somebody else's word, for another place, and at another site than its address begins with.
  const book = await deploy(first, "storybook", seed.token);
  await stands(book, "success", "https://githost.ai@book.example/", seed.token);
  await hears("two-places", "Open book.example");

  // A push: the link goes, on the open page too, until the new commit is online.
  await api(
    "contents/tides-next.md",
    {
      message: "Say the harbor's zone beside each time",
      branch: "agents/tide-tables",
      content: Buffer.from("Next.\n").toString("base64"),
    },
    token,
    "PUT",
  );
  await hears("pushed", "The newest changes aren't online yet.");
  check(
    "and nothing leads to the older commit's site",
    (await site.getByRole("link", { name: "Open" }).count()) === 0,
  );
  const third = await deploy(await headNow(), `preview-${n}`);
  await stands(third, "success");
  await hears("online-again", `Open pr-${n}.tides.example`);
  await stands(third, "inactive");
  await hears("over", "aren't what's there now.");

  // A real workflow, whose run mara set going and then ran again: the address is still the workflow's word, not hers.
  await api(
    "contents/.github/workflows/preview.yml",
    {
      message: "Put each pull request online",
      branch: "agents/tide-tables",
      content: Buffer.from(WORKFLOW).toString("base64"),
    },
    seed.token,
    "PUT",
  );
  await page.goto(`${base}/harbor/host/pull/${n}`);
  await hears("by-a-workflow", "Open wf.tides.example");
  const byWorkflow = async (name: string): Promise<void> => {
    const line = flat(
      await page
        .locator(".site li", { hasText: "wf.tides.example" })
        .innerText(),
    );
    check(
      `${name}, it's the workflow's word and nobody's name`,
      line.includes("Reported by this pull request's workflow"),
      line,
    );
  };
  await byWorkflow("run once");
  const head = await headNow();
  const { workflow_runs: runs } = await api<{
    workflow_runs: { id: number; path: string; run_attempt: number }[];
  }>(`actions/runs?head_sha=${head}`, undefined, seed.token);
  const run = runs.find((r) => r.path.includes("preview.yml"));
  if (run === undefined) throw new Error("the workflow has no run");
  const again = await fetch(
    `${base}/api/v3/repos/harbor/host/actions/runs/${String(run.id)}/rerun`,
    { method: "POST", headers: { authorization: `Bearer ${seed.token}` } },
  );
  check("mara runs it again", again.status === 201, String(again.status));
  for (let i = 0; i < 60; i++) {
    const now = await api<{ run_attempt: number; status: string }>(
      `actions/runs/${String(run.id)}`,
      undefined,
      seed.token,
    );
    if (now.run_attempt === 2 && now.status === "completed") break;
    await page.waitForTimeout(1_000);
  }
  await page.goto(`${base}/harbor/host/pull/${n}`);
  await page
    .locator(".site li", { hasText: "Open wf.tides.example" })
    .waitFor();
  await byWorkflow("run again by mara");
  await four("run-again");
}
