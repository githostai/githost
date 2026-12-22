// Asking a team, and somebody who can only read, for a review (githost#400): from the pull request's sidebar, then in
// the Notifications of the team's member, until it's withdrawn or she reviews. With a team that can't open the
// repository, and somebody outside the organization, who isn't told what its teams are called. Only made-up people.
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

const REPO = "harbor/tides";
const TITLE = "Read the south gauge at low water";
/** How long a notification or a new role may take to arrive or change: queues carry it. */
const WITHIN_MS = 60_000;
/** How long somebody who should hear nothing is given to hear it, once the others have. */
const QUIET_MS = 8_000;

export default async function walk(w: Walk): Promise<void> {
  const { page, context, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const asks = (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<Response> =>
    fetch(`${base}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const send = async <T>(
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await asks(method, path, token, body);
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return (text === "" ? null : JSON.parse(text)) as T;
  };
  const until = async (is: () => Promise<boolean>): Promise<boolean> => {
    const from = Date.now();
    for (;;) {
      if (await is()) return true;
      if (Date.now() - from > WITHIN_MS) return false;
      await new Promise((d) => setTimeout(d, 1000));
    }
  };
  interface Person {
    readonly token: string;
    readonly session: string;
  }
  const person = async (login: string): Promise<Person> => {
    await send("PUT", `/admin/accounts/${login}`, seed.token, { token: false });
    const link = await send<{ url: string }>(
      "POST",
      "/admin/signin/links",
      seed.session,
      { login },
    );
    return signInByLink(base, link.url, login, login);
  };
  const ines = await person("ines");
  const tomas = await person("tomas");
  const noor = await person("noor");
  const ruth = await person("ruth");

  await send("PATCH", "/v3/orgs/harbor", seed.token, {
    default_repository_permission: "none",
  });
  await send("POST", "/v3/orgs/harbor/repos", seed.token, {
    name: "tides",
    private: true,
    auto_init: true,
  });
  for (const [team, who] of [
    ["gauge", "ines"],
    ["galley", "tomas"],
  ] as const) {
    await send("PUT", `/admin/orgs/harbor/members/${who}`, seed.token, {
      role: "member",
    });
    await send("POST", "/v3/orgs/harbor/teams", seed.token, { name: team });
    await send(
      "PUT",
      `/v3/orgs/harbor/teams/${team}/memberships/${who}`,
      seed.token,
      { role: "member" },
    );
  }
  await send("PUT", `/v3/orgs/harbor/teams/gauge/repos/${REPO}`, seed.token, {
    permission: "push",
  });
  for (const [who, permission, token] of [
    ["noor", "pull", noor.token],
    ["ruth", "triage", ruth.token],
  ] as const) {
    await send("PUT", `/v3/repos/${REPO}/collaborators/${who}`, seed.token, {
      permission,
    });
    // An outside collaborator is invited, and answers.
    for (const i of await send<{ id: number }[]>(
      "GET",
      "/v3/user/repository_invitations",
      token,
    ))
      await send(
        "PATCH",
        `/v3/user/repository_invitations/${String(i.id)}`,
        token,
      );
  }
  for (const [who, token] of [
    ["ines", ines.token],
    ["noor", noor.token],
    ["ruth", ruth.token],
  ] as const)
    check(
      `${who} can open it`,
      await until(
        async () => (await asks("GET", `/v3/repos/${REPO}`, token)).ok,
      ),
    );
  check(
    "tomas can't open it",
    (await asks("GET", `/v3/repos/${REPO}`, tomas.token)).status === 404,
  );

  const gull = await send<{ token: string }>(
    "POST",
    "/v3/user/agents",
    seed.token,
    { name: "gull", repositories: [REPO], role: "write" },
  );
  check(
    "gull can open it",
    await until(
      async () => (await asks("GET", `/v3/repos/${REPO}`, gull.token)).ok,
    ),
  );
  const main = await send<{ object: { sha: string } }>(
    "GET",
    `/v3/repos/${REPO}/git/ref/heads/main`,
    seed.token,
  );
  await send("POST", `/v3/repos/${REPO}/git/refs`, gull.token, {
    ref: "refs/heads/south-gauge",
    sha: main.object.sha,
  });
  await send("PUT", `/v3/repos/${REPO}/contents/gauge.md`, gull.token, {
    message: TITLE,
    content: Buffer.from("# The south gauge\n").toString("base64"),
    branch: "south-gauge",
  });
  const pull = await send<{ number: number }>(
    "POST",
    `/v3/repos/${REPO}/pulls`,
    gull.token,
    { title: TITLE, head: "south-gauge", base: "main" },
  );
  const at = `/${REPO}/pull/${String(pull.number)}`;

  const host = new URL(base).hostname;
  const as = async (session: string): Promise<void> => {
    await context.clearCookies({ name: "githost_session" });
    await context.addCookies([
      { name: "githost_session", value: session, domain: host, path: "/" },
    ]);
  };
  const maras = (await context.cookies(base)).find(
    (c) => c.name === "githost_session",
  );
  if (maras === undefined) throw new Error("mara has no session cookie");
  const four = async (name: string, to?: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        if (to !== undefined)
          await page.evaluate(
            `document.querySelector(${JSON.stringify(to)})?.scrollIntoView({ block: "center" })`,
          );
        await page.waitForTimeout(300);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const side = page.locator('section[aria-labelledby="side-reviewers"]');
  const words = async (): Promise<string> =>
    (await side.innerText()).replaceAll(/\s+/g, " ");
  const menu = side.locator("details.side-edit");
  const opens = async (): Promise<string> => {
    await page.goto(base + at);
    await menu.locator("summary").click();
    return (await menu.innerText()).replaceAll(/\s+/g, " ");
  };
  const applies = async (): Promise<void> => {
    await menu.getByRole("button", { name: "Apply reviewers" }).click();
    await page.waitForLoadState("load");
  };
  const ready = page.locator(".nt-ready .nt-row").filter({ hasText: TITLE });
  /** Whether it's under Ready for you for whoever is signed in, as they'd find it, within the time a queue may take. */
  const isReady = (want: boolean): Promise<boolean> =>
    until(async () => {
      await page.goto(`${base}/notifications`);
      return (await ready.count()) > 0 === want;
    });

  // 1. The menu: who can review it, and the teams that can open it.
  const offered = await opens();
  for (const x of ["gauge", "noor", "ruth", "ines"])
    check(`the menu offers ${x}`, offered.includes(x), offered);
  for (const x of ["galley", "tomas"])
    check(`the menu doesn't offer ${x}`, !offered.includes(x), offered);
  await four("menu", "#side-reviewers");
  // Assignees are who can work on it: noor, who can only read, isn't one.
  const assignees = page.locator("details.side-edit").filter({
    has: page.getByRole("button", { name: "Apply assignees" }),
  });
  check(
    "noor can't be assigned it",
    (await assignees.locator('input[value="noor"]').count()) === 0,
  );
  check(
    "ines can be assigned it",
    (await assignees.locator('input[value="ines"]').count()) > 0,
  );

  // 2. Asked: the team, and noor.
  const gauge =
    (await menu
      .getByRole("checkbox", { name: "gauge" })
      .getAttribute("value")) ?? "";
  await menu.getByRole("checkbox", { name: "gauge" }).check();
  await menu.locator('input[name="reviewer"][value="noor"]').check();
  await applies();
  const now = await words();
  check("gauge and noor are asked", /noor.*gauge/.test(now), now);
  const line = (await page.locator("main").innerText()).replaceAll(/\s+/g, " ");
  check(
    "the timeline says the team was asked",
    /requested a review from gauge/.test(line),
    line.slice(0, 1500),
  );
  check(
    "it's confirmed by name",
    line.includes("Requested a review from noor and gauge"),
    line.slice(0, 600),
  );
  check(
    "Next names both",
    line.includes("Ready for noor and gauge to review"),
    line.slice(0, 600),
  );
  await four("asked", "#side-reviewers");
  // A team that can't open it, asked over REST: whatever that answers, nobody in it hears.
  const other = await asks(
    "POST",
    `/v3/repos/${REPO}/pulls/${String(pull.number)}/requested_reviewers`,
    seed.token,
    { team_reviewers: ["galley"] },
  );
  check("asking galley is refused", other.status === 422, other.status);

  // 3. ines hears for her team, noor for herself, tomas nothing.
  await as(ines.session);
  check("it's ready for ines", await isReady(true));
  await four("ines");
  await page.goto(base + at);
  await four("ines-pull");
  await as(noor.session);
  check("it's ready for noor", await isReady(true));
  await as(tomas.session);
  await page.waitForTimeout(QUIET_MS);
  await page.goto(`${base}/notifications`);
  const his = await page.locator("main").innerText();
  check("tomas hears nothing of it", !his.includes(TITLE), his);

  // 4. ruth may ask, and is outside the organization: the team has no name for her.
  await as(ruth.session);
  const hers = await opens();
  check("ruth can ask noor", hers.includes("noor"), hers);
  const seen = await page.locator("main").innerText();
  check("ruth is told a team was asked", seen.includes("a team"), seen);
  check(
    "Next tells ruth so too",
    seen.includes("Ready for noor and a team to review"),
    seen,
  );
  check("ruth isn't told its name", !(await page.content()).includes('gauge"'));
  await four("outside", "#side-reviewers");
  // The team's id, posted by hand to a pull request that doesn't ask it: refused, and nobody hears.
  await send(
    "DELETE",
    `/v3/repos/${REPO}/pulls/${String(pull.number)}/requested_reviewers`,
    seed.token,
    { team_reviewers: ["gauge"] },
  );
  await page.goto(base + at);
  await menu.locator("summary").click();
  await page.evaluate(
    `document.querySelector('section[aria-labelledby="side-reviewers"] details.side-edit form').insertAdjacentHTML("beforeend", '<input type="hidden" name="team" value="${gauge}">')`,
  );
  await applies();
  const refusal = (await page.locator("main").innerText()).replaceAll(
    /\s+/g,
    " ",
  );
  check(
    "ruth can't ask a team",
    refusal.includes("That team can't be asked to review here."),
    refusal.slice(0, 600),
  );
  await as(maras.value);
  await opens();
  await menu.getByRole("checkbox", { name: "gauge" }).check();
  await applies();

  // 5. Withdrawn, it's off her list; asked again, it's back.
  await as(maras.value);
  await page.goto(base + at);
  await page
    .getByRole("button", { name: "Withdraw the request from gauge" })
    .click();
  await page.waitForLoadState("load");
  const after = await words();
  check(
    "gauge is no longer asked, and noor is",
    /noor/.test(after) &&
      (await page
        .getByRole("button", { name: "Withdraw the request from gauge" })
        .count()) === 0,
    after,
  );
  await as(ines.session);
  check("withdrawn, it's off ines's list", await isReady(false));
  await as(maras.value);
  await opens();
  await menu.getByRole("checkbox", { name: "gauge" }).check();
  await applies();
  await as(ines.session);
  check("asked again, it's back for ines", await isReady(true));

  // 6. Her review answers for the team.
  await send(
    "POST",
    `/v3/repos/${REPO}/pulls/${String(pull.number)}/reviews`,
    ines.token,
    { event: "COMMENT", body: "The datum is the old one. Is that meant?" },
  );
  check("reviewed, it's off ines's list", await isReady(false));
  await as(maras.value);
  await page.goto(base + at);
  const answered = await words();
  check(
    "the team is no longer asked, and ines has reviewed",
    /ines/.test(answered) &&
      (await page
        .getByRole("button", { name: "Withdraw the request from gauge" })
        .count()) === 0,
    answered,
  );
  await four("answered", "#side-reviewers");
}
