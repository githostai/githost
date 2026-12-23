// `node scripts/look.ts --walk scripts/walk-approved-running.ts`: an approved pull request whose check is still
// running, or failed where no rule requires it, is never called ready: not at the top of any of its tabs, not in a
// list (githost#388).
import type { Walk } from "./look.ts";

const REPO = "harbor/host";

export default async function walk({ page, base, seed, shot, check }: Walk) {
  const n = seed.pulls["gate"] ?? seed.pulls["main"];
  const api = (method: string, path: string, body?: unknown) =>
    fetch(`${base}/api/v3/repos/${REPO}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const list = (await (
    await api("GET", "/pulls?state=open&per_page=50")
  ).json()) as { number: number; title: string; head: { sha: string } }[];
  const pull =
    list.find((p) => p.number === n) ??
    list.find((p) => p.title.startsWith("The /agents system test"));
  if (pull === undefined)
    throw new Error("no pull request with a running check");
  const approved = await api("POST", `/pulls/${String(pull.number)}/reviews`, {
    event: "APPROVE",
  });
  check("mara approves it", approved.ok, approved.status);

  const see = async (what: string, words: string) => {
    for (const tab of ["", "/commits", "/files"]) {
      await page.goto(`${base}/${REPO}/pull/${String(pull.number)}${tab}`);
      const next = await page.locator(".next-line").innerText();
      check(`${what}${tab}`, next.includes(words), next);
      if (tab === "/commits") await shot(`${what}-commits`);
      if (tab === "") {
        await shot(what);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.emulateMedia({ colorScheme: "dark" });
        await shot(`${what}-phone-dark`);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.emulateMedia({ colorScheme: "light" });
      }
    }
    for (const at of [`/${REPO}/pulls`, "/pulls"]) {
      await page.goto(`${base}${at}`);
      const row = page.locator(".pull-row", {
        hasText: `#${String(pull.number)}`,
      });
      if ((await row.count()) === 0) continue;
      const said = await row.first().innerText();
      check(`${what} in ${at}`, said.includes(words), said);
      await shot(`${what}${at.replaceAll("/", "-")}`);
    }
  };
  await see("running", "its checks haven't finished");
  // A newer report of the same check, by whoever ran it: it failed.
  const failed = await api("POST", "/check-runs", {
    name: "gate",
    head_sha: pull.head.sha,
    status: "completed",
    conclusion: "failure",
  });
  check("the check fails", failed.ok, failed.status);
  await see("failed", "a check didn't succeed");
}
