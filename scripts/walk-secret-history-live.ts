// When a secret's value was saved, by whom, and its own log, on githost.ai (githost#1072), as an organization's owner:
// one name saved for a repository, its environment, an organization and a person. One copy gets a new value and
// another only a change of who gets it, and each log has to tell the two apart. The list of all of them dates each place.
// Then a key is given to an agent that never starts, which may not let agents below it use it (githost#388), and another is
// saved for nobody with a last day, and given afterward. Beside them, a saved key's history, the
// Access card on a private repository of one's own, and Settings › Computers (githost#388).
//
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-secret-history-live.ts
//
// What it makes is named walk-secrets-…, and is gone at the end.
import { sealValue } from "../apps/repo/src/ci/secret-seal.ts";
import { hide } from "./live-secrets.ts";
import type { LiveWalk } from "./live.ts";

const STAMP = Date.now().toString(36);
const ORG = `walk-secrets-${STAMP}`;
const OWN = `walk-secrets-own-${STAMP}`;
/** An agent below the one that's given the key. */
const BELOW = `walk-secrets-below-${STAMP}`;
const REPO = `${ORG}/tides`;
const NAME = "WALK_TIDE_TOKEN";
const KEY = "WALK_ONE_AGENT_KEY";
/** Saved for nobody, then given. */
const LATER = "WALK_GIVEN_LATER_KEY";
const field = (v: unknown, k: string): unknown => Reflect.get(Object(v), k);

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, api, shot } = w;
  page.setDefaultTimeout(30_000);
  const main = page.locator("main");
  const text = async (): Promise<string> =>
    (await main.innerText()).replaceAll(/\s+/g, " ").replaceAll(ORG, "ORG");
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const over = Number(
          await page.evaluate(
            "document.documentElement.scrollWidth - innerWidth",
          ),
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const open = async (path: string): Promise<void> => {
    const t = Date.now();
    const r = await page.goto(base + path);
    check(`opens ${path.replaceAll(ORG, "ORG")}`, r?.status() === 200, [
      r?.status(),
      Date.now() - t,
    ]);
  };
  const save = async (
    at: string,
    more: Record<string, unknown> = {},
  ): Promise<void> => {
    const k = (await api("GET", `${at}/public-key`)).body;
    const r = await api("PUT", `${at}/${NAME}`, {
      encrypted_value: sealValue("not-a-real-token", String(field(k, "key"))),
      key_id: field(k, "key_id"),
      ...more,
    });
    check("a secret is saved", r.status < 300, r.status);
  };
  const me = (await api("GET", "/user")).body;
  const login = String(field(me, "login"));
  const mine = `${login}/${OWN}`;
  const ownKeys: { readonly path: string; readonly name: string }[] = [];
  try {
    step(
      "makes an organization with a repository, and a repository of one's own",
    );
    await page.goto(`${base}/organizations/new`);
    await page.fill("#org-login", ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await page.waitForURL((u) => u.pathname !== "/organizations/new");
    const r = await api("POST", `/orgs/${ORG}/repos`, {
      name: "tides",
      private: true,
      auto_init: true,
    });
    check("the organization's repository", r.status === 201, r.status);
    const o = await api("POST", "/user/repos", {
      name: OWN,
      private: true,
      auto_init: true,
    });
    check("one's own repository", o.status === 201, o.status);

    step("saves the name in six places");
    await api("PUT", `/repos/${REPO}/environments/production`, {});
    const places = {
      "org-codespaces": `/orgs/${ORG}/codespaces/secrets`,
      "org-actions": `/orgs/${ORG}/actions/secrets`,
      "repo-actions": `/repos/${REPO}/actions/secrets`,
      "repo-codespaces": `/repos/${REPO}/codespaces/secrets`,
      environment: `/repos/${REPO}/environments/production/secrets`,
      person: "/user/codespaces/secrets",
    };
    const tides = field(r.body, "id");
    for (const [what, at] of Object.entries(places))
      await save(
        at,
        what === "org-codespaces"
          ? { visibility: "selected", selected_repository_ids: [] }
          : what === "person"
            ? { selected_repository_ids: [field(o.body, "id")] }
            : what === "org-actions"
              ? { visibility: "all" }
              : {},
      );
    await page.waitForTimeout(65_000);

    step("a new value for some, and only who gets it for another");
    await save(places["repo-actions"]);
    await save(places["repo-codespaces"]);
    const who = await api(
      "PUT",
      `${places["org-codespaces"]}/${NAME}/repositories`,
      { selected_repository_ids: [tides] },
    );
    check("only who gets it changes", who.status < 300, who.status);

    step("each row says when, and by whom");
    const rows = {
      "row-org-codespaces": `/orgs/${ORG}/settings/secrets/codespaces`,
      "row-org-actions": `/orgs/${ORG}/settings/secrets/actions`,
      "row-repo-actions": `/${REPO}/settings/secrets/actions`,
      "row-repo-codespaces": `/${REPO}/settings/secrets/codespaces`,
      "row-person": "/settings/codespaces",
    };
    for (const [what, path] of Object.entries(rows)) {
      await open(path);
      const row = main.locator("li", { hasText: NAME }).first();
      const said = (await row.innerText()).replaceAll(/\s+/g, " ");
      check(
        `${what}: Value saved … by you`,
        /Value saved .* by you/.test(said),
        said,
      );
    }
    await open(rows["row-org-codespaces"]);
    await four("row");

    step("one secret's own log");
    const orgId = String(field((await api("GET", `/orgs/${ORG}`)).body, "id"));
    const log = (secret: string): string =>
      `/orgs/${ORG}/settings/audit-log?${new URLSearchParams({ secret }).toString()}`;
    const logs = {
      "log-new-value": [
        log(`r${String(tides)}/actions/${NAME}`),
        /a new value/,
        /changed who gets/,
      ],
      "log-codespaces": [
        log(`r${String(tides)}/codespaces/${NAME}`),
        /a new value/,
        /changed who gets/,
      ],
      "log-who-changed": [
        log(`a${orgId}/codespaces/${NAME}`),
        /let ORG\/tides have/,
        /a new value/,
      ],
      "log-environment": [
        log(`r${String(tides)}/actions/${NAME}/production`),
        /added/,
        /a new value/,
      ],
      "log-person": [
        `/settings/security-log?${new URLSearchParams({ secret: `a${String(field(me, "id"))}/codespaces/${NAME}` }).toString()}`,
        /added/,
        /a new value/,
      ],
    } as const;
    for (const [what, [path, has, hasNot]] of Object.entries(logs)) {
      await open(path);
      const said = await text();
      check(what, has.test(said) && !hasNot.test(said), said.slice(0, 900));
    }
    await open(logs["log-who-changed"][0]);
    await four("log");
    await open(log(`a${orgId}/codespaces/WALK_NOT_THERE`));
    check(
      "one it doesn't know",
      /nothing about/.test(await text()),
      (await text()).slice(0, 500),
    );

    step("a saved key's own history");
    await open(`/orgs/${ORG}/settings/keys/new?name=WALK_TIDE_KEY`);
    await page.fill("#key-hosts", "api.example.com");
    await page.locator("[name=requests]").fill("GET /v1/tides/**");
    await page.fill("#key-key", "not-a-real-key-1");
    await main.getByRole("button", { name: /^Save$/ }).click();
    await page.waitForURL(/\/settings\/keys\/\d+/);
    await open(new URL(page.url()).pathname);
    await four("key");
    await main.getByRole("link", { name: /See this key's history/ }).click();
    await page.waitForURL(/audit-log\?.*key=/);
    check(
      "the key's log",
      /WALK_TIDE_KEY/.test(await text()),
      (await text()).slice(0, 700),
    );
    await four("key-log");

    step("the list has them all");
    await open(`/orgs/${ORG}/settings/saved`);
    check(
      "the organization's list",
      (await main.locator(".sv-places a").count()) === 6,
      (await text()).slice(0, 900),
    );
    const dated = await main.locator(".sv-places li").allInnerTexts();
    check(
      "each place says when, and by whom",
      dated.length === 6 &&
        dated.every((t) => /Saved \w+ \d+ at .* by you/.test(t)),
      dated.map((t) => t.replaceAll(/\s+/g, " ").replaceAll(ORG, "ORG")),
    );
    await four("list");

    step("a key for one agent, which may not pass it on");
    const agent = `${login}/${OWN}`;
    const a = await api("POST", "/user/agents", {
      name: OWN,
      repositories: [mine],
      role: "write",
      may_start: true,
    });
    check("the agent is made", a.status === 201, a.status);
    // Its own token, to do what only it can. Used here alone, and ended with it.
    const its = String(field(a.body, "token"));
    hide(its);
    const asAgent = (
      method: string,
      path: string,
      body: unknown,
    ): Promise<Response> =>
      fetch(base + path, {
        method,
        headers: {
          authorization: `Bearer ${its}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    await open(
      `/settings/keys/new?${new URLSearchParams({ name: KEY, agent }).toString()}`,
    );
    const passOn = main.getByRole("checkbox", { name: /use the key too$/ });
    check("it starts ticked", await passOn.isChecked());
    await passOn.uncheck();
    await page.fill("#key-hosts", "api.example.com");
    await page.locator("[name=requests]").fill("GET /v1/tides/**");
    await four("key-new");
    await page.fill("#key-key", "not-a-real-key-1");
    await main.getByRole("button", { name: /^Save$/ }).click();
    await page.waitForURL(/\/settings\/keys\/\d+/);
    const key = new URL(page.url()).pathname;
    ownKeys.push({ path: key, name: KEY });
    await open(key);
    check(
      "the agent has it, and may not pass it on",
      (await text()).includes(OWN) && !/May pass it on/.test(await text()),
      (await text()).slice(0, 900),
    );
    await four("key-given");
    const again = `${key}?${new URLSearchParams({ give: "1", to: agent }).toString()}`;
    await open(again);
    check("given again, a no is still a no", !(await passOn.isChecked()));
    await four("key-give");
    await passOn.check();
    await main.getByRole("button", { name: /^Give the key$/ }).click();
    await page.waitForLoadState("load");
    await open(key);
    check(
      "a yes is kept too",
      /May pass it on/.test(await text()),
      (await text()).slice(0, 900),
    );
    await open(again);
    check("and the box starts from it", await passOn.isChecked());

    step("a no takes the key from those it was passed to");
    const made = await asAgent("POST", "/api/v3/user/agents", {
      name: BELOW,
      repositories: [mine],
      role: "read",
    });
    check("it makes an agent below it", made.status === 201, made.status);
    hide(String(field(await made.json(), "token")));
    const passed = await asAgent(
      "PUT",
      `/api/keys/${KEY}/agents/${encodeURIComponent(`${login}/${BELOW}`)}`,
      {},
    );
    check("and passes the key on", passed.ok, passed.status);
    await open(key);
    check("the page names both", (await text()).includes(BELOW));
    await four("key-passed");
    await open(again);
    await passOn.uncheck();
    await main.getByRole("button", { name: /^Give the key$/ }).click();
    await page.waitForLoadState("load");
    check("what it says then", true, (await text()).slice(0, 900));
    await four("key-narrowed");
    await open(key);
    check(
      "the one below hasn't got it, and the one above has",
      !(await text()).includes(BELOW) && (await text()).includes(OWN),
      (await text()).slice(0, 900),
    );

    step("a key saved for nobody, with its last day, then given");
    const DAY = "2031-01-31";
    const both = /Until January 31, 2031 · May not pass it on/;
    await open(`/settings/keys/new?name=${LATER}`);
    await passOn.uncheck();
    await page.fill("#key-until", DAY);
    await page.fill("#key-hosts", "api.example.com");
    await page.locator("[name=requests]").fill("GET /v1/tides/**");
    await page.fill("#key-key", "not-a-real-key-1");
    await main.getByRole("button", { name: /^Save$/ }).click();
    await page.waitForURL(/\/settings\/keys\/\d+/);
    const later = new URL(page.url()).pathname;
    ownKeys.push({ path: later, name: LATER });
    check(
      "it says what goes along",
      /its last day, January 31, 2031, and that agents below may not use it/.test(
        await text(),
      ),
      (await text()).slice(0, 900),
    );
    await four("later-saved");
    await main.getByRole("link", { name: /^Give it to an agent$/ }).click();
    await page.locator("#key-agent").waitFor();
    check(
      "the day and the no are in the form",
      (await page.inputValue("#key-until")) === DAY &&
        !(await passOn.isChecked()),
    );
    // Part of the name, as somebody would look for it, and one no other account's agent has.
    await page
      .locator("#key-agent")
      .pressSequentially(`own-${STAMP}`, { delay: 40 });
    const found = page.getByRole("option", { name: new RegExp(OWN) }).first();
    await found.waitFor();
    // A press on a list that has only just changed is let go, so nobody takes a row that moved under them.
    await page.waitForTimeout(800);
    await found.click();
    check(
      "the agent is found by part of its name",
      (await page.inputValue("#key-agent")) === agent,
      await page.inputValue("#key-agent"),
    );
    await four("later-give");
    await main.getByRole("button", { name: /^Give the key$/ }).click();
    await page.waitForLoadState("load");
    await open(later);
    check(
      "its page says both",
      both.test(await text()),
      (await text()).slice(0, 900),
    );
    await four("later-given");
    await open("/settings/keys");
    const listed = main.locator("li", { hasText: LATER }).first();
    const line = (await listed.innerText()).replaceAll(/\s+/g, " ");
    check(
      "the list says until when",
      /until January 31, 2031/.test(line),
      line,
    );

    step("one's own private repository, and Computers");
    await open(`/${mine}`);
    check(
      "the Access card",
      /Added directly to .*\(agent\) writer .*\(agent\) reader/.test(
        await text(),
      ),
      (await text()).slice(0, 700),
    );
    await four("access");
    await open("/settings/runners");
    check(
      "Computers",
      /the plan you already have works/.test(await text()),
      (await text()).slice(0, 700),
    );
    // Its list names other people's test computers, so only the head is pictured.
    await shot("computers-1440-light");
  } finally {
    step("takes it all away");
    for (const { path, name } of ownKeys) {
      await page.goto(`${base}${path}?confirm=remove`);
      await main
        .getByRole("button", { name: new RegExp(`^Remove ${name}`) })
        .click();
      await page.waitForLoadState("load");
      await page.goto(`${base}/settings/keys`);
      check(`one's own ${name} is gone`, !(await text()).includes(name));
    }
    for (const name of [BELOW, OWN]) {
      const agentGone = await api(
        "DELETE",
        `/user/agents/${encodeURIComponent(`${login}/${name}`)}`,
      );
      check("the agent is gone", agentGone.status === 200, agentGone.status);
    }
    const s = await api("DELETE", `/user/codespaces/secrets/${NAME}`);
    check("one's own secret is gone", s.status === 204, s.status);
    const d = await api("DELETE", `/repos/${mine}`);
    check("one's own repository is gone", d.status === 204, d.status);
    await page.goto(`${base}/orgs/${ORG}/settings`);
    await page.getByRole("link", { name: `Delete ${ORG}…` }).click();
    await page.waitForLoadState("load");
    if ((await page.locator("#verify").count()) > 0)
      await page.fill("#verify", ORG);
    await page.getByRole("button", { name: `Delete ${ORG}` }).click();
    await page.waitForURL((u) => !u.pathname.startsWith(`/orgs/${ORG}/`));
    const gone = await api("GET", `/orgs/${ORG}`);
    check("the organization is gone", gone.status === 404, gone.status);
  }
}
