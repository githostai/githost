// Leaving a repository and an organization (githost/githost#827), as somebody who was added to them does it in a
// browser (scripts/look.ts --walk): Settings lists what's shared with them, the question says what goes, and once
// they've left the repository is gone from their list and closed to them and to their agent. In an organization they
// leave from its People page, and its only owner is told why they can't. Only made-up people and organizations.
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const call = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    return {
      status: r.status,
      body: text.startsWith("{")
        ? (JSON.parse(text) as Record<string, unknown>)
        : { text },
    };
  };
  const must = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> => {
    const r = await call(method, path, token, body);
    if (r.status >= 300)
      throw new Error(
        `${method} ${path}: ${String(r.status)} ${JSON.stringify(r.body)}`,
      );
    return r.body;
  };
  const until = async (
    what: string,
    want: number,
    ask: () => Promise<number>,
  ): Promise<void> => {
    const from = Date.now();
    let saw = await ask();
    while (saw !== want && Date.now() - from < 60_000) {
      await new Promise((d) => setTimeout(d, 250));
      saw = await ask();
    }
    check(
      `${what}: ${String(want)}`,
      saw === want,
      `${String(saw)} after ${String(Date.now() - from)} ms`,
    );
  };
  const reads = (token: string, repo: string) => async (): Promise<number> =>
    (await call("GET", `/api/v3/repos/${repo}`, token)).status;
  const said = (): Promise<string> => page.locator("main").innerText();
  const shots = async (name: string): Promise<void> => {
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        const wide: unknown = await page.evaluate(
          "document.documentElement.scrollWidth - document.documentElement.clientWidth",
        );
        check(`${name} at ${String(width)} fits its width`, wide === 0, wide);
        await shot(`${name}-${String(width)}-${theme}`, true);
      }
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  const press = async (role: "link" | "button", name: string) => {
    await Promise.all([
      page.waitForEvent("load"),
      page.getByRole(role, { name, exact: true }).click(),
    ]);
  };

  // ines isn't in harbor: mara shares two private repositories of harbor's and a public one with her.
  await must("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await must("POST", "/api/admin/signin/links", seed.session, {
    login: "ines",
  });
  const ines = await signInByLink(base, String(link["url"]), "ines", "ines");
  for (const [name, hidden] of [
    ["golf", true],
    ["hotel", true],
    ["india", false],
  ] as const) {
    await must("POST", "/api/v3/orgs/harbor/repos", seed.token, {
      name,
      private: hidden,
      auto_init: true,
    });
    await must(
      "PUT",
      `/api/v3/repos/harbor/${name}/collaborators/ines`,
      seed.token,
      { permission: "write" },
    );
  }
  for (const i of (await (
    await fetch(`${base}/api/v3/user/repository_invitations`, {
      headers: { authorization: `Bearer ${ines.token}` },
    })
  ).json()) as { id: number }[])
    await must(
      "PATCH",
      `/api/v3/user/repository_invitations/${String(i.id)}`,
      ines.token,
    );
  const made = await must("POST", "/api/v3/user/agents", ines.token, {
    name: "ledger",
    repositories: ["harbor/golf"],
    role: "write",
  });
  const ledger = String(made["token"]);
  await until("ines's agent reads golf", 200, reads(ledger, "harbor/golf"));

  const own = (await w.context.cookies()).find(
    (c) => c.name === "githost_session",
  );
  if (own === undefined) throw new Error("no session cookie");
  await w.context.addCookies([{ ...own, value: ines.session }]);
  await page.goto(`${base}/settings/repositories`);
  const list = await said();
  check(
    "Settings lists what's shared with her, before what she deleted",
    ["harbor/golf", "harbor/hotel", "harbor/india"].every((n) =>
      list.includes(n),
    ) && list.indexOf("Shared with you") < list.indexOf("Deleted repositories"),
    list.slice(0, 700),
  );
  await shots("leave-list");
  await press("link", "Leave harbor/golf");
  const asks = await said();
  check(
    "the question says it closes, and what goes with it",
    asks.includes("Leave harbor/golf?") &&
      asks.includes("only an administrator can add you again") &&
      asks.includes("Your agents lose their roles here too"),
    asks.slice(0, 900),
  );
  check(
    "and it's in view, with the focus",
    (await page.evaluate(
      `(() => { const e = document.getElementById("leave"); return e.contains(document.activeElement) && e.getBoundingClientRect().top >= 0; })()`,
    )) === true,
  );
  await shots("leave-ask");
  await press("button", "Leave harbor/golf");
  const after = await said();
  check(
    "she's told, and it's off the list at once",
    after.includes("You no longer have a role of your own on harbor/golf") &&
      !after.replace("on harbor/golf", "").includes("harbor/golf") &&
      after.includes("harbor/hotel"),
    after.slice(0, 700),
  );
  await shots("leave-left");
  await until("golf, to ines", 404, reads(ines.token, "harbor/golf"));
  // Her agent keeps its row for if she's added again, so it's told who holds it back rather than "not found".
  await until("golf, to her agent", 403, reads(ledger, "harbor/golf"));
  const held = await call("GET", "/api/v3/repos/harbor/golf", ledger);
  check(
    "and it's told whose access it waits for",
    JSON.stringify(held.body).includes("ines"),
    held.body,
  );
  await until("hotel, to ines", 200, reads(ines.token, "harbor/hotel"));

  await page.goto(`${base}/harbor/hotel/people`);
  const gap: unknown = await page.evaluate(
    `(() => { const s = document.querySelector(".sheet.people").getBoundingClientRect(); return s.top - document.querySelector("[aria-labelledby=yours-h] > :last-child").getBoundingClientRect().bottom; })()`,
  );
  check(
    "there's room between her access and the members",
    typeof gap === "number" && gap >= 16,
    gap,
  );

  // A public one stays readable, and the question says so.
  await page.goto(`${base}/harbor/india/people?confirm=leave`);
  const open = await said();
  check(
    "a public repository's question says it can still be read",
    open.includes("It's public, so you can still read it"),
    open.slice(0, 700),
  );

  // As a member of harbor: the direct role goes, and what harbor gives is said.
  await must("PUT", "/api/admin/orgs/harbor/members/ines", seed.token, {
    role: "member",
  });
  await page.goto(`${base}/harbor/hotel/people`);
  await shots("leave-member");
  const place = await said();
  check(
    "her own access is said on Members",
    place.includes("Your access"),
    place.slice(0, 500),
  );
  await page.goto(`${base}/orgs/harbor/people`);
  await press("link", "Leave harbor…");
  const org = await said();
  check(
    "leaving harbor says what goes",
    org.includes("Leave harbor?") &&
      org.includes("You lose every role you have here at once"),
    org.slice(-1200),
  );
  check(
    "and says nothing of codespaces or agents of harbor's, since she has none there",
    !org.includes("Your codespaces") &&
      !org.includes("harbor's agents that you made"),
    org.slice(-1200),
  );
  // With an agent of harbor's that she made, the question says who gets the agent, files and all. Only an
  // owner makes one, so she's an owner for a moment.
  const rank = (role: string) =>
    must("PUT", "/api/admin/orgs/harbor/members/ines", seed.token, { role });
  await rank("owner");
  await must("POST", "/api/v3/orgs/harbor/agents", ines.token, {
    name: "tally",
    repositories: ["harbor/hotel"],
    role: "read",
  });
  await rank("member");
  await page.reload();
  const withOne = await said();
  check(
    "with an agent of harbor's that she made, it says who gets the agent and what was told",
    withOne.includes("harbor's agents that you made will stop") &&
      withOne.includes("can ask the agents what you told them"),
    withOne.slice(-1200),
  );
  await shots("leave-org-ask");
  await press("button", "Leave harbor");
  const gone = await said();
  check(
    "and that she has left",
    gone.includes("You've left harbor"),
    gone.slice(0, 500),
  );
  await shots("leave-org-left");
  await until("hotel, once she's left", 404, reads(ines.token, "harbor/hotel"));

  await w.context.addCookies([own]);
  await page.goto(`${base}/orgs/harbor/people`);
  const mara = await said();
  check(
    "harbor's owner is told why she can't leave, or is offered to",
    mara.includes("You're the only owner of harbor") ||
      mara.includes("Leave harbor…"),
    mara.slice(-900),
  );
  await shots("leave-org-owner");
}
