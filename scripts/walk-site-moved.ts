// What becomes of a website whose repository came from GitHub (githost#1115): the common ways one is put online there,
// each merged here, with a small server standing in for the host. It prints what each run and each merged page says.
//
//   GITHOST_RUNNER_ALLOW_UNISOLATED=1 SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-site-moved.ts
//
// The workflows run are the ones below (walk-site-before.ts says why the runner's own sandbox may need turning off).
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Walk } from "./look.ts";

export const minutes = 15;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
  // The host: it takes a deploy with its key, and refuses one without, as real ones do.
  const deploys: string[] = [];
  const host = createServer((req, res) => {
    const ok = req.headers.authorization === "Bearer right";
    deploys.push(`${req.url ?? ""} ${ok ? "taken" : "refused"}`);
    res.writeHead(ok ? 200 : 401).end(ok ? "deployed" : "Authentication error");
  });
  await new Promise<void>((r) => host.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${String((host.address() as AddressInfo).port)}`;

  const call = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(`${base}/api/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${path}: ${String(r.status)} ${text}`);
    return (text === "" ? undefined : JSON.parse(text)) as T;
  };
  const head = `on:\n  push:\n    branches: [main]\npermissions:\n  contents: write\njobs:\n  site:\n    runs-on: ubuntu-latest\n`;
  const setups: Record<string, Record<string, string>> = {
    // Its secret stayed on GitHub.
    "by-workflow": {
      ".github/workflows/deploy.yml": `${head}    steps:\n      - run: 'curl -fsS -X POST -H "Authorization: Bearer $HOST_TOKEN" ${at}/by-workflow'\n        env:\n          HOST_TOKEN: \${{ secrets.HOST_TOKEN }}\n`,
    },
    // The same, in an environment, as hosts' guides have it.
    "by-environment": {
      ".github/workflows/deploy.yml": `${head}    environment:\n      name: production\n      url: https://www.tides.example/\n    steps:\n      - run: 'curl -fsS -X POST -H "Authorization: Bearer $HOST_TOKEN" ${at}/by-environment'\n        env:\n          HOST_TOKEN: \${{ secrets.HOST_TOKEN }}\n`,
    },
    // GitHub's own way to Pages.
    "pages-action": {
      ".github/workflows/pages.yml": `on:\n  push:\n    branches: [main]\npermissions:\n  contents: read\n  pages: write\n  id-token: write\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    environment:\n      name: github-pages\n      url: \${{ steps.deployment.outputs.page_url }}\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/configure-pages@v5\n      - uses: actions/upload-pages-artifact@v3\n        with:\n          path: .\n      - id: deployment\n        uses: actions/deploy-pages@v4\n`,
    },
    // A branch that GitHub serves.
    "pages-branch": {
      ".github/workflows/pages.yml": `${head}    steps:\n      - uses: actions/checkout@v4\n      - run: |\n          git config user.name site && git config user.email site@example.com\n          git checkout --orphan gh-pages && git add -A && git commit -qm "Build" && git push -f origin gh-pages\n`,
    },
    // A host's own app watches GitHub.
    "by-app": { "vercel.json": "{}\n" },
  };
  for (const [name, files] of Object.entries(setups)) {
    const repo = `mara/${name}`;
    await call("POST", "v3/user/repos", { name, auto_init: true });
    const put = (
      path: string,
      text: string,
      branch: string,
    ): Promise<unknown> =>
      call("PUT", `v3/repos/${repo}/contents/${path}`, {
        message: `Add ${path}`,
        branch,
        content: Buffer.from(text).toString("base64"),
      });
    for (const [path, text] of Object.entries(files))
      await put(path, text, "main");
    await put("index.html", "<h1>Tides</h1>\n", "main");
    const { object } = await call<{ object: { sha: string } }>(
      "GET",
      `v3/repos/${repo}/git/ref/heads/main`,
    );
    await call("POST", `v3/repos/${repo}/git/refs`, {
      ref: "refs/heads/hours",
      sha: object.sha,
    });
    await put("hours.html", "<h1>Open 9 to 5</h1>\n", "hours");
    const { number } = await call<{ number: number }>(
      "POST",
      `v3/repos/${repo}/pulls`,
      { title: "The new opening hours", head: "hours", base: "main" },
    );
    await page.goto(`${base}/${repo}/pull/${String(number)}`);
    await shot(`${name}-before`);
    const { sha } = await call<{ sha: string }>(
      "PUT",
      `v3/repos/${repo}/pulls/${String(number)}/merge`,
      {},
    );
    let runs: { id: number; status: string; conclusion: string | null }[] = [];
    for (let i = 0; i < 120; i++) {
      runs = (
        await call<{ workflow_runs: typeof runs }>(
          "GET",
          `v3/repos/${repo}/actions/runs?head_sha=${sha}`,
        )
      ).workflow_runs;
      if (
        name === "by-app"
          ? i > 3
          : runs.length > 0 && runs.every((r) => r.status === "completed")
      )
        break;
      await page.waitForTimeout(1_000);
    }
    await page.goto(`${base}/${repo}/pull/${String(number)}`);
    await page.waitForTimeout(1_500);
    const says = flat(await page.locator("main").innerText());
    await shot(`${name}-merged`, true);
    const jobs = await Promise.all(
      runs.map((r) =>
        call<{ jobs: { steps?: { name: string; conclusion: string }[] }[] }>(
          "GET",
          `v3/repos/${repo}/actions/runs/${String(r.id)}/jobs`,
        ),
      ),
    );
    console.log(
      `MOVED ${name}: ${JSON.stringify(runs.map((r) => r.conclusion))} ${JSON.stringify(jobs.flatMap((j) => j.jobs.flatMap((x) => (x.steps ?? []).filter((s) => s.conclusion === "failure").map((s) => s.name))))}\n  ${says.slice(0, 1800)}`,
    );
  }
  console.log("HOST", JSON.stringify(deploys));
  // Each build that failed is told a little after it ends.
  const failed = page.locator("main li, main article", {
    hasText: "A build of yours failed",
  });
  for (let i = 0; i < 30; i++) {
    await page.goto(`${base}/notifications`);
    if ((await failed.count()) >= 3) break;
    await page.waitForTimeout(2_000);
  }
  check(
    "whoever merged is told of each build that failed",
    (await failed.count()) >= 3,
  );
  await shot("notifications", true);
  console.log(
    "TOLD",
    flat(await page.locator("main").innerText()).slice(0, 2500),
  );

  // A mirror whose key was taken back: whoever set it up hears, and the notice leads to its page.
  const repo = "mara/by-app";
  await call("PATCH", `v3/repos/${repo}`, { private: false });
  const key = `repos/${repo}/keys/MIRROR_TOKEN`;
  await call("PUT", key, {
    value: "made-up-" + "m".repeat(32),
    where: {
      hosts: ["git.tides.example.org"],
      headers: [{ header: "authorization", how: "basic" }],
      calls: null,
    },
  });
  await call("PUT", `${key}/mirror`, {});
  await call("PUT", `repos/${repo}/mirror`, {
    remote: "git.tides.example.org/mara/site",
    key: "MIRROR_TOKEN",
  });
  await call("DELETE", `${key}/mirror`);
  await call("POST", `repos/${repo}/mirror/push`);
  const line = page.locator("main li, main article", {
    hasText: "aren't reaching git.tides.example.org/mara/site",
  });
  let told = false;
  for (let i = 0; i < 30 && !told; i++) {
    await page.goto(`${base}/notifications`);
    told = (await line.count()) > 0;
    if (!told) await page.waitForTimeout(2_000);
  }
  check("whoever set the mirror up is told that it stopped", told);
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await shot(`mirror-told-${String(width)}-${colorScheme}`);
    }
  await page.setViewportSize({ width: 1440, height: 844 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.getByRole("link", { name: "See the mirror" }).first().click();
  await page.waitForURL(/settings\/mirror/);
  await shot("mirror-page", true);
  console.log("MIRROR", flat(await page.locator("main").innerText()));
  host.close();
}
