// Notifications, signed in as mara on the seeded team (scripts/look.ts --walk): a review asked for in a
// repository that's since archived moves to the information list, and a fork's run that waits for approval is
// opened from its button, approved, and gone from the list. Made-up people and repositories only.
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

/** How long a notification may take to arrive or leave: queues carry it. */
const WITHIN_MS = 90_000;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const send = async <T>(
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return (text === "" ? null : JSON.parse(text)) as T;
  };
  const V3 = "/api/v3";
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        const wide = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const row = (title: string) =>
    page.locator(".nt-main .nt-row").filter({ hasText: title });
  const ready = (title: string) =>
    page.locator(".nt-ready .nt-row").filter({ hasText: title });
  /** Opens Notifications until `holds`, or the time is up. */
  const until = async (
    what: string,
    holds: () => Promise<boolean>,
  ): Promise<void> => {
    const from = Date.now();
    let ok = false;
    while (!ok && Date.now() - from < WITHIN_MS) {
      await page.goto(`${base}/notifications`);
      ok = await holds();
      if (!ok) await new Promise((d) => setTimeout(d, 2000));
    }
    check(what, ok, `${String(Date.now() - from)} ms`);
  };

  await send("POST", "/api/principals", seed.token, {
    name: "ines",
    kind: "user",
    token: false,
  });
  const link = await send<{ url: string }>(
    "POST",
    "/api/admin/signin/links",
    seed.session,
    { login: "ines" },
  );
  const ines = (await signInByLink(base, link.url, "ines", "ines")).token;
  await send("PUT", "/api/admin/orgs/harbor/members/ines", seed.token, {
    role: "member",
  });
  await send("POST", `${V3}/orgs/harbor/repos`, seed.token, {
    name: "old-quay",
    private: true,
    auto_init: true,
  });
  for (const [team, repo, permission] of [
    ["quay", "old-quay", "push"],
    ["visitors", "host", "pull"],
  ] as const) {
    await send("POST", `${V3}/orgs/harbor/teams`, seed.token, { name: team });
    await send(
      "PUT",
      `${V3}/orgs/harbor/teams/${team}/memberships/ines`,
      seed.token,
      { role: "member" },
    );
    await send(
      "PUT",
      `${V3}/orgs/harbor/teams/${team}/repos/harbor/${repo}`,
      seed.token,
      { permission },
    );
  }
  /** A branch of `repo` with one file on it. */
  const branch = async (
    repo: string,
    name: string,
    path: string,
    text: string,
  ): Promise<void> => {
    const from = Date.now();
    let sha: string | undefined;
    while (sha === undefined) {
      sha = await send<{ object: { sha: string } }>(
        "GET",
        `${V3}/repos/${repo}/git/ref/heads/main`,
        ines,
      ).then(
        (r) => r.object.sha,
        (e: unknown) => {
          if (Date.now() - from > WITHIN_MS) throw e;
          return undefined;
        },
      );
      if (sha === undefined) await new Promise((d) => setTimeout(d, 1000));
    }
    await send("POST", `${V3}/repos/${repo}/git/refs`, ines, {
      ref: `refs/heads/${name}`,
      sha,
    });
    await send("PUT", `${V3}/repos/${repo}/contents/${path}`, ines, {
      message: `Add ${path}`,
      branch: name,
      content: Buffer.from(text).toString("base64"),
    });
  };

  // A review asked of mara, then its repository archived.
  const old = "Measure the old quay again";
  await branch("harbor/old-quay", "measure", "QUAY.md", "42 meters.\n");
  const review = await send<{ number: number }>(
    "POST",
    `${V3}/repos/harbor/old-quay/pulls`,
    ines,
    { title: old, head: "measure", base: "main" },
  );
  await send(
    "POST",
    `${V3}/repos/harbor/old-quay/pulls/${String(review.number)}/requested_reviewers`,
    ines,
    { reviewers: ["mara"] },
  );
  await until(
    "before: the review is ready for mara",
    async () => (await ready(old).count()) === 1,
  );
  check(
    "before: with a Review button",
    (await ready(old)
      .getByRole("link", { name: /^Review:/ })
      .count()) === 1,
  );
  await send("PATCH", `${V3}/repos/harbor/old-quay`, seed.token, {
    archived: true,
  });
  await until(
    "archived: it's no longer ready, and still on the page",
    async () =>
      (await ready(old).count()) === 0 && (await row(old).count()) === 1,
  );
  const moved = await row(old).innerText();
  check("archived: it says so", moved.includes("Repository archived"), moved);
  check(
    "archived: no button to review",
    (await row(old)
      .getByRole("link", { name: /^Review:/ })
      .count()) === 0,
  );

  // A pull request from ines's fork, whose run waits.
  const asks = "Say when the harbor opens";
  const fork = (
    await send<{ full_name: string }>(
      "POST",
      `${V3}/repos/harbor/host/forks`,
      ines,
      { name: "host-fork" },
    )
  ).full_name;
  await branch(
    fork,
    "hours",
    ".github/workflows/hours.yml",
    "name: Hours\non: pull_request\njobs:\n  hours:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n",
  );
  const pull = await send<{ number: number }>(
    "POST",
    `${V3}/repos/harbor/host/pulls`,
    ines,
    {
      title: asks,
      head: `${fork.split("/")[0] ?? ""}:hours`,
      head_repo: fork,
      base: "main",
    },
  );
  await until(
    "the waiting run is ready for mara",
    async () => (await ready(asks).count()) === 1,
  );
  const line = await ready(asks).innerText();
  check(
    "it says who has a run waiting",
    /ines\s+has a run waiting for your approval on/.test(line),
    line,
  );
  await four("notifications");

  const button = ready(asks).getByRole("link", {
    name: `Open #${String(pull.number)}: ${asks}`,
  });
  await button.click();
  await page.waitForURL(
    new RegExp(`/harbor/host/pull/${String(pull.number)}$`),
  );
  const approve = page.getByRole("button", { name: "Approve and run" });
  check(
    "its button opens the pull request, where it's approved",
    (await approve.count()) > 0,
    page.url(),
  );
  await four("pull-request");
  await approve.first().click();
  await page.waitForURL(/done=/);
  check(
    "approved",
    page.url().includes("Approved"),
    decodeURIComponent(page.url()),
  );
  await four("approved");
  await until(
    "once approved, the line is gone",
    async () => (await ready(asks).count()) === 0,
  );
  await four("notifications-after");
}
