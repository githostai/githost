// Letting only main put a site online, on a deployed githost (githost#1128): the environment, its one branch, and the
// place for the key, as an agent's messages lead there (docs/using/put-a-site-online.md, the third and the fourth).
// The agent is played, so no model runs. Nothing is sent to a host, and the key is made up.
//
//   LOOK_OUT=<folder> node scripts/live-here.ts scripts/walk-only-main-live.ts
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-only-main-live.ts
//
// With NEWCOMER=<folder>, somebody new gets the window at the third message instead (scripts/newcomer.ts), and the
// fourth comes once they've answered it. What's saved is said at the end: right is `main` alone, and one secret.
//
// Everything it makes is named walk-main-…, and goes at the end. A new reader sees names that don't say it's a walk.
import type { LiveWalk } from "./live.ts";
import newcomer from "./newcomer.ts";
import { sessionToken, tool } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

const NEW = (process.env["NEWCOMER"] ?? "") !== "";
export const minutes = NEW ? 95 : 10;

const NOW = Date.now().toString(36).slice(-3);
const TAG = NEW ? `bake-sale-${NOW}` : `walk-main-${NOW}`;
const AGENT = `cake-page-${NOW}`;

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const list = (v: unknown): readonly unknown[] =>
  Array.isArray(v) ? (v as unknown[]) : [];

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, api, step, check, shot } = w;
  page.setDefaultTimeout(30_000);
  const must = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await api(method, path, body);
    if (r.status >= 300)
      throw new Error(`${method} ${path}: ${String(r.status)}`);
    return r.body;
  };
  const four = async (name: string, at: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page
          .locator(at)
          .first()
          .evaluate("el => el.scrollIntoView({ block: 'center' })");
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };
  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${TAG}`;
  const settings = `/${repo}/settings/environments`;
  const here = `${settings}/production`;
  /** What may deploy to production: undefined while there's no such environment, null while anything may. */
  const policy = async (): Promise<unknown> => {
    const r = await api("GET", `/repos/${repo}/environments/production`);
    return r.status === 200
      ? field(r.body, "deployment_branch_policy")
      : undefined;
  };
  const named = async (): Promise<readonly unknown[]> =>
    list(
      field(
        await must(
          "GET",
          `/repos/${repo}/environments/production/deployment-branch-policies`,
        ),
        "branch_policies",
      ),
    ).map((p) => field(p, "name"));

  let made = false;
  let agent = false;
  let computer: PlayedComputer | undefined;
  try {
    step("makes a repository for the site");
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;

    if (NEW) {
      step("the agent asks for the place for the key");
      await must("PUT", `/repos/${repo}/contents/public/index.html`, {
        message: "The bake sale's page",
        content: Buffer.from(
          "<!doctype html><title>Bake sale</title>\n<h1>Bake sale</h1>\n<p>Saturday from ten until the cakes are gone.</p>\n",
        ).toString("base64"),
      });
      await must("POST", "/user/agents", {
        name: AGENT,
        repositories: [repo],
        role: "write",
      });
      agent = true;
      const number = Number(
        field(
          await must("POST", `/repos/${repo}/issues`, {
            title: "Put the bake sale's page online",
            body: "I'd like people to see this site.",
          }),
          "number",
        ),
      );
      await must("PUT", `/users/${me}/${AGENT}/goal`, {
        sentence: `${repo}#${String(number)}`,
        issue: { repository: repo, number },
      });
      // On a computer, so that the page has the agent at work, and never offers to start it for real.
      computer = await playComputer(w, me, `desk-${NOW}`);
      const { team } = computer;
      await computer.start(AGENT);
      const ask = async (markdown: string): Promise<unknown> =>
        await tool(team, await sessionToken(team, AGENT), "comment", {
          repo,
          number,
          asks: true,
          markdown,
        });
      await ask(
        `@${me} Thank you. Now a safe place here for the key you'll make next, so that only finished work can use it.

1. Open [Environments](${base}${settings}). The name is \`production\`: write it if it isn't filled in. Press **Add environment**.
2. Under **Which branches and tags**, choose **Only the branches and tags I name**. Write \`main\` in the box that appears, and press **Save**.

From then on, whatever is merged goes online by itself. If you'd rather say yes each time, add yourself there under **Who approves**.

**Is \`production\` there now, with \`main\` under it?**`,
      );
      const comments = async (): Promise<number> =>
        list(
          await must(
            "GET",
            `/repos/${repo}/issues/${String(number)}/comments?per_page=100`,
          ),
        ).filter((c) => field(field(c, "user"), "login") === me).length;
      const over = new AbortController();
      const answering = (async () => {
        while (!over.signal.aborted) {
          await new Promise((done) => setTimeout(done, 10_000));
          if ((await comments()) === 0) continue;
          await ask(
            `@${me} Now the key. Cloudflare shows it only once, so it goes straight from their page to ours.

1. Open [a new key at Cloudflare](https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%5D&name=My%20site%20from%20githost). It's filled in already. Press **Review token**, then **Create token**, and copy what it shows.
2. Open [its place here](${base}${here}/secrets/new?name=CLOUDFLARE_API_TOKEN). Its name is filled in. Paste the key under **Secret**, and press **Add secret**.

Don't send me the key: I don't need to see it.

**Is it saved?** Then I'll open the change that puts your site online. When you merge it, we'll see whether the key works, and I'll tell you either way.`,
          );
          return;
        }
      })().catch(() => {
        check("the agent's second message is sent", false);
      });
      step("somebody new has the window");
      process.env["START"] = `/${repo}/issues/${String(number)}`;
      await newcomer(w);
      over.abort();
      await answering;
      step("what they saved");
      const saved = await policy();
      const names = saved === undefined ? [] : await named();
      check("main may deploy, and nothing else", names.join() === "main", {
        policy: saved,
        names,
      });
      const secrets =
        saved === undefined
          ? []
          : list(
              field(
                await must(
                  "GET",
                  `/repos/${repo}/environments/production/secrets`,
                ),
                "secrets",
              ),
            ).map((s) => field(s, "name"));
      check(
        "the key is under its name",
        secrets.join() === "CLOUDFLARE_API_TOKEN",
        secrets,
      );
      return;
    }

    step("the first environment");
    await page.goto(base + settings);
    check(
      "the first one is offered as production, filled in",
      (await page.locator("#env-new").inputValue()) === "production",
    );
    await four("list", "#env-new");
    await page.getByRole("button", { name: "Add environment" }).click();
    await page.waitForURL((u) => u.pathname === here);
    const name = page.locator("#env-first");
    const choose = page.locator("#env-refs");
    const save = page.locator('button[value="refs"]');
    check("no name is asked for at first", !(await name.isVisible()));

    step("the choice, saved with no name");
    await choose.selectOption("patterns");
    check("the choice asks for the name at once", await name.isVisible());
    await four("chosen", "#env-refs");
    await save.click();
    await page.getByText("Nothing is saved yet").waitFor();
    const now = await policy();
    check("with no name, nothing is saved", now === null, now);
    check(
      "and it doesn't say Done",
      (await page.getByText("Done.").count()) === 0,
    );
    check(
      "the choice stays",
      (await choose.inputValue()) === "patterns" && (await name.isVisible()),
    );
    await four("unnamed", "#env-first");

    step("with main");
    await name.fill("main");
    await save.click();
    await page.getByText("Only main can deploy to production.").waitFor();
    await four("done", '[role="status"], .flash');
    const names = await named();
    check("main is saved, alone", names.join() === "main", names);
    check("no first name is asked for again", (await name.count()) === 0);

    step("the place for the key");
    await page.goto(`${base}${here}/secrets/new?name=CLOUDFLARE_API_TOKEN`);
    check(
      "the link brings the secret's name",
      (await page.locator("#secret-name").inputValue()) ===
        "CLOUDFLARE_API_TOKEN",
    );
    await four("secret", "#secret-name");
  } finally {
    step("takes away what it made");
    if (agent) {
      const r = await api("POST", `/users/${me}/${AGENT}/retire`);
      check("the agent is retired", r.status < 300, r.status);
    }
    if (made) {
      const r = await api("DELETE", `/repos/${repo}`);
      check("the repository is deleted", r.status < 300, r.status);
    }
    await computer?.remove();
  }
}
