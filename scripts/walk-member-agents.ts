// An organization saying no to its members bringing their own agents to its private repositories (githost#648),
// as its owner does it on Member privileges, signed in as mara on the seeded team (scripts/look.ts --walk):
// a member who writes to a private repository brings their agent there, the page says it's there and whose,
// the confirmation says what a no ends, and once it's said the agent can't reach the repository. Only made-up
// people and organizations.
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const call = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<Answer> => {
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
  /** Asks until it's as expected, 60 seconds at most. */
  const until = async (
    what: string,
    want: string,
    ask: () => Promise<string>,
  ): Promise<void> => {
    const from = Date.now();
    let saw = await ask();
    while (saw !== want && Date.now() - from < 60_000) {
      await new Promise((d) => setTimeout(d, 250));
      saw = await ask();
    }
    check(
      `${what}: ${want}`,
      saw === want,
      `${saw} after ${String(Date.now() - from)} ms`,
    );
  };
  /** Whether an agent's own token reads a repository. */
  const reads = async (token: string, repo: string): Promise<string> =>
    (await call("GET", `/api/v3/repos/harbor/${repo}`, token)).status === 200
      ? "reads"
      : "nothing";
  const shots = async (name: string): Promise<void> => {
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await shot(`${name}-${String(width)}-${theme}`, true);
      }
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1440, height: 900 });
  };

  // ines, a member who writes to a private repository and doesn't administer it, brings her agent there.
  await must("POST", "/api/v3/orgs/harbor/repos", seed.token, {
    name: "foxtrot",
    private: true,
    auto_init: true,
  });
  await must("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await must("POST", "/api/admin/signin/links", seed.session, {
    login: "ines",
  });
  const ines = await signInByLink(base, String(link["url"]), "ines", "ines");
  await must("PUT", "/api/admin/orgs/harbor/members/ines", seed.token, {
    role: "member",
  });
  await must(
    "PUT",
    "/api/v3/repos/harbor/foxtrot/collaborators/ines",
    seed.token,
    { permission: "write" },
  );
  const made = await must("POST", "/api/v3/user/agents", ines.token, {
    name: "ledger",
    repositories: ["harbor/foxtrot"],
    role: "write",
  });
  const ledgerToken = String(made["token"]);
  await until("ines's agent in foxtrot, brought", "reads", () =>
    reads(ledgerToken, "foxtrot"),
  );

  const here = `${base}/orgs/harbor/settings/member-privileges`;
  await page.goto(`${here}#writers-h`);
  const before = await page.locator("main").innerText();
  check(
    "the owner sees it's on, and how many agents are there",
    before.includes(
      "People who can write to a private or internal repository can bring their own agent there",
    ) && before.includes("1 agent is there now."),
    before.slice(0, 600),
  );
  await shots("member-agents");
  await Promise.all([
    page.waitForEvent("load"),
    page.getByRole("link", { name: "Turn off…" }).click(),
  ]);
  const asking = await page.locator("main").innerText();
  check(
    "turning it off first says what it ends, and whose",
    asking.includes(
      "1 person has brought 1 agent to its private and internal repositories. Turning this off removes their roles there now",
    ) && asking.includes("Removed: ines/ledger's role (brought by ines)"),
    asking.slice(0, 700),
  );
  await shots("member-agents-confirm");
  await Promise.all([
    page.waitForEvent("load"),
    page
      .getByRole("button", { name: "Stop it, and remove 1 agent's roles" })
      .click(),
  ]);
  const after = await page.locator("main").innerText();
  check(
    "once off, the page says so",
    after.includes(
      "People can't bring their own agents to harbor's private or internal repositories now.",
    ) &&
      after.includes(
        "People can't bring their own agents to private or internal repositories",
      ),
    after.slice(0, 600),
  );
  await until("ines's agent in foxtrot, once harbor says no", "nothing", () =>
    reads(ledgerToken, "foxtrot"),
  );
  const again = await call(
    "PUT",
    "/api/v3/repos/harbor/foxtrot/collaborators/ines%2Fledger",
    ines.token,
    { permission: "write" },
  );
  check("and ines can't bring it back", again.status === 403, again);
  await shots("member-agents-no");
}
