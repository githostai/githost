// Home for somebody who works with people and has no agents (githost#388): ines, new to a running githost, from
// nothing, to an invitation, to her own pull request with a review on it. Only made-up people and organizations.
//
//   node scripts/look.ts --walk scripts/walk-home-people.ts
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check, context } = w;
  const must = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> => {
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
    return text.startsWith("{")
      ? (JSON.parse(text) as Record<string, unknown>)
      : {};
  };
  const home = async (): Promise<string> => {
    await page.goto(`${base}/`);
    return (await page.locator("main").first().innerText())
      .replace(/\s+/g, " ")
      .replaceAll("’", "'");
  };
  /** Home once it says `want`, 30 seconds at most: what's written reaches the lists a moment later. */
  const says = async (what: string, want: RegExp): Promise<string> => {
    const until = Date.now() + 30_000;
    let saw = await home();
    while (!want.test(saw) && Date.now() < until) {
      await page.waitForTimeout(1_000);
      saw = await home();
    }
    check(what, want.test(saw), saw.slice(0, 900));
    return saw;
  };
  const shots = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const)
      for (const width of [1440, 390]) {
        await page.emulateMedia({ colorScheme });
        await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1440, height: 900 });
  };

  await must("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await must("POST", "/api/admin/signin/links", seed.session, {
    login: "ines",
  });
  const ines = await signInByLink(base, String(link["url"]), "ines", "ines");
  await context.addCookies([
    { name: "githost_session", value: ines.session, url: base },
  ]);

  await says("with nothing at all, the steps to get started", /Get started/);

  // Asked to join, before she's in anything.
  await must("PUT", "/api/v3/orgs/harbor/memberships/ines", seed.token, {
    role: "member",
  });
  const asked = await says(
    "the invitation is the first thing on Home",
    /Waiting for you.*harbor/,
  );
  check(
    "and it says something waits for her",
    asked.includes("Something's waiting for you."),
    asked.slice(0, 300),
  );
  await shots("invited");

  // In, with a repository of the organization's she can write to, and nothing asked of her.
  await must("PATCH", "/api/v3/user/memberships/orgs/harbor", ines.token, {
    state: "active",
  });
  await must("POST", "/api/v3/orgs/harbor/repos", seed.token, {
    name: "tides",
    description: "When the harbor floods, and how high",
    private: true,
    auto_init: true,
  });
  await must(
    "PUT",
    "/api/v3/repos/harbor/tides/collaborators/ines",
    seed.token,
    { permission: "write" },
  );
  await says("her repositories are there", /Your repositories.*harbor\/tides/);
  await says("and the invitation is gone", /^(?!.*Invitation to join)/);
  await shots("joined");

  // Her own pull request: whose move it is, before and after a review.
  const repo = "/api/v3/repos/harbor/tides";
  const main = await must("GET", `${repo}/git/ref/heads/main`, ines.token);
  await must("POST", `${repo}/git/refs`, ines.token, {
    ref: "refs/heads/spring-tides",
    sha: (main["object"] as { sha: string }).sha,
  });
  await must("PUT", `${repo}/contents/spring.md`, ines.token, {
    message: "Add the spring tides",
    content: Buffer.from("# Spring tides\n").toString("base64"),
    branch: "spring-tides",
  });
  const pull = await must("POST", `${repo}/pulls`, ines.token, {
    title: "Add the spring tides",
    head: "spring-tides",
    base: "main",
  });
  const open = await says(
    "her pull request is there, and whose move it is",
    /Your pull requests .*Add the spring tides (Waiting for|Ready)/,
  );
  check(
    "an agent is an offer after her own work",
    open.indexOf("Start an agent") > open.indexOf("Add the spring tides"),
    open.slice(0, 900),
  );
  check(
    "and nothing on it is about agents she hasn't",
    !/No agents at work|What your agents say|What comes first|Spend/.test(open),
    open.slice(0, 900),
  );
  await shots("opened");
  await must(
    "POST",
    `${repo}/pulls/${String(pull["number"])}/reviews`,
    seed.token,
    { event: "REQUEST_CHANGES", body: "Which year are these for?" },
  );
  const back = await says(
    "changes requested: it's hers to answer",
    /Waiting for you.*mara waiting .*Asked for changes on your pull request Add the spring tides/,
  );
  check(
    "and Home says so first",
    back.includes("Something's waiting for you."),
    back.slice(0, 300),
  );
  check(
    "and it's said once",
    back.split("Add the spring tides").length === 3,
    back.slice(0, 900),
  );
  await shots("changes");

  await must(
    "POST",
    `${repo}/pulls/${String(pull["number"])}/reviews`,
    seed.token,
    { event: "APPROVE" },
  );
  await says(
    "approved: it's hers to merge",
    /Something's waiting for you\. Waiting for you.*mara waiting .*Approved your pull request Add the spring tides/,
  );
  await shots("approved");
}
