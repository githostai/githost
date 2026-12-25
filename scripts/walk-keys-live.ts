// Computers, Keys and Collaborators on a deployed githost, as somebody who has to take a key back in a hurry
// (githost#902, githost#916). A test account saves a made-up key for two agents that never start, takes it from both,
// goes to replace it, and removes it, then reads the log and searches for its name. It opens the account's computers, and changes nothing there.
//
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-keys-live.ts
//
// What it makes is named walk-keys-live…, and is gone at the end.
import type { LiveWalk } from "./live.ts";

// A deleted repository holds its name for 90 days, so each walk has its own.
const NAME = `walk-keys-live-${Date.now().toString(36)}`;
const KEY = "WALK_LIVE_KEY";

const field = (body: unknown, key: string): string =>
  String(Reflect.get(Object(body), key));

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, api, shot } = w;
  page.setDefaultTimeout(30_000);
  const main = page.locator("main");
  const both = async (name: string): Promise<void> => {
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
  const says = async (what: string, re: RegExp): Promise<void> =>
    check(what, re.test((await main.innerText()).replace(/\s+/g, " ")));
  const open = async (path: string): Promise<void> => {
    const r = await page.goto(base + path);
    check("the page opens", r?.status() === 200, r?.status());
  };
  const press = async (name: RegExp): Promise<void> => {
    await main
      .getByRole("button", { name })
      .or(main.getByRole("link", { name }))
      .first()
      .click();
    await page.waitForLoadState("load");
  };

  const login = field((await api("GET", "/user")).body, "login");
  const repo = `${login}/${NAME}`;
  const agents = [`${NAME}-a`, `${NAME}-b`];
  const made: string[] = [];
  let repoMade = false;
  let keyPage: string | undefined;
  try {
    step("makes a repository and two agents that never start");
    const r = await api("POST", "/user/repos", {
      name: NAME,
      private: true,
      auto_init: true,
    });
    repoMade = r.status === 201;
    check("the repository is made", repoMade, r.status);
    for (const name of agents) {
      const a = await api("POST", "/user/agents", {
        name,
        repositories: [repo],
        role: "write",
      });
      if (a.status === 201) made.push(name);
      check("an agent is made", a.status === 201, {
        status: a.status,
        said: field(a.body, "message"),
      });
    }

    step("saves a key for both");
    await open(
      "/settings/keys/new?" +
        new URLSearchParams(
          `name=${KEY}&${agents.map((a) => `agent=${login}/${a}`).join("&")}`,
        ).toString(),
    );
    for (const a of agents) {
      const box = main.getByRole("checkbox", { name: new RegExp(a) });
      if (!(await box.isChecked())) await box.check();
    }
    await page.fill("#key-hosts", "api.example.com");
    await page.locator("[name=requests]").fill("GET /v1/tides/**");
    await page.fill("#key-key", "not-a-real-key-1");
    await press(/^Save$/);
    await page.waitForURL(/\/settings\/keys\/\d+/);
    keyPage = new URL(page.url()).pathname;
    await says("saved", /Saved\./);
    await open("/settings/keys");
    await says(
      "the list leads to every copy",
      /Find it among all keys and secrets/,
    );
    await both("keys");

    step("takes it from everyone");
    await open(keyPage);
    await says("unused, since when", /Hasn't used it since getting it/);
    await press(/^Take it from everyone/);
    await says("it says what that does", /The next use of it fails for/);
    await says("and who used it lately", /used it in the last 7 days/i);
    await both("key-asked");
    await press(new RegExp(`^Take ${KEY} from everyone`));
    await says("nobody has it now", /Nobody has it/);
    await both("key-taken");
    check(
      "Replace it comes first",
      (await page.locator("#who .key-foot a").first().innerText()).trim() ===
        "Replace it",
    );
    await press(/^Replace it$/);
    check(
      "and opens where the new key goes",
      await page.locator("#key-key").isVisible(),
    );
    await both("key-replace");
    await page.fill("#key-key", "not-a-real-key-2");
    // The form's own button: "Who has it" has a link that says the same.
    await main
      .locator("form:has(#key-key)")
      .getByRole("button", { name: /^Replace it$/ })
      .click();
    await page.waitForURL(/did=replaced/);
    await says(
      "replaced, and still nobody's",
      /Replaced\. Nobody has it until you give it/,
    );

    step("looks at who can change the repository");
    await open(`/${repo}/settings/access`);
    await says("both agents are there", new RegExp(`${NAME}-a.*${NAME}-b`));
    await both("collaborators");

    step("opens the computers");
    await open("/settings/runners");
    await both("computers");
    const computer = main.locator('a[href*="/settings/runners/computers/"]');
    if ((await computer.count()) > 0) {
      await computer.first().click();
      await page.waitForURL(/\/computers\//);
      await says("it asks whether the computer is yours", /yours\?/);
      await both("computer");
    } else check("there's a computer to open", false);
  } finally {
    step("deletes what it made");
    if (keyPage !== undefined) {
      await open(`${keyPage}?confirm=remove`);
      await press(new RegExp(`^Remove ${KEY}`));
      await says(
        "it says the key still works at its service",
        new RegExp(
          `forgotten the ${KEY} saved here, .*still works at api\\.example\\.com until`,
        ),
      );
      await both("key-removed");
      await press(/^See who had it/);
      await says(
        "the log is that key's alone",
        new RegExp(
          `Only what happened to key ${KEY}.*You replaced key ${KEY}.*${NAME}-a`,
        ),
      );
      await both("log-one-key");
      await open("/settings/keys");
      await says("the key is removed", new RegExp(`^(?!.*${KEY})`));
      await open("/settings/security-log?what=key");
      await both("log-keys");
      await open("/settings/security-log?what=key-use");
      await says("the log says who had it", new RegExp(`${NAME}-a.*${KEY}`));
      await both("log-uses");
      await open(`/search?q=${KEY}`);
      await says(
        "Search says it doesn't look in keys",
        /doesn't look in keys or secrets/,
      );
      await both("search");
    }
    for (const name of made) {
      const gone = await api(
        "DELETE",
        `/user/agents/${encodeURIComponent(`${login}/${name}`)}`,
      );
      check("the agent is revoked", gone.status === 200, gone.status);
    }
    if (repoMade) {
      const gone = await api("DELETE", `/repos/${repo}`);
      check("the repository is deleted", gone.status === 204, gone.status);
    }
  }
}
