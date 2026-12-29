// Letting only main put a site online, on a deployed githost (githost#1128): the environment and its one branch, made by
// hand in Settings, and the place for the key (docs/using/put-a-site-online.md).
// The agent is played, so no model runs. Nothing is sent to a host, and the key is made up.
//
//   LOOK_OUT=<folder> node scripts/live-here.ts scripts/walk-only-main-live.ts
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-only-main-live.ts
//
// With NEWCOMER=<folder>, somebody new gets the window at the guide's message about the key instead (scripts/newcomer.ts).
// What's saved is said at the end: right is `main` alone, and one secret.
//
// Everything it makes is named walk-main-…, and goes at the end. A new reader sees names that don't say it's a walk.
import { readFileSync } from "node:fs";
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
      step("the agent asks for the key");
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
      const guide = readFileSync(
        new URL("../docs/using/put-a-site-online.md", import.meta.url),
        "utf8",
      );
      const markdown = /\*\*3\. The key\*\*\n\n```markdown\n([\s\S]*?)```/u
        .exec(guide)?.[1]
        ?.replaceAll("<person>", me)
        .replaceAll(
          "https://<githost>/<owner>/<repository>",
          `${base}/${repo}`,
        );
      if (markdown === undefined || markdown.includes("<"))
        throw new Error("the guide's message about the key isn't as it was");
      await tool(team, await sessionToken(team, AGENT), "comment", {
        repo,
        number,
        asks: true,
        markdown,
      });
      step("somebody new has the window");
      process.env["START"] = `/${repo}/issues/${String(number)}`;
      await newcomer(w);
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
