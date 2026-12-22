// An organization's agents and the repositories they're given, as an administrator does it, signed in as
// mara on the seeded team (scripts/look.ts --walk): an agent made with a grant reaches what it names, a role
// set by hand holds or is refused in words, a repository taken from an agent goes from the ones it made,
// and an agent whose person leaves loses what it had. Only made-up people and organizations.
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
  /** Asks until it's as expected, 60 seconds at most: what it saw last, and how long it took. */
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
  let files = 0;
  /** What an agent's own token can do in a repository, by trying: nothing, read or write. */
  const can = async (token: string, repo: string): Promise<string> => {
    const at = `/api/v3/repos/harbor/${repo}`;
    if ((await call("GET", at, token)).status !== 200) return "nothing";
    files += 1;
    const wrote = await call(
      "PUT",
      `${at}/contents/by-agent-${String(files)}.txt`,
      token,
      {
        message: "A line",
        content: Buffer.from("a line\n").toString("base64"),
      },
    );
    return wrote.status < 300 ? "write" : "read";
  };
  const permission = async (agent: string, repo: string): Promise<string> =>
    String(
      (
        await must(
          "GET",
          `/api/v3/repos/harbor/${repo}/collaborators/${encodeURIComponent(agent)}/permission`,
          seed.token,
        )
      )["role_name"],
    );
  const set = (
    agent: string,
    repo: string,
    to: string,
    token = seed.token,
  ): Promise<Answer> =>
    call(
      "PUT",
      `/api/v3/repos/harbor/${repo}/collaborators/${encodeURIComponent(agent)}`,
      token,
      { permission: to },
    );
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

  for (const name of ["alpha", "bravo", "charlie"])
    await must("POST", "/api/v3/orgs/harbor/repos", seed.token, {
      name,
      private: true,
      auto_init: true,
    });
  const grant = {
    permissions: { contents: "write" },
    repositories: ["harbor/alpha", "harbor/bravo"],
  };
  const agent = async (
    path: string,
    token: string,
    name: string,
    its: object = grant,
  ): Promise<string> =>
    String((await must("POST", path, token, { name, grant: its }))["token"]);

  // Made as the program makes its agents: by the organization's owner, with a grant.
  const desk = await agent("/api/v3/orgs/harbor/agents", seed.token, "desk");
  await until("a new agent in alpha", "write", () => can(desk, "alpha"));
  await until("a new agent in bravo", "write", () => can(desk, "bravo"));
  check(
    "a new agent in charlie: nothing",
    (await can(desk, "charlie")) === "nothing",
  );
  check(
    "its permission in charlie reads none",
    (await permission("harbor/desk", "charlie")) === "none",
  );

  const above = await set("harbor/desk", "alpha", "admin");
  check(
    "admin on alpha is refused, saying the most it can have",
    above.status === 422 &&
      JSON.stringify(above.body).includes("at most write"),
    above,
  );

  /** Sent to a repository for one agent, as its start form does (`?add=1&login=`), and tries to add it. */
  const addHere = async (repo: string, login: string): Promise<string> => {
    await page.goto(
      `${base}/harbor/${repo}/settings/access?add=1&login=${encodeURIComponent(login)}`,
    );
    check(
      `${login} is in the form on ${repo}`,
      (await page.getByLabel("Login").inputValue()) === login,
    );
    await Promise.all([
      page.waitForEvent("load"),
      page.locator("#grant button[type=submit]").click(),
    ]);
    check(
      `and is still there once it's refused`,
      (await page.getByLabel("Login").inputValue()) === login,
    );
    return page.locator("#grant").innerText();
  };
  const regrant = async (its: object): Promise<void> => {
    const at = "/api/v3/agents/harbor/desk/grant";
    const { version } = await must("GET", at, seed.token);
    await must("PUT", at, seed.token, { version, grant: its });
  };
  // Added to its grant, then lowered by hand: what's asked is what it has.
  const wider = {
    ...grant,
    repositories: [...grant.repositories, "harbor/charlie"],
  };
  await regrant(wider);
  await until("charlie once its grant names it", "write", () =>
    can(desk, "charlie"),
  );
  check(
    "read on charlie is taken",
    (await set("harbor/desk", "charlie", "read")).status < 300,
  );
  await until("charlie, lowered by hand", "read", () => can(desk, "charlie"));
  check(
    "its permission in charlie reads read",
    (await permission("harbor/desk", "charlie")) === "read",
    await permission("harbor/desk", "charlie"),
  );
  await regrant(wider);
  await new Promise((d) => setTimeout(d, 3_000));
  check(
    "and stays read when its grant is saved again",
    (await can(desk, "charlie")) === "read",
  );
  check(
    "alpha stays write",
    (await permission("harbor/desk", "alpha")) === "write",
  );

  // An agent it makes has at most what it has, and loses what it loses.
  const helper = await agent("/api/v3/user/agents", desk, "desk-helper", {
    permissions: { contents: "write" },
    repositories: wider.repositories,
  });
  await until("its helper in alpha", "write", () => can(helper, "alpha"));
  await until("its helper in charlie", "read", () => can(helper, "charlie"));
  await page.goto(`${base}/harbor/alpha/settings/access`);
  await page.waitForLoadState();
  const people = await page.locator("main").innerText();
  check(
    "the People page lists both",
    people.includes("desk") && people.includes("desk-helper"),
    people.slice(0, 1500),
  );
  check(
    "each says who made it, and the helper for whom",
    people.includes("Made by mara\n") &&
      people.includes("Made by harbor/desk for mara"),
    people.slice(0, 1500),
  );
  await shots("access-before");
  await must(
    "DELETE",
    "/api/v3/repos/harbor/alpha/collaborators/harbor%2Fdesk",
    seed.token,
  );
  // The very next request.
  for (const [name, token] of Object.entries({ desk, helper }))
    check(
      `${name} has nothing in alpha at once`,
      (await can(token, "alpha")) === "nothing",
    );
  check("its helper keeps bravo", (await can(helper, "bravo")) === "write");
  await until("the helper's permission in alpha", "none", () =>
    permission("harbor/desk-helper", "alpha"),
  );
  await page.goto(`${base}/harbor/alpha/settings/access`);
  await page.waitForLoadState();
  await shots("access-after");
  // A role of its own, given by hand where its maker has none: it works, and its permission says so.
  const byHand = await set("harbor/desk-helper", "alpha", "read");
  check("the helper is given read on alpha", byHand.status < 300, byHand);
  await until("the helper in alpha by its own role", "read", () =>
    can(helper, "alpha"),
  );
  check(
    "the helper's permission in alpha reads read",
    (await permission("harbor/desk-helper", "alpha")) === "read",
    await permission("harbor/desk-helper", "alpha"),
  );
  check(
    "its maker still has nothing there",
    (await can(desk, "alpha")) === "nothing",
  );
  // The same, from the repository's access page: a role past the grant is refused in words, a lower one holds.
  const choose = async (role: string): Promise<string> => {
    await page.goto(
      `${base}/harbor/bravo/settings/access?edit=${encodeURIComponent("harbor/desk")}`,
    );
    await page.locator(`input[name="permission"][value="${role}"]`).check();
    await Promise.all([
      page.waitForLoadState("load"),
      page.locator("#grant button[type=submit]").first().click(),
    ]);
    await page.waitForTimeout(1_000);
    return page.locator("main").innerText();
  };
  const refused = await choose("admin");
  check(
    "the page refuses admin, saying the most it can have",
    refused.includes("at most write"),
    refused.slice(0, 1200),
  );
  await shots("access-refused");
  const lowered = await choose("pull");
  check(
    "the page takes read",
    lowered.includes("harbor/desk is now Read"),
    lowered.slice(0, 1200),
  );
  await until("bravo, lowered on the page", "read", () => can(desk, "bravo"));
  await until("and the helper below it", "read", () => can(helper, "bravo"));
  await page.goto(`${base}/agents/harbor/desk`);
  await page.waitForLoadState();
  await shots("agent");

  // A member's own agent loses what it had here as they leave.
  await must("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await must("POST", "/api/admin/signin/links", seed.session, {
    login: "ines",
  });
  const ines = await signInByLink(base, String(link["url"]), "ines", "ines");
  await must("PUT", "/api/admin/orgs/harbor/members/ines", seed.token, {
    role: "owner",
  });
  const scribe = await agent("/api/v3/user/agents", ines.token, "scribe", {
    permissions: { contents: "write" },
    repositories: ["harbor/bravo"],
  });
  check(
    "ines gives their own agent bravo",
    (await set("ines/scribe", "bravo", "write", ines.token)).status < 300,
  );
  await until("ines's agent in bravo", "write", () => can(scribe, "bravo"));
  // An owner no more, ines only reads bravo, and so does their agent, whatever role it was given.
  await must("PUT", "/api/admin/orgs/harbor/members/ines", seed.token, {
    role: "member",
  });
  await until("ines's agent, once ines only reads bravo", "read", () =>
    can(scribe, "bravo"),
  );
  await page.goto(`${base}/harbor/bravo/settings/access`);
  await page.waitForLoadState();
  const limited = await page.locator("main").innerText();
  check(
    "its line says whose role holds it back",
    limited.includes(
      "Made by ines, who has only Read here, so it can't use the Write it was given.",
    ),
    limited.slice(0, 1500),
  );
  await shots("access-limited");
  // Someone who runs one repository and not the organization is told whom to ask.
  await must("POST", "/api/v3/orgs/harbor/repos", seed.token, {
    name: "delta",
    private: true,
    auto_init: true,
  });
  const runs = await set("ines", "delta", "admin");
  check("ines administers delta", runs.status < 300, runs);
  const cookies = await w.context.cookies();
  const own = cookies.find((c) => c.name === "githost_session");
  if (own === undefined) throw new Error("no session cookie");
  await w.context.addCookies([{ ...own, value: ines.session }]);
  // Their own agent, whose grant names only bravo: the refusal offers delta added to it, and the role, in one act.
  const elsewhere = await addHere("delta", "ines/scribe");
  check(
    "the page says it works only elsewhere, and offers to add delta",
    elsewhere.includes("ines/scribe can't be given access here.") &&
      elsewhere.includes(
        "Add harbor/delta to them, and it gets what you chose here.",
      ),
    elsewhere.slice(0, 500),
  );
  await shots("access-elsewhere");
  await Promise.all([
    page.waitForEvent("load"),
    page.getByRole("button", { name: "Add harbor/delta and save" }).click(),
  ]);
  const given = await page.locator("main").innerText();
  check(
    "one press adds delta to its grant and gives the role",
    given.includes("ines/scribe can now work in harbor/delta, as Write."),
    given.slice(0, 500),
  );
  await until("delta, given in one act", "write", () => can(scribe, "delta"));
  await shots("access-given");
  await w.context.addCookies([own]);
  // Somebody who only writes brings their own agent, and whoever administers the repository sees it.
  await must("POST", "/api/v3/orgs/harbor/repos", seed.token, {
    name: "echo",
    private: true,
    auto_init: true,
  });
  check(
    "ines writes to echo",
    (await set("ines", "echo", "write")).status < 300,
  );
  const its = "/api/v3/agents/ines/scribe/grant";
  const held = await must("GET", its, ines.token);
  const heldGrant = held["grant"] as { repositories: string[] };
  await must("PUT", its, ines.token, {
    version: held["version"],
    grant: {
      ...heldGrant,
      repositories: [...heldGrant.repositories, "harbor/echo"],
    },
  });
  const brought = await set("ines/scribe", "echo", "write", ines.token);
  check(
    "ines brings scribe to echo, writing there",
    brought.status < 300,
    brought,
  );
  await until("scribe in echo, brought", "write", () => can(scribe, "echo"));
  await page.goto(`${base}/harbor/echo/settings/access`);
  const seen = await page.locator("main").innerText();
  check(
    "the administrator sees who brought it, and that it's held to them",
    seen.includes("Brought here by ines, who can write here.") &&
      seen.includes("held to what they may do here"),
    seen.slice(0, 600),
  );
  await shots("access-brought");
  // Taken off by the administrator, it stays off: the page says so, and ines can't bring it back.
  await page.goto(
    `${base}/harbor/echo/settings/access?confirm=remove&login=${encodeURIComponent("ines/scribe")}`,
  );
  await Promise.all([
    page.waitForEvent("load"),
    page.locator("#remove button[type=submit]").click(),
  ]);
  const off = await page.locator("main").innerText();
  check(
    "the page says it's off, and stays off",
    off.includes(
      "ines/scribe can't work here any more. It stays off until an administrator gives it a role here again.",
    ),
    off.slice(0, 500),
  );
  await shots("access-brought-removed");
  const back = await set("ines/scribe", "echo", "write", ines.token);
  check("ines can't bring it back", back.status === 403, back);
  // An administrator adding another owner's agent with nothing here invites it, and its person accepts.
  await page.goto(
    `${base}/harbor/charlie/settings/access?add=1&login=${encodeURIComponent("ines/scribe")}`,
  );
  await Promise.all([
    page.waitForEvent("load"),
    page.locator("#grant button[type=submit]").click(),
  ]);
  const invited = await page.locator("main").innerText();
  check(
    "the page invites ines's agent, saying ines accepts for it",
    invited.includes(
      "ines/scribe is invited as Write. It can reach the repository once ines accepts for it.",
    ) &&
      invited.includes(
        "Once ines accepts for it, it can do no more here than ines can, whatever its role.",
      ),
    invited.slice(0, 500),
  );
  await shots("access-invited");
  const widen = await must("GET", its, ines.token);
  const widenGrant = widen["grant"] as { repositories: string[] };
  await must("PUT", its, ines.token, {
    version: widen["version"],
    grant: {
      ...widenGrant,
      repositories: [...widenGrant.repositories, "harbor/charlie"],
    },
  });
  await w.context.addCookies([{ ...own, value: ines.session }]);
  await page.goto(`${base}/harbor/charlie/invitations`);
  const theirs = await page.locator("main").innerText();
  check(
    "ines can accept for scribe",
    theirs.includes("You can accept for scribe") &&
      theirs.includes("Once it is, scribe can do no more here than you can."),
    theirs.slice(0, 400),
  );
  await shots("access-accept");
  await Promise.all([
    page.waitForEvent("load"),
    page
      .getByRole("button", { name: /Accept/ })
      .first()
      .click(),
  ]);
  // Invited at Write, it's held to what ines may do in charlie: the organization's base Read.
  await until(
    "scribe in charlie, once ines accepts, held to ines's Read",
    "read",
    () => can(scribe, "charlie"),
  );
  await w.context.addCookies([own]);
  await must("DELETE", "/api/v3/orgs/harbor/members/ines", seed.token);
  check(
    "ines's agent has nothing in bravo at once",
    (await can(scribe, "bravo")) === "nothing",
  );
  check(
    "the organization's own keeps its role",
    (await can(desk, "bravo")) === "read",
  );
}
