// UI tests: build the Astro Worker, run it in workerd (one Miniflare, scripts/workers.ts) against a
// mock of the JSON API (test/mock), drive it with a real Chrome, and require every page to be axe-clean
// (WCAG 2.2 A/AA plus best practices) in both light and dark themes.
//
// The in-browser checks are opt-in: they run only with UI_TEST_BROWSER=1 (scripts/gate.ts sets it
// when the change touches pages), so a bare `node --test` starts no Chrome. Then the platform
// browser ($PROGRAM_BROWSER) when set, else a local Chrome ($CHROME_PATH or the usual install
// locations); without either they skip. UI_TEST_AXE_OFF=rule,rule turns named axe rules off.
import type { RolesHere } from "../src/lib/roles.ts";
import { stamp } from "../src/lib/flash.ts";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import type { Miniflare } from "miniflare";
import type * as Playwright from "playwright-core";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext } from "playwright-core";
import type * as Service from "@githost/auth/service";
import { makeKeys } from "../../../config/keys.ts";
import { startWorkers } from "../../../scripts/workers.ts";
import {
  AGENT_SESSION,
  RUN_SESSION,
  LIMITED_SESSION,
  CHANGEOVER_SESSION,
  SILENT_SESSION,
  SESSION,
  TOKEN,
  TOKEN_SESSION,
  mockAuth,
} from "./mock/auth-worker.ts";
import { noneRefused } from "./mock/judged-worker.ts";
import { mockRepo, seedDirectory } from "./mock/repo-worker.ts";
import { CONNECTED, gotOut, OPEN_IN_WEBKIT, unheld } from "./page-wall.ts";

const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, "..");
const require = createRequire(import.meta.url);
const playwright = () => require("playwright-core") as typeof Playwright;
/** A page with each login and path read as its text: Path's parts (components/Path.astro) joined again. */
const pathsAsText = (html: string): string =>
  html
    .replaceAll("<wbr>", "")
    .replace(/<span class="path-part">([^<]*)<\/span>/g, "$1");

// What page.evaluate() callbacks run against: the page's own globals (this tsconfig has no DOM lib).
interface PageElement {
  open: boolean;
  tagName: string;
  children: Iterable<PageElement>;
}
interface AxeNode {
  target: string[];
  failureSummary: string;
}
interface AxeViolation {
  id: string;
  impact: string;
  help: string;
  nodes: AxeNode[];
}
interface AxeResult {
  violations: AxeViolation[];
}
declare const document: {
  activeElement: { id: string } | null;
  elementFromPoint(x: number, y: number): Node | null;
  querySelectorAll(selector: string): {
    forEach(cb: (el: PageElement) => void): void;
  };
};
declare const getComputedStyle: (el: unknown) => {
  outlineStyle: string;
  position: string;
  color: string;
  backgroundImage: string;
};
declare const axe: {
  run(context: unknown, options: object): Promise<AxeResult>;
};

// The slice of jsdom the audit below uses (the package ships no types here).
interface JsdomWindow {
  document: {
    querySelector(selector: string): { textContent: string | null } | null;
    querySelectorAll(selector: string): {
      forEach(cb: (el: PageElement) => void): void;
    };
  };
  axe: { run(context: unknown, options: object): Promise<AxeResult> };
  eval(source: string): void;
  close(): void;
}
interface Jsdom {
  JSDOM: new (html: string, options: object) => { window: JsdomWindow };
  VirtualConsole: new () => object;
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return candidates.find((p) => p !== undefined && existsSync(p));
}

/** The notification page's subrequests: identify, the unread count, three Inbox reads each with the directory's names, the reader's orgs, and what waits on them to merge (the review index and its authors' and repositories' names, 3), which of the asks' repositories are archived, and which agents wait on them (whose, their owners' answers and the names). */
const SUBREQUESTS_NOTIFICATIONS = "18";

// Pages as ada sees them, signed in; "signed out" pages as a stranger does (/signin's form is
// only shown signed out: signed in, it says who you are); "joining" ones as someone new does,
// signed out with auth's join cookie, between the provider's answer and their username.
const PAGES: readonly (readonly [
  path: string,
  heading: string,
  who?: "signed out" | "joining",
])[] = [
  ["/signin", "Sign in", "signed out"],
  // Profiles as a stranger sees them: a person with a public repository, one with none, an agent.
  ["/grace", "Grace", "signed out"],
  ["/hopper", "hopper", "signed out"],
  ["/agents/acceptance/scout", "scout", "signed out"],
  // An org's people as a stranger sees them: only those who made their membership public.
  ["/orgs/acceptance/people", "Acceptance", "signed out"],
  ["/signin", "already signed in"],
  [
    "/join?provider=github&login=grace&as=grace%40example.com",
    "Welcome to",
    "joining",
  ],
  ["/join/claim?code=not-the-code", "This instance is set up"],
  ["/join/link?for=grace", "Sign in as grace"],
  ["/connect?req=r1", "Connect"],
  ["/connect?error=invalid_client", "Can't connect this app"],
  ["/settings/connections", "Connections"],
  ["/settings/security-log", "Security log"],
  ["/settings/sign-in", "Sign-in methods"],
  ["/settings/profile", "Profile"],
  ["/settings/repositories", "Repositories"],
  [
    "/orgs/acceptance/settings/repositories",
    "Deleted repositories and Projects",
  ],
  ["/orgs", "Your organizations"],
  ["/orgs/acceptance/people", "Acceptance"],
  ["/acceptance/atlas/people", "Members"],
  ["/orgs/acceptance/teams", "Acceptance"],
  ["/acceptance", "Acceptance"],
  ["/acceptance/atlas/releases", "Releases"],
  ["/acceptance/atlas/releases/tag/v0.1", "First cut"],
  ["/acceptance/atlas/actions", "All workflows"],
  ["/acceptance/atlas/actions?workflow=1&status=failure", "CI"],
  ["/acceptance/atlas/actions/runs/11", "Parse quoted fields"],
  ["/acceptance/atlas/actions/runs/12", "Read headers"],
  ["/acceptance/atlas/actions/runs/13", "Fix the docs link"],
  ["/acceptance/atlas/actions/jobs/22", "test"],
  ["/settings/runners", "Computers"],
  ["/settings/runners/r1", "laptop"],
  ["/orgs/acceptance/settings/runners", "Runners"],
  ["/orgs/acceptance/agents", "Acceptance"],
  ["/orgs/acceptance/settings/agents", "Agents"],
  ["/settings/watching", "Watching"],
  ["/settings/blocked_users", "Blocked users"],
  ["/orgs/acceptance/settings/blocked_users", "Blocked users"],
  ["/settings/notifications", "Notifications"],
  ["/settings/billing", "Billing"],
  ["/settings/billing?checkout=done", "Billing"],
  ["/settings/notifications?edit=d1", "Notifications"],
  ["/settings/notifications?confirm=remove&id=d1", "Notifications"],
  ["/orgs/acceptance/settings", "General"],
  ["/settings/codespaces", "Codespaces secrets"],
  ["/settings/codespaces?confirm=delete&name=NPM_TOKEN", "Codespaces secrets"],
  [
    "/settings/codespaces/secrets/new?name=ANTHROPIC_API_KEY&held=1&repo=acceptance/atlas&thread=acceptance/atlas%233",
    "New Codespaces secret",
  ],
  [
    "/settings/codespaces/secrets/DEPLOY_TOKEN/edit?already=1",
    "Update Codespaces secret",
  ],
  ["/orgs/acceptance/settings/secrets/actions", "Actions secrets"],
  [
    "/orgs/acceptance/settings/secrets/codespaces/new",
    "New Codespaces organization secret",
  ],
  ["/acceptance/atlas/settings/secrets/codespaces", "Codespaces secrets"],
  [
    "/acceptance/atlas/settings/secrets/actions/NPM_TOKEN",
    "Update Actions repository secret",
  ],
  ["/orgs/acceptance/settings/member-privileges", "Member privileges"],
  ["/orgs/acceptance/settings/codespaces", "Codespaces"],
  ["/orgs/acceptance/teams/core", "Acceptance"],
  ["/orgs/acceptance/invitation", "Invitation to acceptance"],
  ["/settings/tokens", "Tokens"],
  ["/settings/tokens?new=1", "Tokens"],
  ["/settings/tokens?agents=t3", "Tokens"],
  ["/settings/tokens?for=ada/builder-1", "Tokens for ada/builder-1"],
  ["/settings/tokens/ending", "Agents whose tokens end"],
  ["/orgs/acceptance/settings/agents?new=1", "Agents"],
  ["/orgs/acceptance/settings/runners/r2", "rack"],
  ["/settings/agents", "Agents"],
  ["/settings/agents?new=1", "Agents"],
  ["/settings/agents?confirm=restore&login=ada/old-bot", "Agents"],
  ["/settings/instance/sign-in?claimed=1", "Instance sign-in"],
  ["/settings/instance/organizations", "Organizations with no owner"],
  ["/settings/instance/version", "Version"],
  ["/settings/instance/stuck", "What's stuck"],
  // Home's heading is its answer: how the work is going (lib/home/answer.ts).
  ["/", "out of budget"],
  ["/repos", "Repositories"],
  ["/orgs", "Your organizations"],
  ["/organizations/new", "Create a new organization"],
  ["/new", "Create a new repository"],
  ["/new/program", "Ask for something new"],
  ["/pulls", "Pull requests"],
  ["/issues", "Issues"],
  ["/issues?filter=created&state=closed", "Issues"],
  ["/issues?filter=mentioned", "Issues"],
  ["/agents", "Agents"],
  ["/agents/ada/builder-1", "builder-1"],
  ["/agents/ada/builder-1?tab=repositories", "builder-1"],
  ["/agents/ada/builder-1?tab=activity", "builder-1"],
  ["/agents/ada/builder-1?tab=sessions", "builder-1"],
  ["/ada", "Ada Lovelace"],
  ["/ada?tab=repositories", "Ada Lovelace"],
  ["/ada?tab=activity", "Ada Lovelace"],
  ["/agents/ada/builder-1/sessions/s2", "atlas#3"],
  ["/agents/ada/builder-1/sessions/s1", "A conversation with builder-1"],
  ["/agents/ada/builder-1/sessions/s3", "atlas#13"],
  ["/agents/ada/builder-1/sessions/s4", "atlas#14"],
  ["/agents/acceptance/scout/sessions/s5", "atlas#15"],
  ["/activity", "Activity"],
  ["/notifications", "Notifications"],
  ["/notifications?view=all", "Notifications"],
  ["/notifications/42", "Message from grace"],
  ["/search?q=atlas", "Search"],
  ["/search?type=issues", "Search"],
  ["/acceptance/atlas/search?q=parse", "Search atlas"],
  ["/agents/ada/builder-1?confirm=revoke", "builder-1"],
  ["/agents/ada/builder-1?confirm=release", "builder-1"],
  ["/agents/ada/old-bot", "old-bot"],
  ["/agents/ada/x-sync", "x-sync"],
  ["/acceptance/atlas", "atlas"],
  ["/acceptance/empty-repo", "empty-repo"],
  ["/acceptance/atlas/activity", "Activity"],
  [
    "/acceptance/atlas/activity?ref=refs/heads/agents/builder-1/csv",
    "Activity",
  ],
  ["/acceptance/atlas/compare", "Compare changes"],
  ["/acceptance/atlas/compare?base=main&head=topic/000", "Compare changes"],
  [
    "/acceptance/atlas/compare?base=main&head=agents/builder-1/csv",
    "Compare changes",
  ],
  ["/acceptance/atlas/commits", "Commits"],
  [
    `/acceptance/atlas/commit/${"a1".repeat(20)}`,
    "parse: split on commas outside quotes",
  ],
  // A history pushed in one go (test/mock/repo.ts legacy): it reads old, by each commit's date.
  ["/acceptance/legacy/commits", "Commits"],
  [`/acceptance/legacy/commit/${"c3".repeat(20)}`, "Moon phases for November"],
  // A folder is the repository's page, as its front page is: its name is the h1.
  ["/acceptance/atlas/tree?ref=refs/heads/main", "atlas"],
  ["/acceptance/atlas/tree?ref=refs/heads/main&path=src", "atlas"],
  // A Markdown file opens on its preview, whose own h1 titles the page; &plain=1 is its code.
  ["/acceptance/atlas/blob?ref=refs/heads/main&path=README.md", "atlas"],
  [
    "/acceptance/atlas/blob?ref=refs/heads/main&path=README.md&plain=1",
    "README.md",
  ],
  ["/acceptance/atlas/blame?ref=refs/heads/main&path=README.md", "README.md"],
  ["/acceptance/atlas/branches", "Branches"],
  ["/acceptance/atlas/tags", "Tags"],
  ["/acceptance/atlas/pulls", "Pull requests"],
  ["/acceptance/atlas/pulls?state=all", "Pull requests"],
  ["/acceptance/atlas/pull/3", "Quote-aware CSV parsing"],
  ["/acceptance/atlas/pull/3/files", "Quote-aware CSV parsing"],
  ["/acceptance/atlas/pull/3/commits", "Quote-aware CSV parsing"],
  ["/acceptance/atlas/pull/2", "Document the parse API"],
  ["/acceptance/atlas/pull/1", "Initial parser"],
  ["/acceptance/atlas/issues", "Issues"],
  ["/acceptance/atlas/issues?state=closed", "Issues"],
  ["/acceptance/atlas/issues/new", "New issue"],
  ["/acceptance/atlas/labels", "Labels"],
  ["/acceptance/atlas/labels?new=1", "Labels"],
  ["/acceptance/atlas/labels?edit=bug", "Labels"],
  ["/acceptance/atlas/labels?q=do", "Labels"],
  ["/acceptance/atlas/milestones", "Milestones"],
  ["/acceptance/atlas/milestones?state=closed", "Milestones"],
  ["/acceptance/atlas/milestones?new=1", "New milestone"],
  ["/acceptance/atlas/milestones?edit=1", "Edit v1.0"],
  ["/acceptance/atlas/queue/main", "Merge queue for main"],
  // The Projects tab lists the repository's linked Projects.
  ["/acceptance/atlas/projects", "Projects"],
  ["/acceptance/atlas/projects/nope", "Page not found"],
  ["/acceptance/atlas/issues/5", "Empty input crashes parse()"],
  ["/acceptance/empty-repo/issues", "Issues"],
  ["/acceptance/nope", "Page not found"],
  ["/docs", "Start here"],
  ["/docs/api/auth", "Authentication"],
  ["/docs/using/ci", "Actions"],
  ["/docs/selfhost/signin", "Sign-in"],
  ["/docs/search?q=merge+queue", "Search the docs"],
  ["/docs/search?q=zzqqxx", "Search the docs"],
  ["/docs/API.md", "No docs page at this address"],
];

/** The Cookie header each kind of visitor sends. /join reads only that the join cookie is there. */
const cookiesOf = (who: (typeof PAGES)[number][2]): Record<string, string> =>
  who === "signed out"
    ? {}
    : {
        cookie:
          who === "joining"
            ? "githost_join=pending"
            : `githost_session=${SESSION}`,
      };

const chromePath = findChrome();
let server: Miniflare | undefined;
let base: string;
let browser: Browser | undefined;
let browserError = "no Chrome found (set CHROME_PATH)";

const state = join(tmpdir(), `githost-web-test-${process.pid}`);
/** sign-in info with joining closed: no provider. */
const SIGN_IN: Service.SignInInfo = {
  name: "githost",
  join: "invite",
  providers: [],
  claimOpen: false,
  machines: true,
  runner: null,
  // A host with plans, billing and machines, as githost's own is: Settings lists Billing.
  plans: [
    {
      id: "free",
      label: "Free",
      price: "Free",
      description: null,
      limits: { ciMinutes: 2000, storage: 1e9, repositories: 10, agents: null },
    },
  ],
  billing: true,
};
// Backstop: however the run ends, its persisted state goes (after() does it in order first).
process.on("exit", () => {
  try {
    rmSync(state, { recursive: true, force: true });
  } catch {}
});

before(async () => {
  execFileSync(
    process.execPath,
    [join(app, "node_modules/astro/bin/astro.mjs"), "build", "--silent"],
    {
      cwd: app,
      env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  // web in front, as the router puts it, with auth's stand-in beside it, in one Miniflare as serve
  // runs it (scripts/workers.ts). web signs its service claims with a ring of its own.
  let out = "";
  server = await startWorkers({
    workers: [
      { dir: app, text: { SERVICE_KEYS: makeKeys().service.web ?? "" } },
      mockAuth(SIGN_IN),
      mockRepo(),
    ],
    port: 0,
    persist: join(state, "workers"),
    onLog: (l) => (out += `${l}\n`),
  });
  base = (await server.ready).origin;
  await seedDirectory(server);
  // Minutes, not seconds: on a machine running many suites at once it starts slowly.
  const deadline = Date.now() + 240_000;
  for (;;) {
    try {
      // A page that makes no call.
      const res = await fetch(`${base}/manifest.webmanifest`);
      if (res.ok) break;
    } catch {}
    if (Date.now() > deadline)
      throw new Error(`the UI didn't come up:\n${out}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  const programBrowser = process.env.PROGRAM_BROWSER ?? "";
  const requireBrowser = (process.env.REQUIRE_BROWSER ?? "") !== "";
  if (process.env.UI_TEST_BROWSER !== "1") {
    // Off unless asked for (scripts/gate.ts asks when the change touches pages): no browser at
    // all, so nothing keeps the owner's display awake; the jsdom audit below still runs.
    browserError = "in-browser checks off (UI_TEST_BROWSER=1 runs them)";
  } else if (programBrowser !== "") {
    // The platform browser, a DevTools endpoint that reaches loopback: no local Chrome launch.
    const { chromium } = playwright();
    try {
      browser = await chromium.connectOverCDP(programBrowser);
    } catch (e) {
      if (requireBrowser) throw e;
      browserError = `PROGRAM_BROWSER: ${String((e as Error).message).split("\n")[0]}`;
    }
  } else if (chromePath !== undefined) {
    const { chromium } = playwright();
    try {
      browser = await chromium.launch({
        executablePath: chromePath,
        headless: true,
      });
    } catch (e) {
      // Some sandboxes (macOS Seatbelt) forbid Chromium's mach-port rendezvous. Say so; the
      // jsdom audit below still runs. Set REQUIRE_BROWSER=1 to make this fatal.
      if (requireBrowser) throw e;
      browserError = String((e as Error).message).split("\n")[0] ?? "";
      console.warn(
        `warning: Chrome would not start, skipping in-browser checks: ${browserError}`,
      );
    }
  }
});

after(async () => {
  await browser?.close();
  try {
    if (server !== undefined) await noneRefused(server);
  } finally {
    await server?.dispose();
    // The Workers' persisted state (DO and R2 storage): runs left behind fill the disk.
    rmSync(state, { recursive: true, force: true, maxRetries: 3 });
  }
});

/** The status `path` answers a signed-in reader, unredirected. */
async function statusAt(path: string): Promise<number> {
  const res = await fetch(base + path, {
    headers: { cookie: `githost_session=${SESSION}` },
    redirect: "manual",
  });
  await res.body?.cancel();
  return res.status;
}

/**
 * Make one Tenant read fail with `status` (403, 404, 503…), or put it back with null: the mock's
 * switch (mock/repo.ts FAILING), for what a page says when a read it depends on fails (githost#135).
 * `tenant` is the object's name, as `t101`; `path` the route's, as `/agents/said`.
 */
async function failRead(
  tenant: string,
  method: string,
  path: string,
  status: number | null,
): Promise<void> {
  if (server === undefined) throw new Error("the workers aren't up");
  // Through web's own binding: the mock Worker's class is what web's TenantDomain reaches.
  const ns = await server.getDurableObjectNamespace(
    "TenantDomain",
    "githost-web",
  );
  const res = await ns
    .get(ns.idFromName(tenant))
    .fetch("https://tenant/__fail", {
      method: "PUT",
      body: JSON.stringify({ method, path, status }),
    });
  assert.equal(res.status, 204);
}

void describe("server rendering", () => {
  void test("Home: what waits for you, then what comes first, then what each agent said", async () => {
    const res = await fetch(`${base}/`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const html = await res.text();
    // identify, the unread count; what's ready for her (her Inbox, her computers' questions in it), when she was last caught up, whose
    // agents she answers for; each owner's words and totals, and the owners' names (lib/home/read.ts);
    // the people named; the titles of what their goals name, in one (githost#157); her computers, since the newest
    // githost-runner is one nobody should stay behind (githost#1177). Fixed, however many agents, computers or pull
    // requests: well inside web's budget.
    const used = Number(res.headers.get("x-githost-web-subrequests"));
    assert.ok(used > 0 && used <= 19, `Home made ${String(used)} subrequests`);
    const section = (id: string) =>
      html.split(`id="${id}"`)[1]?.split("</section>")[0] ?? "";
    // No issue her agents are on is in a Project, so the goals of those she leads come after what
    // waits for her, then what it costs.
    const at = ["waiting-h", "agents-h", "spend-h"].map((id) =>
      html.indexOf(`id="${id}"`),
    );
    assert.ok(
      at.every((n, i) => n > 0 && (i === 0 || n > at[i - 1]!)),
      `sections out of order: ${at.join(",")}`,
    );
    // Each agent she leads, with its goal; one that stopped says why, and not its last words.
    assert.match(
      section("agents-h"),
      /Your agents<[\s\S]*?>ledger-bot<[\s\S]*?>Search is slow<[\s\S]*?Out of budget/,
    );
    // Its goal leads to the job: its issue, or for one in words, its page from the top (githost#267, githost#1087).
    assert.match(
      section("agents-h"),
      /class="hl-by"[^>]*>(?:You asked|Asked) <time[\s\S]*?<p class="hl-goal hl-asks"[^>]*><a href="(?:[^"]*\/issues\/\d+|\/agents\/ada\/ledger-bot)"/,
    );
    // One that waits for her is in that list alone.
    assert.doesNotMatch(section("agents-h"), />builder-1</);
    assert.doesNotMatch(section("agents-h"), /Still counting the ledger/);
    // An agent asleep on a computer that's been gone for days is named with the computer (githost#944).
    assert.match(
      section("agents-h"),
      /studio has been offline[\s\S]*?>x-sync<[\s\S]*?goes on when it's back/,
    );
    // While one of them waits for her, or for its turn after she wrote, Home asks for itself again. That's nobody
    // looking, so it leaves her last look where it is: one call fewer (githost#746).
    assert.match(html, /data-live-page data-live[ >]/);
    const again = await fetch(`${base}/`, {
      headers: {
        cookie: `githost_session=${SESSION}`,
        "sec-fetch-dest": "empty",
      },
    });
    const kept = await again.text();
    assert.equal(again.status, 200);
    assert.match(kept, /data-live-part="agents"/);
    assert.equal(
      Number(again.headers.get("x-githost-web-subrequests")),
      used - 1,
    );
    // builder-1's pull request mentions her, and it can't go on without her answer: its question, in its own words, with
    // a way to the comment it's in. Nothing asks her to review or merge it.
    const words = (id: string) =>
      section(id)
        .replace(/<[^>]+>/g, "")
        .replace(/\s+/g, " ");
    assert.match(
      words("waiting-h"),
      /builder-1 \(agent\).*“I kept one format\. Say if not\.” ?On Stream large files in acceptance\/atlas\./,
    );
    assert.match(
      section("waiting-h"),
      /href="\/acceptance\/atlas\/pull\/4\?answer=41#issuecomment-41"[^>]*>Answer there<span class="sr-only"[^>]*> builder-1, Stream large files</,
    );
    // Her laptop asks, through her Inbox, whether its agents' transcripts come to githost: a line to its own
    // page, where she chooses (githost#481). No answer here.
    assert.match(
      section("waiting-h"),
      /href="\/settings\/runners\/computers\/laptop-0001"[^>]*>Is Ada(&#39;|')s laptop yours\?<[\s\S]*?>Check<span class="sr-only"[^>]*>, Is Ada(&#39;|')s laptop yours\?</,
    );
    assert.doesNotMatch(section("waiting-h"), /method="post"[^>]*computers/);
    assert.match(
      section("waiting-h"),
      /If it(?:'|&#39;)s yours, choose whether transcripts from it come to githost\./,
    );
    assert.doesNotMatch(
      section("waiting-h"),
      />Review<span class="sr-only"[^>]*> Stream large files/,
    );
    assert.doesNotMatch(
      section("waiting-h"),
      /Merge<span class="sr-only"[^>]*> Parse quoted fields/,
    );
    // The opening line counts what the list holds, not the agents alone.
    assert.match(html, /id="waiting-h"[^>]*>Waiting for you<\/h2>/);
    assert.match(
      html,
      /href="#waiting-h"[^>]*>2\u00a0things are waiting for you</,
    );
    // What's ready to use is said beside them, with a link to wherever it stands at this width (githost#157).
    assert.match(
      html,
      /, and <\/span><a[^>]*href="#try-h"[^>]*>1\u00a0is ready to use<\/a><a[^>]*href="#try-beside-h"/,
    );
    const week = await (
      await fetch(`${base}/?since=week`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    const text = (s: string) => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
    assert.match(text(week), /In the last 7 days, 3 issues were finished\./);
    // Which leads to them (githost#1154).
    assert.match(week, /href="#done-h"[^>]*>3\s+issues were finished</);
    // The opening line is the answer: the cause first, and spend far past usual with it. One entry a
    // cause, with the one thing a person could do, never a name it can't back.
    assert.match(
      text(html.split("<h1")[1]?.split("</h1>")[0] ?? ""),
      /2 agents are out of budget\. Spend is three times the usual\./,
    );
    assert.match(
      section("wrong-h"),
      /<h3[^>]*>2 agents are out of budget<\/h3>[\s\S]*?The money comes from scout\.[\s\S]*?href="\/agents\/acceptance\/scout\?tab=sessions&(?:amp;|#38;)?fund=1"[^>]*>Fund scout</,
    );
    // It stands alone, so its act is the page's one loud button.
    assert.match(
      section("wrong-h"),
      /<a class="btn btn-sm btn-primary" href="\/agents\/acceptance\/scout\?tab=sessions&(?:amp;|#38;)?fund=1"[^>]*>Fund scout</,
    );
    assert.equal(html.match(/btn-primary/g)?.length, 1);
    // Alone, its entry keeps its own title, so it reads without the opening line above it.
    assert.match(
      section("wrong-h"),
      /<h3[^>]*>2 agents are out of budget<\/h3>/,
    );
    assert.doesNotMatch(section("wrong-h"), /<h3 class="sr-only"/);
    assert.match(
      text(section("spend-h")),
      /\$6\.30 today so far ?Three times the usual, about \$2\.00 a day/,
    );
    assert.match(
      text(section("spend-h")),
      /\$12\.50 left in your agents' budgets/,
    );
    // Its own line, each amount linked to the Usage page it's from.
    assert.match(
      text(section("spend-h")),
      /On cloud machines this month: \$4\.20 of your own and \$12\.40 for acceptance\./,
    );
    assert.match(
      section("spend-h"),
      /href="\/orgs\/acceptance\/settings\/billing#machines"/,
    );
    // What got done (githost#218), newest first, each issue with its repository and where to see what changed (home-done.test.ts
    // has the commit that was pushed); one in a repository the viewer doesn't read isn't there, title and all.
    const done = section("done-h");
    assert.match(
      html,
      /id="done-h"[^>]*>Done (?:since your last visit|lately)<\/h2>/,
    );
    assert.match(
      text(done),
      /Keep a line break inside quotes ?Finished Parse quoted newlines.*acceptance\/atlas/s,
    );
    // One that an agent closed with no change anybody knows of leads to what it said.
    assert.match(
      done,
      /href="\/acceptance\/atlas\/issues\/5#issuecomment-77"[^>]*>See what the agent said</,
    );
    // What an agent offers to try is its own sentence, with a button that says which site it opens (githost#716). One in a repository she can't read isn't named.
    assert.match(
      text(section("try-h")),
      /Ready to use ?You can read a file by its columns(?:'|&#39;) names\. ?Open on atlas\.example.*builder-1.*acceptance\/atlas#6/,
    );
    assert.match(
      section("try-h"),
      /class="btn btn-sm" href="https:\/\/www\.atlas\.example\/try"[\s\S]*?<img src="\/acceptance\/atlas\/images\/header"/,
    );
    // Said once: it isn't under Done as well (githost#1135).
    assert.doesNotMatch(done, /Read a header row/);
    // old-bot's merge finished its goal and left her something: its words from before are gone, and the box is here to
    // tick (githost#1084). Nobody waits for it, so it isn't in that list, nor counted.
    assert.match(
      text(section("still-h")),
      /Left with you.*old-bot.*The map loads at once.*You merged Cache the tiles.*so this is done\..*old-bot left you this for after the merge: ?Tell the readers ?and 1 more/,
    );
    assert.doesNotMatch(html, /when you(?:'|&#39;)re ready/);
    assert.match(
      section("still-h"),
      /<form[^>]*action="\/acceptance\/atlas\/pull\/12"[\s\S]*?name="return" value="\/"[\s\S]*?<button[^>]*value="on:3:Tell the readers"/,
    );
    // Nor is it in the first line, beside what's gone wrong: nobody leaves that thinking there's nothing to do.
    assert.doesNotMatch(
      text(html.split("<h1")[1]?.split("</h1>")[0] ?? ""),
      /left you something to do/,
    );
    assert.doesNotMatch(html, /open the vault/);
    assert.match(done, /href="\/acceptance\/atlas\/issues\/8"/);
    // What a merge did leads, by its pull request's title, and goes there (githost#1133). With no pull request the title is the
    // issue's, and the link beside it says whose it is after the words it shows.
    assert.match(
      done,
      /href="\/acceptance\/atlas\/pull\/9"[^>]*>Keep a line break inside quotes<\/a>/,
    );
    assert.match(
      done,
      />See what the agent said<span class="sr-only"[^>]*>: Find the slowest file<\/span><\/a>/,
    );
    assert.doesNotMatch(html, /Rotate the signing keys/);
    // Leaving out one the viewer can't read isn't "more": nothing more is theirs to see.
    assert.doesNotMatch(done, /All closed in/);
    // Decisions aren't a githost mechanism: none here.
    assert.doesNotMatch(html, /the secret plan|Approve the CI run/);
    // The words keep the person in charge: "needs your answer", of one that asked, is a fact about that agent.
    assert.doesNotMatch(html, /needs you\b|waiting on you\b|asked of you\b/i);
    // What the agents say is in their own words, never a list of their acts.
    assert.doesNotMatch(section("agents-h"), /(?:Lately|Since): |opened #4/);
    assert.doesNotMatch(html, /Ask to rebase|\d+ pushes?\b|merges cleanly/);
    assert.doesNotMatch(html, /Couldn't read/);
  });

  void test("Home: a read of the viewer's own agents that fails says so in its place, never that they're silent or absent", async () => {
    const home = async () => {
      const res = await fetch(`${base}/`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
      assert.equal(res.status, 200);
      const html = await res.text();
      return html.split('id="agents-h"')[1]?.split("</section>")[0] ?? "";
    };
    const heading = async () => {
      const res = await fetch(`${base}/`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
      const html = await res.text();
      return (html.split("<h1")[1]?.split("</h1>")[0] ?? "").replace(
        /<[^>]+>/g,
        "",
      );
    };
    // Who needs her comes from her own Tenant: an organization that doesn't answer leaves it as it was.
    await failRead("t1", "GET", "/agents/home", 503);
    try {
      assert.match(await heading(), /2\sagents are out of budget\./);
    } finally {
      await failRead("t1", "GET", "/agents/home", null);
    }
    // And when that read fails, the heading says so and never that none waits (githost#157).
    await failRead("t101", "GET", "/views/needs", 503);
    try {
      const says = await heading();
      assert.match(
        says,
        /Home couldn(?:'|&#39;)t read how your agents are doing just now\./,
      );
      assert.doesNotMatch(says, /None of/);
    } finally {
      await failRead("t101", "GET", "/views/needs", null);
    }
    // ada's own Tenant failing to answer her agents' words is a read that failed, not silence.
    await failRead("t101", "GET", "/agents/said", 503);
    try {
      const agents = await home();
      assert.match(
        agents,
        /Couldn't read (some of )?your agents just now\. <a href="\/"[^>]*>Reload</,
      );
      assert.doesNotMatch(
        agents,
        /No agents at work yet|Nothing new from your agents/,
      );
    } finally {
      await failRead("t101", "GET", "/agents/said", null);
    }
    assert.doesNotMatch(await home(), /Couldn't read/);
  });

  void test("an admin deletes an issue from its sidebar, and a deleted issue's page says who and offers its restore (githost#551)", async () => {
    const as = { cookie: `githost_session=${SESSION}` };
    const issue = await (
      await fetch(`${base}/acceptance/atlas/issues/5`, { headers: as })
    ).text();
    assert.match(issue, /value="delete-issue"/);
    assert.match(issue, /Delete issue/);
    const gone = await fetch(`${base}/acceptance/atlas/issues/77`, {
      headers: as,
    });
    assert.equal(gone.status, 410);
    const page = await gone.text();
    assert.match(page, /Issue #77 was deleted/);
    assert.match(page, /value="restore-issue"/);
    // ada is a person, so may also remove it for good now rather than when its window ends.
    assert.match(page, /value="purge-issue"/);
    // Its title isn't shown: that's usually why it was deleted.
    assert.doesNotMatch(page, /<h1[^>]*>[^<]*Atlas/);
  });

  void test("a description's history shows what an edit replaced, and a version can be deleted from it (githost#416)", async () => {
    const as = { cookie: `githost_session=${SESSION}` };
    const issue = await (
      await fetch(`${base}/acceptance/atlas/issues/5`, { headers: as })
    ).text();
    // The ⋯ menu on the description links its history, for who may edit it.
    const link =
      /href="([^"]*\/history\?thing=issue%2F5%2Fbody[^"]*)"[^>]*>History</.exec(
        issue,
      );
    assert.ok(link !== null, "the description's menu has History");
    const at = `${base}${(link[1] ?? "").replaceAll("&amp;", "&")}`;
    const page = await (await fetch(at, { headers: as })).text();
    assert.match(
      page,
      /History of #5&#39;s description|History of #5's description/,
    );
    assert.match(page, /Rows with quotes break\./);
    assert.match(page, /Restore this version/);
    // Deleting asks first, then the replaced text is gone.
    const asked = await (await fetch(`${at}&delete=1`, { headers: as })).text();
    assert.match(asked, /Delete version 1 from the history\?/);
    // A deleted comment is a line in the timeline, with a way back to it for who may restore it.
    assert.match(issue, /deleted their comment/);
    assert.match(
      issue,
      /href="[^"]*\/history\?thing=comment%2F77[^"]*"[^>]*>Restore it from its history</,
    );
    // A new title links the titles before it, and a restore says what came back.
    assert.match(
      issue,
      /href="[^"]*\/history\?thing=issue%2F5%2Ftitle[^"]*"[^>]*>Title history</,
    );
    assert.match(issue, /restored an earlier description/);
    const done = await fetch(at, {
      method: "POST",
      body: new URLSearchParams({ action: "delete-version", version: "1" }),
      headers: {
        ...as,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(done.status, 303);
    // The outcome shows only after githost's own redirect, which stamps it in a cookie.
    const flashed =
      /githost_flash=[^;]*/.exec(done.headers.get("set-cookie") ?? "")?.[0] ??
      "";
    const after = await (
      await fetch(new URL(done.headers.get("location") ?? "", base), {
        headers: { cookie: `${as.cookie}; ${flashed}` },
      })
    ).text();
    assert.match(after, /Version 1 is deleted from the history\./);
    assert.doesNotMatch(after, /Rows with quotes break\./);
  });

  void test("a label's history shows the label, never the JSON it's kept as (githost#416)", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/history?thing=label/4`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(page, /Quotes and escapes/);
    assert.match(page, /before version 2 was restored/);
    assert.match(page, />\s*quoting\s*</);
    assert.doesNotMatch(page, /(?:"|&quot;|&#34;)color(?:"|&quot;|&#34;):/);
  });

  void test("a discarded review's notice links its history, to restore it (githost#416)", async () => {
    const at = `${base}/acceptance/atlas/pull/2`;
    const done = await fetch(at, {
      method: "POST",
      body: new URLSearchParams({ action: "discard-review", pending: "9" }),
      headers: {
        cookie: `githost_session=${SESSION}`,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(done.status, 303);
    const flashed =
      /githost_flash=[^;]*/.exec(done.headers.get("set-cookie") ?? "")?.[0] ??
      "";
    const page = await (
      await fetch(new URL(done.headers.get("location") ?? "", base), {
        headers: { cookie: `githost_session=${SESSION}; ${flashed}` },
      })
    ).text();
    assert.match(page, /Review discarded, and nobody saw it\./);
    assert.match(
      page,
      /href="[^"]*\/history\?thing=pending%2F9[^"]*"[^>]*>Restore it</,
    );
  });

  void test("/issues lists your issues across repositories, by whose they are (githost#359)", async () => {
    const get = async (path: string) =>
      (
        await fetch(`${base}${path}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    // ada opened atlas#5 and nobody is assigned to it: Created lists it, Assigned (the default) doesn't.
    const created = await get("/issues?filter=created");
    assert.match(created, /Quoted newlines split rows/);
    assert.match(created, /href="[^"]*atlas\/issues\/5"/);
    assert.match(created, /aria-current="page"[^>]*>(?:<[^>]+>)*Created/);
    assert.doesNotMatch(created, /Parse quoted fields/); // a pull request
    // Everything counted is on the page, so there's nothing older to go to.
    assert.doesNotMatch(created, />\s*Older\s*</);
    // Without a count, nobody can say so, and the way on stays.
    assert.match(
      await get("/issues?filter=created&state=closed"),
      />\s*Older\s*</,
    );
    const assigned = await get("/issues");
    assert.doesNotMatch(assigned, /Quoted newlines split rows/);
    assert.match(assigned, /No open issues assigned to you/);
    assert.match(
      assigned,
      /href="\/search\?q=is%3Aissue\+is%3Aopen\+assignee%3A%40me&amp;type=issues"/,
    );
  });

  void test("a list across repositories that leaves some out says so and where to look (githost#839)", async () => {
    const get = async (path: string) =>
      (
        await fetch(`${base}${path}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    const said =
      /This list covers the 1,000 repositories pushed to most recently under each person or organization, and you can read more\./;
    for (const [path, at, search] of [
      [
        "/pulls",
        "after",
        /<a href="\/search\?q=is%3Apr\+is%3Aopen&amp;type=issues"/,
      ],
      [
        "/issues",
        "after",
        /<a href="\/search\?q=is%3Aissue\+is%3Aopen\+assignee%3A%40me&amp;type=issues"/,
      ],
      [
        "/search?q=rows&type=issues",
        "cursor",
        /add <code>repo:<\/code> and its name to\s+the search/,
      ],
    ] as const) {
      const whole = await get(path);
      assert.doesNotMatch(whole, /This list covers the/, path);
      const held = await get(
        `${path}${path.includes("?") ? "&" : "?"}${at}=c1.held`,
      );
      assert.match(held, said, path);
      assert.match(held, search, path);
      assert.doesNotMatch(held, /Possibly incomplete/, path);
    }
    // What is about the viewer has a list of its own, from many more repositories.
    assert.match(
      await get("/pulls?after=c1.held"),
      /What <a href="[^"]*involves%3A%40me[^"]*">involves you<\/a> has a list of its own/,
    );
  });

  void test("an agent's page says it couldn't read what the agent is on, never that it has nothing to say (githost#135)", async () => {
    const get = async (path: string) =>
      (
        await fetch(`${base}${path}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    // ada answers for builder-1: its home refusing her its stream is a read that failed.
    await failRead("t101", "GET", "/timeline", 403);
    await failRead("t101", "GET", "/views/repos", 403);
    try {
      const page = await get("/agents/ada/builder-1");
      assert.match(
        page,
        /Couldn't read what builder-1 is on just now\. <a href="\/agents\/ada\/builder-1"[^>]*>Reload<\/a>/,
      );
      assert.doesNotMatch(page, /hasn't said what it's on/);
      const repos = await get("/agents/ada/builder-1?tab=repositories");
      assert.match(
        repos,
        /Couldn't read builder-1(?:'|&#39;)s repositories just now/,
      );
      assert.doesNotMatch(repos, /No repositories you can see/);
    } finally {
      await failRead("t101", "GET", "/timeline", null);
      await failRead("t101", "GET", "/views/repos", null);
    }
    // Put back, the On card is there again.
    assert.doesNotMatch(
      await get("/agents/ada/builder-1"),
      /Couldn't read what builder-1 is on/,
    );
  });

  void test("a page whose read failed says so, and never that there's nothing or that it isn't theirs (githost#135)", async () => {
    const get = async (path: string) => {
      const res = await fetch(`${base}${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
      assert.equal(res.status, 200, path);
      return res.text();
    };
    /** The page at `path` while each of `reads` (an object, a method and a path) answers `status`. */
    const failing = async (
      path: string,
      status: number,
      ...reads: readonly (readonly [string, string, string])[]
    ) => {
      for (const [on, method, at] of reads)
        await failRead(on, method, at, status);
      try {
        return await get(path);
      } finally {
        for (const [on, method, at] of reads)
          await failRead(on, method, at, null);
      }
    };
    const listing = ["t101", "GET", "/agents/listing"] as const;
    // Agents: refused and failed alike, for all of them and for her own.
    for (const status of [403, 404, 503]) {
      const own = await failing("/agents?mine=1", status, listing);
      assert.match(own, /couldn(?:'|&#39;)t be read just now/);
      assert.doesNotMatch(own, /You have no agents/);
    }
    const all = await failing(
      "/agents",
      503,
      ["t101", "GET", "/agents/said"],
      listing,
    );
    assert.match(all, /couldn(?:'|&#39;)t be read just now/);
    assert.doesNotMatch(all, /You have no agents/);
    // Hers to read, so refused is a read that failed, never "Only those who answer for ada's agents".
    const tree = await failing("/agents/tree?mine=1", 403, listing);
    assert.match(tree, /Couldn't read your agents just now/);
    assert.doesNotMatch(tree, /Only those who answer|No agents/);
    const stopped = await failing("/agents/stopped?mine=1", 403, listing);
    assert.match(
      stopped,
      /Couldn't read which of your agents aren(?:'|&#39;)t running just now/,
    );
    assert.doesNotMatch(stopped, /Only those who answer|No agent has stopped/);
    // Search: whether an agent has the name isn't known.
    const found = await failing("/search?q=builder", 503, [
      "t101",
      "GET",
      "/views/sources",
    ]);
    assert.match(found, /Couldn't read which agents “builder” finds/);
    // Who has access, for whoever manages it: neither "nobody invited" nor "only administrators see".
    const access = await failing(
      "/acceptance/atlas/settings/access",
      403,
      ["t1", "GET", "/reach/invitations"],
      ["t1", "GET", "/reach/repos/7/teams"],
    );
    assert.match(access, /Couldn't read who is invited just now/);
    assert.match(access, /Couldn't read which of acceptance(?:'|&#39;)s teams/);
    assert.doesNotMatch(access, /Only the repository's administrators see/);
    // Whether an agent can work here isn't known, so nobody is sent to give one access first.
    const mods = await failing("/acceptance/atlas/mods", 503, [
      "code",
      "GET",
      "/reads/assignable",
    ]);
    const words = (mods.split("<h1")[1] ?? "")
      .replace(/<(style|script)[\s\S]*?<\/\1>/g, "")
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .slice(0, 3000);
    assert.match(words, /What should happen, and when\?/);
    assert.doesNotMatch(words, /give an agent access to this repository/);
    // The mods themselves, which the mock has none of to give: never "none here yet".
    assert.match(words, /Couldn't read this repository(?:'|&#39;)s mods/);
    assert.doesNotMatch(words, /none here yet|No mods here/);
    // A codespace deleted takes files in no repository with it: unread, the question says there may be some.
    assert.match(
      await get(`/codespaces?ask=delete&name=probe-${"9".repeat(16)}`),
      /Files in no repository:<\/strong> couldn't be read just now, so there may be some/,
    );
  });

  void test("what an agent asks to run is shown whole and answered on its page (githost/githost#841)", async () => {
    const at = "/agents/ada/builder-1?question=q2";
    const cookie = `githost_session=${SESSION}`;
    // Its words, without the spans that keep a name on one line and mark a command's parts.
    const read = async (): Promise<string> =>
      (
        await (await fetch(`${base}${at}`, { headers: { cookie } })).text()
      ).replace(/<\/?span[^>]*>/g, "");
    const page = await read();
    assert.match(
      page,
      /id="question"[\s\S]*?builder-1 wants to run a command[\s\S]*?git push origin index-speed[\s\S]*?>Allow once<[\s\S]*?Don(?:'|&#39;)t allow…/,
    );
    const press = async (answer: string): Promise<string> => {
      const res = await fetch(`${base}/agents/ada/builder-1`, {
        method: "POST",
        redirect: "manual",
        headers: { cookie, origin: base },
        body: new URLSearchParams({
          question: "q2",
          read: "digest-q2",
          answer,
        }),
      });
      assert.equal(res.status, 303);
      return res.headers.get("location") ?? "";
    };
    assert.equal(await press("allow"), `${at}#question`);
    // Pressed is never "Allowed", and a second press changes nothing.
    const sent = await read();
    assert.match(sent, /Sending the answer to builder-1…/);
    assert.doesNotMatch(sent, />Allow once<|Allowed\./);
    assert.equal(await press("refuse"), `${at}&tried=1#question`);
  });

  void test("what an agent said or read links to that moment in its conversation (githost#801)", async () => {
    const page = await (
      await fetch(`${base}/agents/ada/builder-1`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    const links = [
      ...page.matchAll(
        /href="\/agents\/ada\/builder-1\/sessions\/(\w+)\?at=\d+&(?:#38;|amp;)?of=(\w+)#tx-here"/g,
      ),
    ].map((m) => `${m[1] ?? ""} ${m[2] ?? ""}`);
    assert.ok(links.includes("s2 status"), links.join());
    assert.ok(links.includes("s2 message"), links.join());
  });

  void test("following a link to sessions you can't see says so, not that there are none", async () => {
    const page = await (
      await fetch(`${base}/agents/ada/x-sync?tab=sessions`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(page, /You can(?:'|&#39;)t see \S+(?:'|&#39;)s sessions/);
    assert.doesNotMatch(page, /No sessions yet/);
  });

  void test("a repository's labels and milestones: listed, made, changed and deleted from their own pages, reached from Issues and Pull requests", async () => {
    const headers = { cookie: `githost_session=${SESSION}`, origin: base };
    const get = (path: string) =>
      fetch(`${base}${path}`, { headers, redirect: "manual" });
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers,
        redirect: "manual",
      });
    const L = "/acceptance/atlas/labels";
    const M = "/acceptance/atlas/milestones";
    // Both lists link to both pages.
    for (const list of [
      "/acceptance/atlas/issues",
      "/acceptance/atlas/pulls",
    ]) {
      const page = await (await get(list)).text();
      assert.match(page, new RegExp(`href="${L}"`));
      assert.match(page, new RegExp(`href="${M}"`));
    }
    // Labels: each with its color and a link to what it's on; triage edits and deletes, asking first. A fixed number of reads.
    const labels = await get(L);
    assert.equal(labels.status, 200);
    assert.ok(Number(labels.headers.get("x-githost-web-subrequests")) <= 8);
    const lp = await labels.text();
    assert.match(
      lp,
      /href="\/acceptance\/atlas\/issues\?label=bug&(?:amp;)?state=all"/,
    );
    assert.match(lp, /atlas\/search\?q=label%3Abug&(?:amp;|#38;)?type=pulls"/);
    assert.match(lp, /aria-label="Edit bug"/);
    assert.match(lp, /New label/);
    assert.match(
      await (await get(`${L}?confirm=delete&name=bug`)).text(),
      /Delete bug\?[\s\S]*?It comes off every issue and pull request it(?:'|&#39;)s on/,
    );
    assert.match(
      await (await get(`${L}?edit=bug`)).text(),
      /aria-label="Change bug"[\s\S]*?value="#d73a4a"/,
    );
    const made = await post(L, {
      action: "save",
      name: "triage",
      color: "#1D76DB",
      description: "",
    });
    assert.equal(made.status, 303);
    assert.match(made.headers.get("location") ?? "", /done=triage\+is\+made/);
    // A name that's taken comes back as typed, with repo's reason.
    const taken = await post(L, {
      action: "save",
      was: "bug",
      name: "docs",
      color: "d73a4a",
    });
    assert.equal(taken.status, 422);
    assert.match(
      await taken.text(),
      /Not saved\.[\s\S]*?A label named docs is already here\.[\s\S]*?value="docs"/,
    );
    assert.equal(
      (await post(L, { action: "save", name: "x", color: "blue" })).status,
      422,
    );
    assert.match(
      (await post(L, { action: "delete", was: "bug" })).headers.get(
        "location",
      ) ?? "",
      /done=bug\+is\+deleted/,
    );
    // One deleted lately is under the list, its Restore its history's page.
    assert.match(
      lp,
      /Recently deleted[\s\S]*?wontfix[\s\S]*?history\?thing=label%2F9/,
    );
    // Milestones: open and closed with their counts, how far along each is, and the acts for triage.
    const ms = await get(M);
    assert.equal(ms.status, 200);
    assert.ok(Number(ms.headers.get("x-githost-web-subrequests")) <= 9);
    const mp = await ms.text();
    assert.match(mp, /v1\.0[\s\S]*?No due date[\s\S]*?0% complete<\/strong>/);
    // Counts take in pull requests, so each kind has its own link, to where it's listed.
    assert.match(mp, /1 open<[\s\S]*?0 closed</);
    assert.match(
      mp,
      /atlas\/search\?q=milestone%3Av1\.0&(?:amp;|#38;)?type=pulls"/,
    );
    assert.match(
      mp,
      /Recently deleted[\s\S]*?v0\.5[\s\S]*?history\?thing=milestone%2F9/,
    );
    assert.doesNotMatch(mp, /v0\.9/);
    // Due January 15 is due January 15 to a reader west of UTC too, where that day hasn't begun when UTC's has.
    const west = await fetch(`${base}${M}?state=closed`, {
      headers: { cookie: `${headers.cookie}; tz=America%2FLos_Angeles` },
    });
    assert.match(await west.text(), /v0\.9[\s\S]*?Due by Jan 15, 2031</);
    assert.match(
      await (await get(`${M}?state=closed`)).text(),
      /v0\.9[\s\S]*?value="reopen"/,
    );
    assert.match(
      await (await get(`${M}?confirm=delete&number=1`)).text(),
      /Delete v1\.0\?[\s\S]*?The issue or pull request in it stays, with no milestone/,
    );
    assert.match(await (await get(`${M}?edit=1`)).text(), /value="v1\.0"/);
    assert.match(
      (
        await post(M, {
          action: "save",
          title: "v2.0",
          due: "2027-03-31",
          description: "",
        })
      ).headers.get("location") ?? "",
      /done=v2\.0\+is\+made/,
    );
    assert.equal(
      (
        await post(M, {
          action: "save",
          title: "v2.0",
          due: "March",
          description: "",
        })
      ).status,
      422,
    );
    assert.match(
      (
        await post(M, { action: "close", number: "1", said: "v1.0" })
      ).headers.get("location") ?? "",
      /done=v1\.0\+is\+closed/,
    );
    assert.match(
      (
        await post(M, { action: "delete", number: "1", said: "v1.0" })
      ).headers.get("location") ?? "",
      /done=v1\.0\+is\+deleted/,
    );
  });

  void test("an agent whose person left its organization is taken over from its page, and starts afresh once pressed (githost#835)", async () => {
    const get = (path: string) =>
      fetch(`${base}${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const at = "/agents/acceptance/tidy";
    const page = await (await get(at)).text();
    assert.match(
      page,
      /hopper is no longer in acceptance, so tidy can do nothing there\./,
    );
    assert.match(page, /href="\/agents\/acceptance\/tidy\?confirm=take#take"/);
    // Nothing starts it until it answers to somebody.
    assert.doesNotMatch(page, /Start it again…/);
    assert.doesNotMatch(page, /has nothing to do yet/);
    // One who may not know why is told who does.
    const member = await (
      await fetch(`${base}${at}`, {
        headers: { cookie: `githost_session=${AGENT_SESSION}` },
      })
    ).text();
    assert.match(
      member,
      /An <a href="\/orgs\/acceptance\/people"[^>]*>owner of acceptance<\/a> can see why\./,
    );
    assert.doesNotMatch(member, /hopper is no longer in acceptance/);
    assert.match(
      page,
      /tidy reads this once somebody has taken tidy over and started it\./,
    );
    const asked = await (await get(`${at}?confirm=take`)).text();
    assert.match(asked, /Take over tidy\?/);
    assert.match(
      asked,
      /You can(?:'|&#39;)t open tidy(?:'|&#39;)s earlier conversations on githost, but tidy can still look them up/,
    );
    // Its tokens that ada didn't make end with it, by name.
    assert.match(
      asked,
      /This token ends:<\/strong> deploy-script \(last used <time[\s\S]*?Anything that uses (?:one|that token) stops until you give it a new token\./,
    );
    assert.doesNotMatch(asked, /ada-made/);
    const took = await fetch(`${base}${at}`, {
      method: "POST",
      body: new URLSearchParams({ action: "take" }),
      headers: {
        cookie: `githost_session=${SESSION}`,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(took.status, 303);
    assert.match(
      new URL(took.headers.get("location")!, base).searchParams.get("done")!,
      /^tidy answers to you now\. .* Ended: deploy-script\.$/,
    );
    const mine = await (await get(at)).text();
    assert.doesNotMatch(mine, /no longer in acceptance/);
    assert.match(mine, /Start it again…/);
    assert.match(mine, /tidy begins a fresh conversation, on the same goal\./);
  });

  void test("an agent's page reads auth, its home and the merged reads; it's revoked behind a confirmation, and its tokens are managed in Settings", async () => {
    const as = (session: string) => ({ cookie: `githost_session=${session}` });
    const get = (path: string, session = SESSION) =>
      fetch(`${base}${path}`, { headers: as(session), redirect: "manual" });
    const res = await get("/agents/ada/builder-1");
    assert.equal(res.status, 200);
    // The directory, then its Account, tree, sessions, budget, tokens, runners, repositories and
    // activity together, with what a stop put down (its home answers 404 when it isn't stopped),
    // then names and repositories, then which the viewer reads; and the shell. Its stream is read
    // beside its activity (program#379), and what it may use (its keys, the viewer's Claude login) 2,
    // and what its statuses name 1.
    assert.ok(Number(res.headers.get("x-githost-web-subrequests")) <= 21);
    const page = await res.text();
    // First, what it's on: its newest status as it wrote it, what it points to and when, and its
    // session's state beside it, before the note box and the stream.
    const on = page.slice(
      page.indexOf('id="on-h"'),
      page.indexOf('id="stream-h"'),
    );
    assert.match(
      on,
      /Making a note\u2019s link open the file it names, at its line[\s\S]*?<a href="\/acceptance\/atlas\/issues\/3"[\s\S]*?Search is slow<[\s\S]*?#3<[\s\S]*? · Open</,
    );
    assert.doesNotMatch(on, /Assuming/);
    // ada's notes since the status before it sit on the card, each with whether it heard them, and
    // that earlier status under them, in gray; the note box is on the card too.
    assert.match(
      on,
      /You<\/strong>, <time[^>]*>[^<]*<\/time>: Leave the reload retries for tomorrow\.[\s\S]*?Not read yet\. It reads this after the step it(?:'|&#39;)s on\./,
    );
    // One sent through a program of theirs says so, quietly after them (githost#112).
    assert.match(
      on,
      /You<\/strong> <span class="via"[^>]*>via “agent-programs”<\/span>, <time[^>]*>[^<]*<\/time>: Is the index still slow to load\?[\s\S]*?Read(?:<\/a>)? <time/,
    );
    assert.match(
      on,
      /class="on-before"[^>]*><time[^>]*>[^<]*<\/time>: Making the index load faster/,
    );
    // What it may do: its role in each repository, taken away in place, and whether it starts agents.
    const may = page.split('id="may-h"')[1]?.split("</section>")[0] ?? "";
    assert.match(may, /Works in the repositories below\./);
    assert.match(
      may,
      />acceptance\/atlas<\/a>[\s\S]*?Read<[\s\S]*?aria-label="Take away… acceptance\/atlas from builder-1"/,
    );
    assert.match(may, /Can make agents, and start and steer them/);
    assert.match(may, /href="[^"]*\?starts=1#starts"[^>]*>\s*Change…/);
    // With the form open, its Save is the page's one loud button: the form awaits an answer, so
    // button.css draws the message box's Send as an ordinary one (docs/contributing/ui.md).
    const open = await (await get("/agents/ada/builder-1?starts=1")).text();
    assert.match(
      open,
      /class="btn btn-primary"[^>]*name="action" value="starts"|name="action" value="starts"[^>]*class="btn btn-primary"/,
    );
    assert.match(open, /<form id="starts"[^>]*data-awaits/);
    assert.doesNotMatch(page, /<form id="starts"/);
    // And what it lets it start agents on (githost#236).
    assert.match(
      may,
      /Can start agents on Sonnet 5\.5 and Haiku 5\.5, up to high effort\./,
    );
    // Words to it: a message by default, or a comment on atlas#3, where its status says the work is.
    assert.match(on, /role="tab"[^>]*aria-selected="true"[^>]*>Message</);
    assert.match(
      on,
      /role="tab"[^>]*>Comment on #3 <small[^>]*>\((anyone can read it|not private)\)<\/small></,
    );
    // What the viewer asked it for comes first, in their words; opened, its issue and its brief.
    assert.match(
      page,
      /class="al-words"[^>]*>Atlas(?:'|&#39;)s index loads in under a second</,
    );
    assert.match(page, /Set by you/);
    assert.match(
      page,
      /class="goal-body markdown"[^>]*><p>Measure first\.\nThen fix/,
    );
    // Its goal is changed under it, session or not, brief and all (GoalForms).
    assert.match(page, /id="goal"[\s\S]*?Change goal…[\s\S]*?value="goal-set"/);
    // …and only there: the header doesn't offer it a second time.
    assert.doesNotMatch(
      page,
      /<a [^>]*href="[^"]*goal=1[^"]*"[^>]*>(?:(?!<\/a>)[\s\S])*Change goal/,
    );
    // Where its goal stands, in words: who said not yet to it, when, and why (its reason's first line).
    const ledger = await (await get("/agents/ada/ledger-bot")).text();
    // It has stopped, and what it said as it did is newer than any status: that leads its card (githost#157).
    assert.match(ledger, /What ledger-bot said last/);
    assert.match(ledger, /the March file has two totals/);
    assert.match(
      ledger.replace(/<[^>]+>/g, ""),
      /You said not yet [^:]*: “The refunds aren(?:'|&#39;)t in it yet\.”/,
    );
    // The timer it set itself brings it back, with what it's to do then (githost#861).
    assert.match(
      ledger.replace(/<[^>]+>/g, ""),
      /Wakes (?:at|on) [^:]+:\d\d [AP]M: Check whether the nightly build passed/,
    );
    // It said it can't go on without her answer: that's its state, never "Resting", with its words under
    // it, and her box to answer in; whole below, drawn as it wrote them (#653).
    assert.match(
      ledger,
      /id="ah-state"[^>]*>(?:<svg[\s\S]*?<\/svg>)?Waiting for you</,
    );
    assert.doesNotMatch(ledger, /Resting/);
    assert.match(
      ledger,
      /<a href="#said-l2"[^>]*>Wrote to you<\/a>[\s\S]*?<q[^>]*>The ledger is balanced, but I can(?:'|&#39;)t push it: acceptance\/atlas refuses my push\. What I need from you: a role there that can write, and one that can open pull requests\.<\/q>/,
    );
    assert.match(
      ledger,
      /id="said-l2"[\s\S]*?<strong>What I need from you:<\/strong>/,
    );
    // What it said in its session is under the message it answers: first and last, and the way to the rest (githost#874).
    assert.match(
      ledger,
      /Balance March, then open a pull request\.[\s\S]*?data-answer[\s\S]*?I(?:'|&#39;)ll start with March\.[\s\S]*?March is <strong>balanced<\/strong>\. Its largest line is…[\s\S]*?<a href="\/agents\/ada\/ledger-bot\/sessions\/s14\?at=\d+&(?:amp;|#38;)?of=answer#tx-here"[^>]*>Read the rest<\/a>/,
    );
    assert.doesNotMatch(ledger, /Waiting for an answer from/);
    // Never an empty reason: it would stand where the words for why an agent isn't working go (#470).
    assert.doesNotMatch(ledger, /<p class="on-why"[^>]*>\s*<\/p>/);
    // Its answer is the way on: a wake without one would only spend.
    assert.match(ledger, /<a [^>]*href="#write-text"[^>]*>[\s\S]*?Answer/);
    assert.match(ledger, /id="write-text"/);
    assert.doesNotMatch(ledger, /value="wake"/);
    // It works in ada's codespace: its page opens its place there, and its session's page names it.
    assert.match(
      ledger,
      /href="\/codespaces\/harbor-2222222222222222\?agent=ada\/ledger-bot"[^>]*>[\s\S]{0,1500}?<\/svg>Open in harbor<\/a>/,
    );
    assert.match(
      await (await get("/agents/ada/ledger-bot/sessions/s14")).text(),
      /<dt[^>]*>Codespace<\/dt><dd[^>]*><a href="\/codespaces\/harbor-2222222222222222\?agent=ada\/ledger-bot"[^>]*>harbor<\/a>/,
    );
    // The Claude app can't reach builder-1: said where Talk live would be, with what mends it.
    assert.match(
      await (await get("/agents/ada/builder-1")).text(),
      /The Claude app can(?:'|&#39;)t reach it, since <time[\s\S]*?<a href="[^"]*confirm=renew#renew"[^>]*>start it on a fresh conversation<\/a>/,
    );
    // How its machine's setup went, and that its repository chose the size.
    const builder = await (await get("/agents/ada/builder-1")).text();
    assert.match(builder, /postCreateCommand failed, so the rest of/);
    assert.match(
      builder,
      /<dt[^>]*>Settings<\/dt><dd[^>]*>This repository(?:'|&#39;)s Claude Code settings aren(?:'|&#39;)t used, because/,
    );
    assert.match(
      builder,
      /4 vCPU, 12 GiB memory, 20 GB disk, as its repository/,
    );
    // On its other pages, the state alone: the message is on this one.
    const itsSessions = await (
      await get("/agents/ada/ledger-bot?tab=sessions")
    ).text();
    assert.match(itsSessions, /Waiting for you</);
    // Its session's row names their codespace too.
    assert.match(itsSessions, /<span[^>]*>on harbor<\/span>/);
    assert.doesNotMatch(itsSessions, /#said-l2/);
    // Taking its budget away says what it spends from then: a person made it, so nothing limits it.
    const without = await (
      await get("/agents/ada/builder-1?tab=sessions&confirm=unbudget")
    ).text();
    assert.match(
      without,
      /id="unbudget"[\s\S]*Nothing limits what builder-1 spends once this budget is gone\.[\s\S]*value="unbudget"/,
    );
    // Its Fund form names the funding, afresh each time it's drawn, so one form adds its money once (#650).
    const fundForm = async () =>
      /name="once"[^>]* value="([^"]+)"/.exec(
        await (await get("/agents/ada/builder-1?tab=sessions&fund=1")).text(),
      )?.[1];
    const drawn = await fundForm();
    assert.match(drawn ?? "", /^[0-9a-f-]{36}$/);
    assert.notEqual(await fundForm(), drawn);
    let flashed = "";
    const fund = async (once: string, amount: string) => {
      const r = await fetch(`${base}/agents/ada/builder-1?tab=sessions`, {
        method: "POST",
        body: new URLSearchParams({ action: "fund", amount, once }),
        headers: {
          ...as(SESSION),
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
      assert.equal(r.status, 303);
      flashed =
        /githost_flash=[^;]*/.exec(r.headers.get("set-cookie") ?? "")?.[0] ??
        "";
      return new URL(r.headers.get("location") ?? "", base).searchParams;
    };
    assert.match(
      (await fund("a-new-one", "5")).get("done") ?? "",
      /^Funded \$5/,
    );
    assert.match(
      (await fund("sent-before", "5")).get("done") ?? "",
      /^\$5\.00 was added once\. That form was sent again, and that added nothing more\. It has \$10\.00 left now\.$/,
    );
    const other = await fund("sent-before", "7");
    assert.match(
      other.get("done") ?? "",
      /^That form had added its money, so it wasn(?:'|&#39;)t added again\.$/,
    );
    assert.equal(other.get("fund"), "1");
    // The refusal is in the fresh form, with what's left, once, and takes the focus.
    const fresh = await fetch(
      `${base}/agents/ada/builder-1?${other.toString()}`,
      {
        headers: { cookie: `${as(SESSION).cookie}; ${flashed}` },
        redirect: "manual",
      },
    );
    assert.equal(fresh.status, 200);
    const again = await fresh.text();
    assert.match(
      again,
      /id="fund"[\s\S]*?data-focus-on-load[\s\S]*?Already added\.[\s\S]*?it wasn(?:'|&#39;)t added again\. ada\/builder-1 has \$5\.00 left\. To add more, say how much below\./,
    );
    assert.equal(again.split("added again").length, 2);
    // One that has a budget isn't offered another: Fund… adds to it.
    assert.doesNotMatch(without, /Give it a budget…/);
    // What it's for, above its goal and apart from it; its form says who can read it.
    assert.match(
      ledger,
      /class="wf-bio"[^>]*>Keeps the books balanced\.<[\s\S]*class="goal-label"/,
    );
    assert.match(
      ledger,
      /name="bio"[^>]*value="Keeps the books balanced\."[\s\S]*Anyone can read it, signed in or not/,
    );
    assert.doesNotMatch(ledger, /See the March sheet/);
    // Who else reads a message: everyone above it, by name, the viewer left out.
    // Each name its own span, so a hyphen never breaks it: read as text.
    assert.match(
      on.replace(/<[^>]+>/g, ""),
      /Only you and builder-1 can read this\.|Only you, builder-1[^.]* and [^.]+ can read this\./,
    );
    assert.match(on, /value="message"[^>]*>[\s\S]*?Send/);
    assert.match(on, /name="number" value="3"/);
    assert.match(on, /value="comment"[^>]*>[\s\S]*?Comment/);
    // Then its stream, newest first (program#384): its answer to her, back at work after its
    // limit, renewed, and s2's start. What the card shows isn't said again.
    const stream = page.slice(
      page.indexOf('id="stream-h"'),
      page.indexOf('id="started-h"'),
    );
    // What it hasn't heard is on the card, beside each note: the stream doesn't count it again.
    assert.doesNotMatch(stream, /not read yet/);
    // It agrees with its card: s2 runs, after s1 was renewed into it.
    assert.match(stream, /Ended for a fresh session/);
    assert.match(stream, /Began a new conversation/);
    assert.doesNotMatch(stream, /Stopped/);
    assert.doesNotMatch(stream, /Leave the reload retries/);
    assert.match(
      stream,
      /builder-1<\/strong> wrote to you[\s\S]*?The index loads in 4 s now\./,
    );

    assert.doesNotMatch(stream, /open the file it names/);
    assert.doesNotMatch(stream, /Assuming/);
    assert.match(stream, /Waiting for its Claude usage limit to reset/);
    assert.doesNotMatch(stream, /Making the index load faster/);
    // The header (j3-agent): its name, its state in one line; it's ada's own, so no "for ada".
    assert.match(page, /<h1 class="ah-name"[^>]*>builder-1/);
    // In the person's terms (githost#145): Working on its goal, never the machine's Running.
    assert.match(
      page,
      /class="ah-state"[\s\S]*?>Working<[\s\S]*?on <a href="\/acceptance\/atlas\/issues\/\d+"/,
    );
    assert.doesNotMatch(page, /Made by/);
    assert.ok(page.indexOf('class="ah-name"') < page.indexOf('id="on-h"'));
    // How its newest session started, in the words every page shares (lib/started.ts).
    assert.match(page, /<dt[^>]*>Session<\/dt><dd[^>]*>started by/);
    // What it may use: a row under its goal, then under What it may do each key, with its own page and
    // Take away…; and under More, Remote Control with Turn off, which asks first.
    assert.match(
      page,
      /<dt[^>]*>Keys<\/dt><dd[^>]*><span class="mono"[^>]*>TILE_CDN_TOKEN<\/span> in acceptance\/atlas\. <a href="\/agents\/ada\/builder-1#may-keys"/,
    );
    assert.match(
      page,
      /href="\/acceptance\/atlas\/settings\/keys\/2\?confirm=take&(?:amp;|#38;)?agent=\d+#take"[^>]*aria-label="Take away… TILE_CDN_TOKEN, in acceptance\/atlas, from builder-1"/,
    );
    assert.match(page, /Given by you ·\s+Last used/);
    // And a way to give it another, in the repository its goal is in: Save a key, for this agent.
    assert.match(
      page,
      /href="\/acceptance\/atlas\/settings\/keys\/new\?agent=ada%2Fbuilder-1"[^>]*>Give it a key…/,
    );
    assert.match(
      page,
      /href="\/agents\/ada\/builder-1\?confirm=release#release"[^>]*>Turn off</,
    );
    const release = await (
      await get("/agents/ada/builder-1?confirm=release")
    ).text();
    assert.match(release, /Turn Remote Control off for builder-1\?/);
    assert.match(release, /name="action" value="release"/);
    assert.match(release, /it gives back your Claude login/);
    // Starting it asks for no key: with no credential kept, it says where to set the secret, in a tab of its own.
    const start = await (
      await get("/agents/ada/builder-1?tab=sessions&start")
    ).text();
    assert.match(
      start,
      /href="\/settings\/codespaces\/secrets\/new\?name=ANTHROPIC_API_KEY[^"]*"[^>]*target="_blank"/,
    );
    assert.doesNotMatch(start, /id="start-key"|name="key"/);
    // Its role is beside its goal, linked to the file it was read from at the commit it was read at.
    assert.match(
      page,
      /Role<\/span> <span[^>]*><a href="\/acceptance\/atlas\/blob\?ref=(?:a1){20}&(?:amp;|#38;)?path=roles%2Fworker\.md"[^>]*>worker<\/a>, from acceptance\/atlas</,
    );
    // Its start offers the roles in that repository, by file name, and goes on in its own unless told.
    assert.match(
      start,
      /<option value=""[^>]*>No role<\/option>[\s\S]*?<option value="reviewer" data-model="claude-haiku-5-5"[^>]*>reviewer<[\s\S]*?<option value="worker" selected/,
    );
    // A role from a repository ada can't read is said nowhere, and the form has no field that would
    // take it away.
    for (const path of ["", "?tab=sessions&start"]) {
      const scout = await (await get(`/agents/acceptance/scout${path}`)).text();
      assert.doesNotMatch(scout, /hopper\/diary|keeper/, path);
      assert.doesNotMatch(scout, /<select id="start-role"(?![^>]* disabled)/);
      // Whoever may start it is told it keeps one, with neither named. Its model line says what it last
      // ran on, and not that a role gave it.
      if (path !== "") {
        assert.match(
          scout,
          /It keeps the role it has, from a repository you can't read\./,
        );
        assert.match(scout, /data-ro-said[^>]*>Sonnet 5\.5, high effort</);
      }
      assert.doesNotMatch(scout, /<span data-ro-role(?![^>]* hidden)/);
    }
    assert.match(start, /name="program"[^>]*value="acceptance\/atlas"/);
    // As a goal is typed: a repository's roles, and one without any or unreadable alike to the form.
    const roles = async (repo: string) => {
      const r = await get(`/-/read/roles?repo=${encodeURIComponent(repo)}`);
      return { status: r.status, body: (await r.json()) as RolesHere };
    };
    const atlasRoles = await roles("acceptance/atlas");
    assert.deepEqual(
      atlasRoles.body.roles.map((r) => r.role),
      ["broken", "reviewer", "worker"],
    );
    assert.equal((await roles("hopper/diary")).status, 404);
    assert.equal((await roles("not a repo")).status, 400);
    // A role that can't be started in is refused before anything is done, with everything typed kept.
    const startIn = async (fields: Record<string, string>) => {
      const r = await fetch(`${base}/agents/ada/builder-1?tab=sessions`, {
        method: "POST",
        body: new URLSearchParams({
          action: "start",
          message: "Read the new tiles",
          goal: "acceptance/atlas#3",
          amount: "20",
          where: "githost",
          ...fields,
        }),
        headers: {
          ...as(SESSION),
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
      return { status: r.status, text: await r.text() };
    };
    for (const [role, program, why] of [
      [
        "broken",
        "acceptance/atlas",
        /roles\/broken\.md isn(?:'|&#39;)t UTF-8 text\./,
      ],
      [
        "gone",
        "acceptance/atlas",
        /There's no gone\.md in acceptance\/atlas's/,
      ],
      ["worker", "hopper/diary", /There's no repository hopper\/diary you can/],
    ] as const) {
      const no = await startIn({ role, program });
      assert.equal(no.status, 422);
      assert.match(no.text, why);
      assert.match(no.text, />Read the new tiles<\/textarea>/);
      assert.match(no.text, new RegExp(`<option value="${role}" selected`));
      assert.ok(no.text.includes(`value="${program}"`), program);
    }
    // Money is added only to the budget the form showed: from a form left open since it changed, nothing is
    // added and nothing starts, and the form comes back with what's left now (githost#630).
    assert.match(start, /name="was"[^>]*value="[\d.]+"/);
    const stale = await startIn({ where: "r1" });
    assert.equal(stale.status, 409);
    assert.match(
      stale.text,
      /budget changed since you opened this, so nothing was added and it didn(?:'|&#39;)t start/,
    );
    assert.match(stale.text, /name="left"[^>]*value="[\d.]+"/);
    assert.match(stale.text, />Read the new tiles<\/textarea>/);
    assert.match(stale.text, /name="goal"[^>]*value="acceptance\/atlas#3"/);
    // The money goes before the start: one refused after it says that it went.
    const paid = await startIn({
      where: "r1",
      was: "5",
      left: "5",
      amount: "20",
    });
    assert.equal(paid.status, 422);
    assert.match(
      paid.text,
      /\$15 was added to its budget\. ada\/builder-1 didn(?:'|&#39;)t start: /,
    );
    // Its tokens and Revoke are under More, not a block on the overview; Revoke asks first.
    assert.doesNotMatch(page, /id="cred-h"/);
    assert.match(page, /href="\/settings\/tokens\?for=ada%2Fbuilder-1"/);
    assert.match(
      page,
      /href="\/agents\/ada\/builder-1\?confirm=revoke#revoke"/,
    );
    assert.doesNotMatch(page, /name="action" value="(rotate|revoke)"/);
    // The agents it started, whoever spoke last first: each with its words, or that it has
    // none, its state, and what it spent.
    const team = page.slice(page.indexOf('id="started-h"'));
    assert.ok(team.indexOf("ledger-bot") < team.indexOf("helper"));
    assert.match(team, /Adding up the month for/);
    assert.match(team, /\$4\.50<span class="muted"[^>]*> of \$20\.00/);
    assert.match(
      team,
      /helper<\/a>[\s\S]*?Hasn(?:'|&#39;)t said what it(?:'|&#39;)s on yet\.[\s\S]*?>Can(?:'|&#39;)t go on</,
    );
    // What below it needs ada, above everything else it started, in /agents' own rows (AgentStatus): helper, whose
    // key Claude refused, and quill, which asked her something. Not ledger-bot, at work, nor slate, which she stopped.
    assert.ok(page.indexOf('id="below-h"') < page.indexOf('id="started-h"'));
    const needs = page.slice(
      page.indexOf('id="below-h"'),
      page.indexOf('id="started-h"'),
    );
    assert.match(needs, /class="said-row"[^>]*data-agent="ada\/helper"/);
    assert.match(needs, /class="said-row"[^>]*data-agent="ada\/quill"/);
    assert.match(needs, /Asked you in a message <time/);
    assert.doesNotMatch(needs, /data-agent="ada\/(?:ledger-bot|slate)"/);
    assert.doesNotMatch(needs, /first 100/);
    // The confirm names the agents revoking it revokes too, and the way back.
    const confirm = await (
      await get("/agents/ada/builder-1?confirm=revoke")
    ).text();
    assert.match(confirm, /Revoke builder-1 and the 2 agents it made\?/);
    assert.match(
      confirm,
      /ledger-bot and helper\. Their tokens and sessions end at once; Restore… on its own page brings each one back\. What they hadn(?:'|&#39;)t pushed is kept where each one ran, /,
    );
    // Its button says what it does: builder-1 and the two it made.
    assert.match(confirm, /Revoke all 3/);
    const revoked = await fetch(`${base}/agents/ada/builder-1`, {
      method: "POST",
      body: new URLSearchParams({ action: "revoke" }),
      headers: {
        ...as(SESSION),
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(revoked.status, 303);
    assert.match(
      new URL(revoked.headers.get("location")!, base).searchParams.get("done")!,
      /is revoked: githost refuses everything it sends from now on\. Its history stays\. Any secret it was given still works at the secret's own service\./,
    );
    // Retire… (githost#507): in More, then asked first, saying where its work and its agents go.
    assert.match(
      page,
      /href="\/agents\/ada\/builder-1\?confirm=retire#retire"[^>]*>[\s\S]*?Retire…/,
    );
    const retiring = await (
      await get("/agents/ada/builder-1?confirm=retire")
    ).text();
    assert.match(retiring, /Retire builder-1\?/);
    assert.match(retiring, /nobody can start it again: retiring is for good/);
    assert.match(retiring, /and so do the 2 agents it made\./);
    // What's saved is said as it's so where its session is: this one is at work on a computer.
    assert.match(
      retiring,
      /Its session ends, after saving what it hadn&#39;t pushed from its repositories\./,
    );
    // Its folder stays with whoever has the computer, so it says where that is (githost/githost#908).
    assert.match(
      retiring,
      /Its folder stays on laptop until you delete it: <code[^>]*>[^<]*agents\/ada\/builder-1<\/code>\./,
    );
    // A codespace deletes it on its settings page.
    assert.match(
      await (await get("/agents/ada/ledger-bot?confirm=retire")).text(),
      /Its folder stays on <a href="\/codespaces\/harbor-2222222222222222\/settings"[^>]*>harbor<\/a> until you delete it: <code[^>]*>[^<]*agents\/ada\/ledger-bot<\/code>\./,
    );
    const retired = await fetch(`${base}/agents/ada/builder-1`, {
      method: "POST",
      body: new URLSearchParams({ action: "retire", why: "Its work is done" }),
      headers: {
        ...as(SESSION),
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(retired.status, 303);
    assert.match(
      new URL(retired.headers.get("location")!, base).searchParams.get("done")!,
      /^ada\/builder-1 is retired\.$/,
    );
    // Its repositories: the role it acts with at its home, and the org's grant as granted.
    const repos = await (
      await get("/agents/ada/builder-1?tab=repositories")
    ).text();
    assert.match(repos, /href="\/ada\/notes"[\s\S]*?Write</);
    assert.match(
      repos,
      /href="\/acceptance\/atlas"[\s\S]*?Read · <a href="\/acceptance\/atlas\/people"[^>]*>granted/,
    );
    // Where each is changed, as under "What it may do" (githost#902).
    assert.match(
      repos,
      /href="\/agents\/ada\/builder-1\?tab=repositories&(?:amp;|#38;)confirm=take-away&(?:amp;|#38;)repo=ada%2Fnotes#take-away"[^>]*aria-label="Take away… ada\/notes from builder-1"/,
    );
    // Asked in that row, on the tab it was pressed on, and Cancel stays there too.
    const taking = await (
      await get(
        "/agents/ada/builder-1?tab=repositories&confirm=take-away&repo=ada%2Fnotes",
      )
    ).text();
    assert.match(
      taking,
      /href="\/acceptance\/atlas"[\s\S]*?Take ada\/notes away from builder-1\?[\s\S]*?and every agent below it[\s\S]*?name="from" value="repositories"[\s\S]*?href="\/agents\/ada\/builder-1\?tab=repositories"[^>]*>\s*Cancel/,
    );
    assert.doesNotMatch(taking, /What it may do/);
    // Its sessions, and its budget's ledger.
    const sessions = await (
      await get("/agents/ada/builder-1?tab=sessions")
    ).text();
    assert.match(sessions, /href="\/agents\/ada\/builder-1\/sessions\/s2"/);
    assert.match(sessions, /Funded/);
    // What it bought: its spend by the goal its sessions were set on, and what nobody said.
    assert.match(
      sessions,
      /What it was set on[\s\S]*?href="\/acceptance\/atlas\/issues\/3"[^>]*>atlas#3<\/a>[\s\S]*?\$1\.25[\s\S]*?Not said: no goal was set[\s\S]*?\$0\.30/,
    );
    // A revoked agent's header says why it can't start one, and offers the way back to whoever
    // may restore it: here, behind a confirmation.
    const old = await (await get("/agents/ada/old-bot")).text();
    assert.match(
      old,
      /It(?:'|&#39;)s revoked, so it can(?:'|&#39;)t start a session\.<\/p>/,
    );
    assert.match(
      old,
      /href="\/agents\/ada\/old-bot\?confirm=restore#restore"[^>]*>[\s\S]*?Restore…/,
    );
    // Revoked, nothing it left is saved anymore: its page says where that is, and opens the folder.
    assert.match(
      old,
      /Anything old-bot hadn(?:'|&#39;)t pushed is only in its folder in the codespace harbor, and is lost if that codespace is deleted\.\s*<a href="\/codespaces\/harbor-2222222222222222\?agent=ada\/old-bot"[^>]*>Open old-bot(?:'|&#39;)s folder<\/a>/,
    );
    assert.doesNotMatch(old, /isn(?:'|&#39;)t saved until/);
    // It can be retired as it is, and the question says nothing is pushed for one with no access left (githost#846).
    assert.match(old, /href="\/agents\/ada\/old-bot\?confirm=retire#retire"/);
    assert.match(
      await (await get("/agents/ada/old-bot?confirm=retire")).text(),
      /Retire old-bot\?[\s\S]*?old-bot was revoked and can(?:'|&#39;)t push, so its unpushed files stay in its folder on harbor\./,
    );
    const toRestore = await (
      await get("/agents/ada/old-bot?confirm=restore")
    ).text();
    assert.match(
      toRestore,
      /id="restore"[\s\S]*?Restore old-bot\?[\s\S]*?It gets a new token, shown once\.[\s\S]*?action="\/agents\/ada\/old-bot\/restore"[\s\S]*?value="restore"/,
    );
    // Restored, a page of its own shows its new token this once, in the page and in no address.
    const restored = await fetch(`${base}/agents/ada/old-bot/restore`, {
      method: "POST",
      body: new URLSearchParams({ action: "restore" }),
      headers: {
        ...as(SESSION),
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(restored.status, 200);
    const shown = await restored.text();
    assert.match(shown, /<h1[^>]*>old-bot is restored</);
    assert.match(shown, /shown only this once/);
    assert.match(
      shown,
      /aria-label="Token for ada\/old-bot"|Token for ada\/old-bot/,
    );
    assert.match(old, /class="state [^"]*"[^>]*><svg[^]*?<\/svg>Revoked</);
    assert.doesNotMatch(old, /Start a session…/);
    // The agent itself manages its own tokens, and doesn't revoke itself.
    const own = await (
      await get("/agents/ada/builder-1", AGENT_SESSION)
    ).text();
    assert.match(own, /href="\/settings\/tokens"/);
    assert.doesNotMatch(own, /confirm=revoke/);
    // A person's login here is their profile at /<login>; there, their own tokens and repositories.
    const moved = await get("/agents/ada?tab=activity");
    assert.equal(moved.status, 301);
    assert.equal(moved.headers.get("location"), "/ada?tab=activity");
    const ada = await (await get("/ada")).text();
    assert.match(
      ada.slice(ada.indexOf('id="cred-h"')),
      /laptop[\s\S]*?href="\/settings\/tokens"/,
    );
    const adaRepos = await (await get("/ada?tab=repositories")).text();
    assert.match(adaRepos, /href="\/ada\/notes"[\s\S]*?Admin/);
    // The list leaves out what a team or an organization gives, so it says so, and an empty one never
    // says that somebody can open nothing (githost#1063).
    const graceRepos = await (await get("/grace?tab=repositories")).text();
    assert.match(
      graceRepos,
      /href="\/grace\/notes"[\s\S]*?or what a team or an organization gives grace\./,
    );
    const hopperRepos = await (await get("/hopper?tab=repositories")).text();
    assert.match(
      hopperRepos,
      /No repositories to list[\s\S]*?private repositories you can(?:'|&#39;)t open, those others have shared with hopper, or what a team or an organization gives hopper\.[\s\S]*?Everyone with access/,
    );
    assert.doesNotMatch(hopperRepos, /has no access to a repository/);
    // An administrator on another person's profile reads their tokens, and their repositories'
    // count; ending the tokens from there isn't offered.
    const grace = await (await get("/grace")).text();
    const graceCreds = grace.slice(grace.indexOf('id="cred-h"'));
    assert.match(graceCreds, /workstation<\/span> · expires/);
    assert.doesNotMatch(graceCreds, /Manage tokens/);
    // …and signs grace out everywhere, behind a confirmation that says her agents keep working.
    assert.match(graceCreds, /href="\/grace\?confirm=cut-off#credentials"/);
    assert.match(
      await (await get("/grace?confirm=cut-off")).text(),
      /grace is signed out of every browser, and every token and connected app of grace(?:'|&#39;)s ends[\s\S]*?href="\/agents\?everyone=1&(?:amp;|#38;)by=grace"/,
    );
    // Where auth won't list the tokens, the card says so and both ways to act stay (githost#457).
    const hopper = await (await get("/hopper")).text();
    const unread = hopper.slice(hopper.indexOf('id="cred-h"'));
    assert.match(
      unread,
      /Couldn(?:'|&#39;)t read hopper(?:'|&#39;)s tokens just now/,
    );
    assert.match(unread, /href="\/hopper\?confirm=cut-off#credentials"/);
    assert.match(unread, /href="\/hopper\?confirm=revoke-person#credentials"/);
    /** The cookie a form's answer stamps its outcome with, which the page after needs to say it. */
    const stampOf = (answer: Response): string =>
      /githost_flash=[^;]*/.exec(answer.headers.get("set-cookie") ?? "")?.[0] ??
      "";
    const cut = await fetch(`${base}/grace`, {
      method: "POST",
      body: new URLSearchParams({
        action: "cut-off",
        step_in_why: "Her laptop was stolen",
      }),
      headers: {
        ...as(SESSION),
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(cut.status, 303);
    assert.match(
      new URL(cut.headers.get("location")!, base).searchParams.get("done")!,
      /grace is signed out of every browser, and every token and connected app of grace's ends, within a minute/,
    );
    // The answer leads to the agents she made, which only an administrator may list: triage, and
    // courier, which triage made, for an organization.
    assert.match(
      await (
        await fetch(new URL(cut.headers.get("location")!, base), {
          headers: { cookie: `githost_session=${SESSION}; ${stampOf(cut)}` },
        })
      ).text(),
      /Check the agents grace made/,
    );
    const made = await (await get("/agents?everyone=1&by=grace")).text();
    for (const login of ["acceptance/triage", "acceptance/courier"])
      assert.ok(
        made.includes(
          `href="/settings/tokens?${new URLSearchParams({ for: login }).toString()}"`,
        ),
        login,
      );
    assert.doesNotMatch(made, /acceptance\/scout/);
    assert.equal((await get("/agents?everyone=1&by=nobody")).status, 404);
    assert.equal(
      (await get("/agents/made-by?by=grace", AGENT_SESSION)).status,
      404,
    );
    // The browsers they're signed in on: this one first, then the last used, then those their tokens opened,
    // each with its own Sign out, which ends that one and says so.
    const where = await (await get("/settings/sign-in")).text();
    assert.match(
      where,
      /Safari on iPhone[\s\S]*?This browser[\s\S]*?Portland, United States[\s\S]*?action="\/signin\/out"[\s\S]*?Chrome on Windows[\s\S]*?Lisbon, Portugal[\s\S]*?GitHub, by an administrator(?:'|&#39;)s sign-in link[\s\S]*?signed in before githost kept[\s\S]*?Opened with your tokens[\s\S]*?deploy &lt;script&gt;[\s\S]*?200\+ browsers[\s\S]*?confirm=revoke&(?:amp;|#38;)id=7e1c0c5e/,
    );
    // One token's browsers are a link away, and signing one out comes back to them.
    const by = "7e1c0c5e-4c1b-4f0e-9c56-2f6f6f0a1b2c";
    assert.match(where, new RegExp(`/settings/sign-in\\?by=${by}#opened-h`));
    assert.match(
      await (await get(`/settings/sign-in?by=${by}`)).text(),
      new RegExp(
        `Opened with deploy &lt;script&gt;[\\s\\S]*?A program \\(curl\\)[\\s\\S]*?name="by" value="${by}"`,
      ),
    );
    const signOut = async (browser: string) => {
      const r = await fetch(`${base}/settings/sign-in`, {
        method: "POST",
        body: new URLSearchParams({
          action: "sign-out-browser",
          browser,
          named: "Chrome on Windows",
        }),
        headers: {
          ...as(SESSION),
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
      assert.equal(r.status, 303);
      assert.equal(
        r.headers.get("set-cookie")?.includes("githost_session"),
        false,
      );
      return new URL(r.headers.get("location")!, base).searchParams.get("done");
    };
    assert.equal(
      await signOut("laptop"),
      "Signed out of Chrome on Windows. It stops within a minute.",
    );
    assert.equal(await signOut("gone"), "That browser was signed out already.");
    // A person signs themselves out everywhere from their sign-in methods: asked first, then every
    // session ends, this one too, so they land where they sign in again and go on to their agents.
    const asks = await (
      await get("/settings/sign-in?confirm=sign-out-everywhere")
    ).text();
    assert.match(
      asks,
      /this one too[\s\S]*?Your 10 codespaces stop, and the 5 agents there can(?:'|&#39;)t work until you start them again\. Their files stay\.[\s\S]*?Your agents elsewhere keep working/,
    );
    // Their one linked account can't be unlinked, so nothing asks them to.
    assert.doesNotMatch(asks, /Unlink any account/);
    // Her one linked account is GitHub, which this instance no longer offers, so nothing would let her
    // back in: the one way to lock yourself out, said before the button.
    assert.match(
      asks,
      /<strong[^>]*>You have no linked account to sign in with, so you can(?:'|&#39;)t get back in by yourself\.<\/strong> Ask an administrator for a sign-in link first\./,
    );
    const out = await fetch(`${base}/settings/sign-in`, {
      method: "POST",
      body: new URLSearchParams({ action: "sign-out-everywhere" }),
      headers: {
        ...as(SESSION),
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(out.status, 303);
    assert.match(
      out.headers.get("set-cookie") ?? "",
      /githost_session=(?:deleted)?;/,
    );
    const landed = out.headers.get("location")!;
    assert.equal(
      landed,
      "/signin?next=%2Fsettings%2Fagents%3Fcheck%3D1&done=signed-out-everywhere",
    );
    assert.match(
      await (
        await fetch(new URL(landed, base), {
          headers: { cookie: stampOf(out) },
        })
      ).text(),
      /You(?:'|&#39;)re signed out everywhere[\s\S]*?end within a minute, and any codespaces of yours stop\. Your agents elsewhere keep working[\s\S]*?your agents<\/strong>, to revoke/,
    );
    assert.match(
      await (await get("/settings/agents?check=1")).text(),
      /Check your agents\.[\s\S]*?Revoke any you didn(?:'|&#39;)t make/,
    );
    // Only a browser that pressed it is told so: a link can't say it.
    assert.doesNotMatch(
      await (await fetch(new URL(landed, base))).text(),
      /signed out everywhere/,
    );
    // …and revokes her account, behind a confirmation that names quarry, which she owns alone, and
    // says it can't be undone; then names an owner for quarry on the page that lists them.
    assert.match(
      graceCreds,
      /Revoke this account[\s\S]*?href="\/grace\?confirm=revoke-person#credentials"/,
    );
    const asked = await (await get("/grace?confirm=revoke-person")).text();
    assert.match(
      asked,
      /It leaves quarry with no owner who can act\. You can name one straight after/,
    );
    // How many agents stop with her, and whose: both are the acceptance organization's.
    assert.match(
      asked,
      /2 agents are revoked with them, and their sessions stop[\s\S]*?Among them are 2 of acceptance(?:'|&#39;)s agents, so what acceptance uses them for stops too\./,
    );
    assert.match(asked, /Revoke grace and 2 agents</);
    assert.match(asked, /A person's account can't be restored/);
    // And what becomes of the work only those agents have (githost#555).
    assert.match(
      asked,
      /What those agents hadn(?:'|&#39;)t pushed is kept where each one ran\. On githost(?:'|&#39;)s machines, that(?:'|&#39;)s until the agent is retired\./,
    );
    // She's told why, so it's asked for, and nothing happens until it's said (githost#766).
    assert.match(
      asked,
      /name="step_in_why"[^>]*required[\s\S]*?Grace is told that you did this, and why/,
    );
    const unsaid = await fetch(`${base}/grace`, {
      method: "POST",
      body: new URLSearchParams({ action: "revoke-person", step_in_why: " " }),
      headers: {
        ...as(SESSION),
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.match(
      unsaid.headers.get("location") ?? "",
      /confirm=revoke-person&failed=Say\+why\./,
    );
    const revoke = await fetch(`${base}/grace`, {
      method: "POST",
      body: new URLSearchParams({
        action: "revoke-person",
        step_in_why: "Her laptop was stolen",
      }),
      headers: {
        ...as(SESSION),
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(revoke.status, 303);
    const after = new URL(revoke.headers.get("location")!, base);
    assert.equal(after.pathname, "/settings/instance/organizations");
    assert.match(
      after.searchParams.get("done")!,
      /grace is revoked, with 2 agents, and can't sign in again\. quarry has no owner now\. Name one here\./,
    );
    // Her own notes, which ada reads; her grants elsewhere are hers to see.
    assert.match(grace, /Repositories<\/dt><dd[^>]*>1</);
    // The live tail: one account's acts since a tail; none, and the feed says where to start; a
    // tail that isn't one, 400; no such account, 404, after which the feed stops.
    assert.equal(
      (await get("/-/read/activity/ada/builder-1?after=junk&wait=0")).status,
      400,
    );
    assert.equal(
      (await get("/-/read/activity/ada/nobody?after=c1.x&wait=0")).status,
      404,
    );
    const tail = await get("/-/read/activity/ada/builder-1?wait=0");
    assert.equal(tail.status, 410);
    assert.equal(
      ((await tail.json()) as { cursor: string }).cursor.length > 0,
      true,
    );
  });

  void test("Stop stops an agent everywhere, its page says what that did and why, and Start it again lifts it (githost#146)", async (t) => {
    const headers = { cookie: `githost_session=${SESSION}` };
    const post = (form: Record<string, string>) =>
      fetch(`${base}/agents/ada/builder-1`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          ...headers,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const page = async () => {
      const r = await fetch(`${base}/agents/ada/builder-1`, { headers });
      return {
        calls: Number(r.headers.get("x-githost-web-subrequests")),
        html: await r.text(),
      };
    };
    // End session (its session alone) is one press; Stop… asks why first.
    const before = await page();
    assert.match(
      before.html,
      /name="action" value="stop"[^>]*>(?:<svg[\s\S]*?<\/svg>)?End session</,
    );
    assert.match(
      before.html,
      /href="\/agents\/ada\/builder-1\?confirm=stop#stop"[^>]*>(?:<svg[\s\S]*?<\/svg>)?Stop…</,
    );
    assert.doesNotMatch(before.html, /id="halt-h"/);
    // The question asks for the issues it's still on by itself, with what draws them (githost#907).
    const asks = await (
      await fetch(`${base}/agents/ada/builder-1?confirm=stop`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    const stillOn = /fetch\("(\/_server-islands\/StillOn\?[^"]+)"/.exec(
      asks,
    )?.[1];
    assert.ok(stillOn !== undefined, "the question asks what it's still on");
    assert.match(asks, /replaceServerIsland\s*=|function replaceServerIsland/);
    const on = await fetch(base + stillOn, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(on.status, 200);
    // Assigned nothing open, it adds nothing.
    assert.doesNotMatch(await on.text(), /is assigned|couldn't be read/);
    t.after(async () => {
      await post({ action: "again" });
    });
    const stopped = await post({ action: "suspend", why: "looping" });
    assert.equal(stopped.status, 303);
    assert.equal(stopped.headers.get("location"), "/agents/ada/builder-1");
    const after = await page();
    // The stop's own reads stay small: what it put down, and the agents it started. 21 with what its statuses name.
    assert.ok(after.calls <= 21, `calls ${String(after.calls)}`);
    const panel = after.html.slice(
      after.html.indexOf('id="halt-h"'),
      after.html.indexOf("</section>", after.html.indexOf('id="halt-h"')),
    );
    // It's stopped the moment it's said (githost#145), and its session is still ending on its computer: both are said,
    // in the heading and at the top, since it may still have a secret that leaked (githost#902).
    assert.match(panel, /id="halt-h"[^>]*>Stopped, and still finishing</);
    assert.match(
      after.html,
      /class="ah-unheard"[^>]*>still finishing on [^<]+</,
    );
    assert.match(
      panel,
      /You stopped it <time[^>]*>[^<]*<\/time>: “looping”\. builder-1 can(?:'|&#39;)t change anything on githost now, but may still be running on [^.]+, with any key or secret it was given, until its session there has ended\./,
    );
    // Its header says so, in the agent's own terms: Stopped by you · when.
    assert.match(
      after.html,
      /class="ah-state"[\s\S]*?>Stopped<[\s\S]*?by you · <time/,
    );
    // What it had set to merge by itself, so far: atlas's pull request by name, the other counted.
    assert.match(
      panel,
      /So far: it had set 2 pull requests to merge by themselves\. That(?:'|&#39;)s off now/,
    );
    assert.match(
      panel,
      /href="\/acceptance\/atlas\/pull\/3"[^>]*>Fold diacritics in lookups</,
    );
    assert.doesNotMatch(panel, /A title nobody here reads/);
    assert.match(panel, /and 1 more/);
    assert.match(panel, /1 CI run it started is being canceled\./);
    assert.match(
      panel,
      /href="\/acceptance\/atlas\/actions\/runs\/23"[^>]*>ship</,
    );
    // Stopped, it offers no End session, Stop or Renew; Start it again waits until its session has
    // ended.
    assert.doesNotMatch(after.html, /name="action" value="stop"/);
    assert.doesNotMatch(after.html, /Stop…/);
    assert.doesNotMatch(after.html, /Renew…/);
    assert.doesNotMatch(panel, /Start it again/);
    // Start it again takes the stop off, and starts the agent where githost ran it.
    const lifted = await post({ action: "again", ran: "1" });
    assert.equal(lifted.status, 303);
    assert.match(
      new URL(lifted.headers.get("location")!, base).searchParams.get("done")!,
      /builder-1 is starting again\./,
    );
    assert.doesNotMatch((await page()).html, /id="halt-h"/);
    // Its session over, the machine it ran on stays up some minutes, and what it left running there with it (githost#902).
    await post({ action: "suspend", why: "leaked a key" });
    const ended = await page();
    assert.ok(ended.calls <= 22, `calls ${String(ended.calls)}`);
    assert.match(
      ended.html,
      /id="halt-h"[^>]*>Stopped, and its machine is still on</,
    );
    assert.match(
      ended.html,
      /builder-1(?:'|&#39;)s session has ended, but the githost machine it ran on hasn(?:'|&#39;)t shut down yet\./,
    );
    assert.match(
      ended.html,
      /class="ah-unheard"[^>]*>its machine is still on</,
    );
    assert.doesNotMatch(ended.html, /still finishing/);
    // A command it asked for on githost's own machine outlives the stop: shown, with a no and no Allow (githost#841).
    const words = ended.html.replace(/<\/?span[^>]*>/g, "");
    const asked = words.slice(
      words.indexOf('<section class="ask"'),
      words.indexOf("</section>", words.indexOf('id="question"')),
    );
    assert.match(asked, /make deploy ENV=staging/);
    assert.match(
      asked,
      /builder-1 is stopped, so this can(?:'|&#39;)t run, and can(?:'|&#39;)t be allowed now\. Once builder-1 is started again, you can allow it here\./,
    );
    assert.match(asked, /Don(?:'|&#39;)t allow…/);
    assert.doesNotMatch(asked, /Allow once|data-awaits|If you allow this/);
    // Pressed on a page read before the stop, a yes is refused in the page's own words.
    const refused = await post({
      question: "q1",
      read: "digest-q1",
      answer: "allow",
    });
    assert.equal(
      new URL(refused.headers.get("location")!, base).searchParams.get(
        "failed",
      ),
      "Nothing was allowed: builder-1 is stopped. Once it's started again, you can allow this here.",
    );
    assert.match(ended.html, /Start it again/);
    // Its own computer went quiet: it may still have what it was given, and can be stopped there.
    await post({ action: "again" });
    await post({ action: "suspend", why: "twelve minutes ago" });
    const quiet = (await page()).html;
    assert.match(
      quiet,
      /may still be running, and spending, on laptop, with any key or secret it was given, until that computer is back\./,
    );
    assert.match(quiet, /To stop it sooner, stop it on laptop\./);
    // A machine of githost's has no such word, so nothing says it went quiet or to stop the agent there.
    await post({ action: "again" });
    await post({ action: "suspend", why: "twelve minutes ago, at githost" });
    const long = (await page()).html;
    assert.match(long, /id="halt-h"[^>]*>Stopped, and still finishing</);
    assert.match(
      long,
      /may still be running on its machine at githost, with any key or secret it was given/,
    );
    assert.match(
      long,
      /class="ah-unheard"[^>]*>still finishing on its machine at githost</,
    );
    assert.match(long, /This is taking longer than usual\./);
    assert.doesNotMatch(long, /until that computer is back|To stop it sooner/);
  });

  void test("a stopped agent with saved keys lists them before it starts, and takes away what's unticked (githost#422)", async (t) => {
    const at = `${base}/agents/ada/builder-1`;
    const headers = { cookie: `githost_session=${SESSION}` };
    const post = (path: string, form: Record<string, string>) =>
      fetch(at + path, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          ...headers,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const said = (r: Response) =>
      new URL(r.headers.get("location") ?? "", base).searchParams.get("done") ??
      "";
    t.after(async () => {
      await post("", { action: "again" });
    });
    await post("", { action: "suspend", why: "" });
    const list = await fetch(`${at}/again`, { headers });
    const html = await list.text();
    const use = `7.2.${String(2 ** 40 + 1)}`;
    assert.match(
      html,
      new RegExp(`type="checkbox" name="stays" value="${use}"[^>]* checked`),
    );
    assert.match(html, /<label for="stay-0"[^>]*>TILE_CDN_TOKEN<\/label>/);
    assert.match(html, /value="again"[^>]*>Start builder-1</);
    // Unticked, it's taken away, and then the agent starts.
    const without = await post("/again?ran=1", { action: "again", shown: use });
    assert.equal(without.status, 303);
    assert.match(said(without), /starting again.*you unticked is taken away\./);
    // Refused by the repository, nothing starts.
    await post("", { action: "suspend", why: "" });
    const refused = await post("/again", { action: "again", shown: "7.9.5" });
    assert.equal(refused.status, 422);
    assert.match(await refused.text(), /It wasn(?:'|&#39;)t started\./);
    assert.match(
      await (await fetch(at, { headers })).text(),
      /id="halt-h"[^>]*>Stopped, and still finishing</,
    );
    // Left ticked, it stays, and nothing is said of it.
    const kept = await post("/again", {
      action: "again",
      shown: use,
      stays: use,
    });
    assert.doesNotMatch(said(kept), /taken away/);
    assert.doesNotMatch(
      await (await fetch(at, { headers })).text(),
      /id="halt-h"/,
    );
  });

  void test("giving a key says who can have the agent use it, with their full-access tokens to end (githost#422)", async () => {
    const headers = { cookie: `githost_session=${SESSION}` };
    const at = `${base}/acceptance/atlas/settings/keys/2?give=1&to=ada%2Fbuilder-1&until=2031-01-02`;
    const plain = await (await fetch(at, { headers })).text();
    assert.match(plain, /name="reach" value="1"/);
    assert.doesNotMatch(plain, /Who can have/);
    const html = await (await fetch(`${at}&reach=1`, { headers })).text();
    assert.match(html, /Who can have ada\/builder-1 use this key/);
    assert.match(html, />ada<\/a> \(you\)/);
    assert.match(
      html,
      /href="\/settings\/tokens\?confirm=revoke&(?:amp;)?id=[^"]+#revoke"/,
    );
    // What was filled in stays.
    assert.match(html, /name="until"[^>]*value="2031-01-02"/);
    // An agent may pass a key on unless that's unticked, which stays as it was left (githost#388).
    const box = (page: string) =>
      /<input[^>]*name="pass"[^>]*>/.exec(page)?.[0] ?? "";
    assert.match(box(plain), / checked/);
    assert.match(box(html), /name="pass"(?!.* checked)/);
    assert.match(
      box(await (await fetch(`${at}&reach=1&pass=1`, { headers })).text()),
      / checked/,
    );
    // ada's no holds, though ledger-bot had the key from builder-1 first.
    const key = `${base}/acceptance/atlas/settings/keys/2`;
    const again = await fetch(`${key}?give=1&to=ada%2Fledger-bot`, { headers });
    assert.match(box(await again.text()), /name="pass"(?!.* checked)/);
    const done = await fetch(`${key}?did=gave&agent=${String(2 ** 40 + 5)}`, {
      headers,
    });
    assert.match(
      await done.text(),
      /also has the key from ada\/builder-1, and may still let agents below it use the key that way/,
    );
  });

  void test("an agent's page says how long machines were up and how much CI it set going (githost#456)", async () => {
    const headers = { cookie: `githost_session=${SESSION}` };
    const res = await fetch(`${base}/agents/ada/builder-1`, { headers });
    assert.equal(res.status, 200);
    assert.match(
      await res.text(),
      /<dt[^>]*>Time used<\/dt><dd[^>]*><a href="\/agents\/tree\?under=ada%2Fbuilder-1"[^>]*>31 machine hours<\/a>, 42 CI minutes, with the agents below it, since <time[^>]*>Dec 22<\/time><\/dd>/,
    );
    // With no model calls and no limit, the CI is said alone, with no "$0.00 spent" over it.
    const none = await fetch(`${base}/agents/ada/old-bot`, { headers });
    const alone = await none.text();
    assert.match(alone, /<dt[^>]*>Time used<\/dt><dd[^>]*>12 CI minutes<\/dd>/);
    assert.doesNotMatch(alone, /class="ah-spend"/);
  });

  void test("an agent's page says it has an app, and the way to see it (program#474)", async () => {
    const headers = { cookie: `githost_session=${SESSION}` };
    const page = async (login: string) =>
      (await fetch(`${base}/agents/${login}`, { headers })).text();
    // On ada's own computer, which githost can't open: its address there.
    assert.match(
      await page("ada/builder-1"),
      /It has an app running on laptop\. In a browser there, open localhost:5173\./,
    );
    // Stopped as it went to sleep: asked for in the message box, which wakes the agent.
    assert.match(
      await page("ada/ledger-bot"),
      /Its app stopped after it had rested for a while\. <a href="\/agents\/ada\/ledger-bot\?write=app#write-text"[^>]*>Start it again<\/a>/,
    );
    const box = async (at: string) =>
      /<textarea id="write-text"[^>]*>([^<]*)<\/textarea>/.exec(
        await page(at),
      )?.[1];
    assert.match(
      (await box("ada/ledger-bot?write=app")) ?? "no box",
      /^Please start your app on port /,
    );
    assert.equal(await box("ada/builder-1?write=app"), "");
    assert.equal(await box("ada/ledger-bot?draft=anything"), "");
  });

  void test("a live agent's page says what an earlier session left in a codespace, and opens it", async () => {
    const headers = { cookie: `githost_session=${SESSION}` };
    const html = await (
      await fetch(`${base}/agents/ada/builder-1`, { headers })
    ).text();
    assert.match(
      html,
      /What an earlier session hadn(?:&#39;|')t pushed is saved nowhere but in the codespace harbor\. githost saves it when harbor next starts\.[\s\S]{0,80}<a href="\/codespaces\/harbor-2222222222222222"[^>]*>Open harbor<\/a>/,
    );
  });

  void test("an agent that has never run says why what you wrote didn't start it, and promises no start (githost#902)", async () => {
    const headers = { cookie: `githost_session=${SESSION}` };
    if (server === undefined) throw new Error("the workers aren't up");
    const ns = await server.getDurableObjectNamespace(
      "AccountDomain",
      "githost-web",
    );
    const refused = async (is: "refused" | null) => {
      const put = await ns
        .get(ns.idFromName(`a${String(2 ** 40 + 1)}`))
        .fetch("https://domain/__ending", {
          method: "PUT",
          body: JSON.stringify(is),
        });
      assert.equal(put.status, 204);
    };
    const why =
      /<p class="ah-need"[^>]*>tern wasn(?:'|&#39;)t started by your message: tidepool is a computer whose list doesn(?:'|&#39;)t have ada on it\. What you sent is kept, and tern reads it first\./;
    const read = async (at: string) =>
      (await fetch(`${base}${at}`, { headers })).text();
    assert.doesNotMatch(await read("/agents/ada/tern"), why);
    await refused("refused");
    try {
      const page = await read("/agents/ada/tern");
      assert.match(page, why);
      for (const html of [page, await read("/agents/ada/tern/messages")]) {
        assert.match(
          html,
          /tern hasn(?:'|&#39;)t started yet\. Sending this tries again\./,
        );
        assert.doesNotMatch(html, /Sending this starts it/);
        // With no start promised, nothing is said of its keys there.
        assert.doesNotMatch(html, /On a computer, tern can/);
      }
    } finally {
      await refused(null);
    }
  });

  void test("an agent nobody has started says, before you write to it, that sending starts it (githost#813)", async () => {
    const headers = { cookie: `githost_session=${SESSION}` };
    for (const at of ["/agents/ada/tern", "/agents/ada/tern/messages"]) {
      const res = await fetch(`${base}${at}`, { headers });
      assert.equal(res.status, 200, at);
      const html = await res.text();
      assert.match(
        html,
        /tern hasn(?:'|&#39;)t started yet\. Sending this starts it on [^.<]+\./,
      );
      // It may start on a computer of hers, where its key doesn't work: said, with the way to a start that has it (githost#1081).
      assert.match(
        html,
        /On a computer, tern can(?:'|&#39;)t use its key TILE_CDN_TOKEN\. <a href="\/agents\/ada\/tern\?tab=sessions&(?:amp;|#38;)?start=1&(?:amp;|#38;)?on=keys"[^>]*>Start it on githost or in a codespace<\/a> to use it\./,
      );
      assert.match(
        html,
        /Not read yet\. It reads this once it(?:'|&#39;)s started\./,
      );
    }
    // It has never said a status, and what she wrote is in its card, above the box, all the same.
    const page = await (
      await fetch(`${base}/agents/ada/tern`, { headers })
    ).text();
    // She merged what shows its goal done, which was her Done: said so once, with Not yet for what she finds later
    // (githost#1038).
    assert.match(
      page,
      /You merged <a href="\/acceptance\/atlas\/pull\/12"[^>]*>Cache the tiles<\/a> <time[\s\S]{0,200}<\/time>, so this is done\./,
    );
    assert.doesNotMatch(page, /called it done|tern showed|Merged acceptance/);
    assert.match(page, /name="verdict" value="not_yet"/);
    assert.doesNotMatch(page, /name="verdict" value="done"/);
    // Home's "Not yet…" leads to the box for what's missing, open, with the cursor in it (githost#1061).
    const notYet = await (
      await fetch(`${base}/agents/ada/tern?goal=not-yet`, { headers })
    ).text();
    const box =
      /<details class="gf-open" open[^>]*>[\s\S]*?<textarea id="goal-why-\d+"[^>]* data-focus-on-load/;
    assert.match(notYet, box);
    assert.doesNotMatch(page, box);
    const card = page.slice(page.indexOf('id="on-h"'));
    const words = card.search(/Start with the parser(?:'|&#39;)s tests/);
    assert.ok(words > 0 && words < card.indexOf('id="write-text"'));
  });

  void test("an agent started on an issue it can't open isn't started until it's added there, in the same press (githost#1002)", async () => {
    const send = async (more: Record<string, string>) => {
      const res = await fetch(`${base}/agents/ada/tern?tab=sessions`, {
        method: "POST",
        body: new URLSearchParams({
          action: "start",
          message: "Read the new tiles",
          goal: "acceptance/atlas#3",
          amount: "20",
          where: "githost",
          ...more,
        }),
        headers: {
          cookie: `githost_session=${SESSION}`,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
      const text = (await res.text()).replaceAll("&#39;", "'");
      const calls = Number(res.headers.get("x-githost-web-subrequests"));
      return {
        status: res.status,
        text,
        to: res.headers.get("location"),
        calls,
      };
    };
    // Refused beside the issue, with what was typed kept and the way to give it a role there.
    const no = await send({});
    assert.equal(no.status, 422);
    assert.match(
      no.text,
      /id="start-goal-why"[^>]*>tern can't open acceptance\/atlas/,
    );
    assert.match(no.text, />Read the new tiles<\/textarea>/);
    assert.match(no.text, /Add tern to acceptance\/atlas as you start it\?/);
    assert.match(no.text, /value="write" checked[\s\S]*?workflow files/);
    assert.match(no.text, /Add it and start, with a \$20 limit/);
    // A role for another repository than the issue's gives nothing.
    const other = await send({ "add-to": "ada/notes", gives: "write" });
    assert.equal(other.status, 422);
    // One the form doesn't offer is asked again.
    const admin = await send({ "add-to": "acceptance/atlas", gives: "admin" });
    assert.equal(admin.status, 422);
    // Added and then refused where it runs: it says what it was given, in a page within its limit of calls.
    const half = await send({
      "add-to": "acceptance/atlas",
      gives: "write",
      where: "r1",
      role: "worker",
      program: "acceptance/atlas",
    });
    assert.equal(half.status, 422);
    assert.match(
      half.text,
      /tern now has Write in acceptance\/atlas\. \$20 was added to its budget\. ada\/tern didn't start: /,
    );
    assert.ok(half.calls <= 19, `${String(half.calls)} subrequests`);
    const added = await send({ "add-to": "acceptance/atlas", gives: "triage" });
    assert.equal(added.status, 303, added.text.slice(0, 2000));
    assert.match(
      decodeURIComponent(added.to ?? "").replaceAll("+", " "),
      /tern now has Triage in acceptance\/atlas\. Started/,
    );
  });

  void test("a start whose codespace was deleted before it began says so, keeps what was asked, and starts again on it (githost#983)", async () => {
    const headers = { cookie: `githost_session=${SESSION}` };
    const read = async (at: string): Promise<string> =>
      (await (await fetch(`${base}${at}`, { headers })).text()).replaceAll(
        "&#39;",
        "'",
      );
    const page = await read("/agents/ada/plover");
    assert.match(
      page,
      /The codespace plover was going to start in was deleted before plover began there\./,
    );
    // Nothing was there to lose, and no conversation came before the next.
    assert.doesNotMatch(page, /hadn't pushed|a new conversation begins/);
    const card = page.slice(page.indexOf('id="on-h"'));
    assert.match(
      card,
      /You asked<\/strong>[\s\S]{0,200}Read the tide tables, and say when it's lowest\.[\s\S]{0,80}plover never began on this\./,
    );
    const form = await read("/agents/ada/plover?tab=sessions&start=1");
    assert.match(
      form,
      /<textarea id="start-message"[^>]*>Read the tide tables, and say when it's lowest\.<\/textarea>/,
    );
    assert.match(form, /What plover was asked last time, and never began on\./);
    // Asked before that codespace is deleted, too: nobody has signed in to Claude there.
    const asks = await read(
      `/codespaces?ask=delete&name=harbor-2-${"1".repeat(16)}`,
    );
    assert.match(
      asks,
      /Not begun yet:<\/strong> 1 agent, waiting for you to sign in to Claude there\. What it was asked stays on its page/,
    );
    assert.doesNotMatch(asks, /Any at work will stop/);
  });

  void test("a retired agent's page reads as it was left: who retired it, where its money went, and nothing to press", async () => {
    const headers = { cookie: `githost_session=${SESSION}` };
    const res = await fetch(`${base}/agents/ada/old-scribe`, { headers });
    assert.equal(res.status, 200);
    const html = await res.text();
    // One quiet line at the top, and the label beside its name.
    assert.match(html, /Retired by you <time/);
    assert.doesNotMatch(html, /It does nothing now/);
    // It will never be on anything again, and said nothing: no Status card.
    assert.doesNotMatch(html, /hasn't said what it's on/);
    assert.doesNotMatch(html, /id="on-h"/);
    assert.doesNotMatch(html, /Couldn(?:&#39;|')t read/);
    assert.match(
      html,
      /The \$3\.25 it hadn't spent went back to <a href="\/agents\/ada\/builder-1"[^>]*>ada\/builder-1<\/a>/,
    );
    // A push that was refused as it ended isn't called saved: where the work is, and its session for why (githost#780).
    assert.match(
      html,
      /What it hadn(?:&#39;|')t pushed couldn(?:&#39;|')t be saved to githost\. It(?:&#39;|')s only in its folder/,
    );
    assert.match(
      html,
      /href="\/agents\/ada\/old-scribe\/sessions\/s16"[^>]*>See what, and why<\/a>/,
    );
    // Right after retiring it, only the Done note, which carries where its budget's left went.
    const done = "ada/old-scribe is retired.";
    const just = await (
      await fetch(
        `${base}/agents/ada/old-scribe?done=${encodeURIComponent(done)}`,
        {
          headers: {
            cookie: `${headers.cookie}; githost_flash=${await stamp(`done=${done}`)}`,
          },
        },
      )
    ).text();
    assert.doesNotMatch(just, /Retired by you <time/);
    assert.match(
      just,
      /ada\/old-scribe is retired\. The \$3\.25 it hadn't spent went back to/,
    );
    // Nothing on it acts: no Start, Fund, Stop, Revoke or tokens to manage.
    assert.doesNotMatch(
      html,
      /Start a session|Fund…|value="stop"|Revoke…|Manage tokens/,
    );
    // An action posted anyway is refused: auth answers no live agent by that name.
    const stop = await fetch(`${base}/agents/ada/old-scribe`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ action: "stop" }),
      redirect: "manual",
    });
    assert.notEqual(stop.status, 200);
    // Refused where it was pressed, the page still has what it left: looking for one at work forgets nothing.
    const start = await fetch(`${base}/agents/ada/old-scribe`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        action: "start",
        message: "Read the new tiles",
        amount: "20",
        where: "githost",
      }),
      redirect: "manual",
    });
    assert.match(
      await start.text(),
      /href="\/agents\/ada\/old-scribe\/sessions\/s16"/,
    );
  });

  void test("told to end its session, an agent's page says it's still ending until it has, and never that it's done (githost#902)", async (t) => {
    if (server === undefined) throw new Error("the workers aren't up");
    const ns = await server.getDurableObjectNamespace(
      "AccountDomain",
      "githost-web",
    );
    const ending = async (
      is:
        | "yet"
        | "theirs"
        | "over"
        | "refused"
        | "spent"
        | "funded"
        | "keyed"
        | "above"
        | null,
    ) => {
      const r = await ns
        .get(ns.idFromName(`a${String(2 ** 40 + 1)}`))
        .fetch("https://domain/__ending", {
          method: "PUT",
          body: JSON.stringify(is),
        });
      assert.equal(r.status, 204);
    };
    const headers = { cookie: `githost_session=${SESSION}` };
    t.after(() => ending(null));
    const pressed = await fetch(`${base}/agents/ada/builder-1`, {
      method: "POST",
      body: new URLSearchParams({ action: "stop" }),
      headers: {
        ...headers,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(pressed.status, 303);
    assert.equal(pressed.headers.get("location"), "/agents/ada/builder-1");
    await ending("yet");
    const page = async () =>
      (await fetch(`${base}/agents/ada/builder-1`, { headers })).text();
    const html = await page();
    assert.match(html, /class="ah-unheard"[^>]*>still finishing on [^<]+</);
    const note = html.slice(html.indexOf('id="ending"'));
    assert.match(
      note,
      /^[^>]*>\s*<div class="flash flash-accent[\s\S]*?builder-1(?:'|&#39;)s session is still ending\.<\/strong>[\s\S]*?this note goes once the session has ended\. builder-1 isn(?:'|&#39;)t stopped/,
    );
    // It isn't stopped, so nothing says that it is.
    assert.doesNotMatch(html, /id="halt-h"/);
    assert.match(note, /write to it then and it starts again/);
    // So does what she writes to one that answers to somebody else, where she may start it herself.
    await ending("theirs");
    const theirs = await page();
    assert.match(
      theirs.slice(theirs.indexOf('id="ending"')),
      /builder-1 isn(?:'|&#39;)t stopped: write to it then and it starts again, going on with its conversation\./,
    );
    // Over, both are gone. What she wrote since should have started it, and didn't: it says so, and never to write.
    await ending("over");
    const over = await page();
    assert.doesNotMatch(over, /id="ending"|still finishing/);
    assert.match(
      over,
      /builder-1 isn(?:'|&#39;)t running\. What you wrote <time[^>]*>[^<]+<\/time> hasn(?:'|&#39;)t started it\. Your words are kept: start builder-1 again, and builder-1 reads them first\./,
    );
    assert.match(over, /Start it again…/);
    assert.doesNotMatch(over, /Write to it and it starts again/);
    // Auth said why it couldn't: that, and what to do about it, instead of that there may be something in the way.
    await ending("refused");
    const refused = await page();
    assert.match(
      refused,
      /You wrote to it <time[^>]*>[^<]+<\/time>, and builder-1 didn(?:'|&#39;)t start again: ada has no computer connected to run it on\. What you sent is kept: once that(?:'|&#39;)s put right, start builder-1 again, and builder-1 reads it first\./,
    );
    assert.doesNotMatch(
      refused,
      /hasn(?:'|&#39;)t started it|is starting again/,
    );
    assert.doesNotMatch(refused, /Sending this starts it again/);
    // Its budget spent, that's what stops it: said with the way to fund it, and never that writing starts it.
    await ending("spent");
    const spent = await page();
    assert.match(
      spent,
      /builder-1 isn(?:'|&#39;)t running, and its \$5\.00 budget is spent\. <a href="[^"]*fund=1#fund"[^>]*>Fund it…<\/a> and it starts again by itself, and reads what you sent\./,
    );
    assert.doesNotMatch(spent, /5\.00004|Write to it and it starts/);
    // Funded since: nothing is left to press, and it isn't told to be funded first.
    await ending("funded");
    const funded = await page();
    assert.match(
      funded,
      /builder-1 has money again\. It starts by itself in about a minute, and reads what you sent\./,
    );
    assert.doesNotMatch(funded, /fund it first|budget is spent/);
    // What it hadn't pushed was refused for a key in it: its page says so, and that the work is still there.
    await ending("keyed");
    assert.match(
      await page(),
      /What an earlier session hadn(?:'|&#39;)t pushed couldn(?:'|&#39;)t be saved to githost, because something in it looks like a key or a secret\. It(?:'|&#39;)s still in its folder on githost(?:'|&#39;)s own machine, and builder-1 is told so when builder-1 next starts\./,
    );
    // Its machine is githost's, and still up: said with what that means, though nobody stopped it (githost#1081).
    const stays =
      /The githost machine it ran on usually shuts down within a few minutes\. Until it does, anything builder-1 left running there goes on/;
    const on = await page();
    assert.match(on, /class="ah-unheard"[^>]*>its machine is still on</);
    assert.match(on, stays);
    assert.doesNotMatch(over, stays);
    // With no budget of its own, whose it spends from is named, with the way to fund that one, before anybody writes.
    await ending("above");
    const aboveRead = await fetch(`${base}/agents/ada/builder-1`, { headers });
    const above = await aboveRead.text();
    const above$ = above.replaceAll("&#39;", "'").replaceAll("&amp;", "&");
    assert.match(
      above$,
      /builder-1 isn't running\. It has no budget of its own, and spends from ledger-bot's, which is spent\. <a href="\/agents\/ada\/ledger-bot\?[^"]*fund=1#fund"[^>]*>Fund ledger-bot…<\/a> first, then write to it or start it again\./,
    );
    assert.match(
      above$,
      /builder-1 spends from ledger-bot's budget, which is spent\. builder-1 reads this once that budget is funded/,
    );
    assert.doesNotMatch(above, /Sending this starts it again/);
  });

  void test("what came of a message sent under a session's log is said at its box, sent or refused (githost#1081)", async () => {
    const at = `${base}/agents/ada/builder-1/sessions/s2`;
    const headers = { cookie: `githost_session=${SESSION}` };
    for (const [text, said] of [
      ["Use meters.", "Done."],
      ["", "Not done."],
    ] as const) {
      const sent = await fetch(at, {
        method: "POST",
        body: new URLSearchParams({ action: "message", text }),
        headers: {
          ...headers,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
      assert.equal(sent.status, 303);
      const to = new URL(sent.headers.get("location")!, base);
      assert.equal(to.hash, "#written");
      // Only githost's own redirect may put words there (lib/flash.ts).
      const stamped = /githost_flash=[^;]*/.exec(
        sent.headers.get("set-cookie") ?? "",
      )?.[0];
      const html = await (
        await fetch(to, {
          headers: { cookie: `${headers.cookie}; ${stamped ?? ""}` },
        })
      ).text();
      const box = html.indexOf('id="written"');
      assert.ok(box > html.indexOf('id="tx-h"'), "the box is under the log");
      const outcomes = [...html.matchAll(/<strong[^>]*>(Done\.|Not done\.)</g)];
      assert.deepEqual(
        outcomes.map((m) => m[1]),
        [said],
      );
      const { index } = outcomes[0]!;
      assert.ok(index > box && index < html.indexOf("data-write-box", box));
    }
  });

  void test("told to wait until tomorrow, an agent is resting on its page, with when it was written to (githost#1067)", async (t) => {
    if (server === undefined) throw new Error("the workers aren't up");
    const up = server;
    // Its Account has it at rest, and its row in its home has when she wrote.
    const told = async (is: boolean) => {
      for (const [domain, worker, name] of [
        ["AccountDomain", "githost-web", `a${String(2 ** 40 + 1)}`],
        ["TenantDomain", "githost-web", "t101"],
      ] as const) {
        const ns = await up.getDurableObjectNamespace(domain, worker);
        const r = await ns
          .get(ns.idFromName(name))
          .fetch("https://domain/__told", {
            method: "PUT",
            body: JSON.stringify(is),
          });
        assert.equal(r.status, 204);
      }
    };
    t.after(() => told(false));
    await told(true);
    // Its own page, and one under its header, which read it apart.
    for (const [path, most] of [
      ["", 22],
      ["/messages", 9],
    ] as const) {
      const r = await fetch(`${base}/agents/ada/builder-1${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
      const html = await r.text();
      const header = html.slice(
        html.indexOf('data-live-part="header"'),
        html.indexOf("</header>", html.indexOf('data-live-part="header"')),
      );
      assert.match(header, /id="ah-state"[\s\S]*?>Resting</);
      assert.match(
        header,
        /You wrote to it <time[^>]*>4\sminutes\sago<\/time>\./,
      );
      assert.doesNotMatch(header, /Goal open|goes on (?:when|once)/);
      // What it said last is told as before or after her words, never as before its rest alone.
      if (path === "")
        assert.match(
          html,
          /Resting <time[^>]*>[^<]+<\/time>\. (?:Before|After) you wrote, it said:/,
        );
      const calls = Number(r.headers.get("x-githost-web-subrequests"));
      assert.ok(calls <= most, `${path}: ${String(calls)} calls`);
    }
  });

  void test("a retired agent's page says that a download isn't complete, and which files it lacks, before it's pressed (githost#1023)", async () => {
    if (server === undefined) throw new Error("the workers aren't up");
    const ns = await server.getDurableObjectNamespace(
      "AccountDomain",
      "githost-web",
    );
    const put = async (rows: readonly object[]) => {
      const r = await ns
        .get(ns.idFromName(`a${String(2 ** 40 + 40)}`))
        .fetch("https://account/__left", {
          method: "PUT",
          body: JSON.stringify(rows),
        });
      assert.equal(r.status, 204);
    };
    const left = {
      hidden: false,
      why: "the push was refused",
      bytes: 48_213,
      files: 4,
      goesAt: Date.now() + 27 * 86_400_000,
      may: true,
      who: null,
    };
    await put([
      {
        ...left,
        id: 1,
        folder: "week-numbers",
        repository: "ada/week-numbers",
        missing: {
          files: 7,
          names: ["notes/key.pem", "tides.bin"],
          folders: false,
        },
      },
      { ...left, id: 2, folder: "/files", repository: null, missing: null },
    ]);
    try {
      const html = await (
        await fetch(`${base}/agents/ada/old-scribe`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
      const said =
        /<p[^>]*id="left-missing-1"[^>]*>[\s\S]*?This download isn(?:'|&#39;)t complete\. 7 files couldn(?:'|&#39;)t be read, so they(?:'|&#39;)re missing or cut short: notes\/key\.pem, tides\.bin and 5 more\./;
      assert.match(html, said);
      assert.match(
        html,
        /<a[^>]*href="\/agents\/ada\/old-scribe\/left\?of=1"[^>]*aria-describedby="left-missing-1"/,
      );
      assert.match(html, /href="\/agents\/ada\/old-scribe\/left\?of=2"/);
      assert.doesNotMatch(html, /left-missing-2/);
    } finally {
      await put([]);
    }
  });

  void test("Spend: which agents spent the most and on what, each list adding up to the total, over the days asked", async () => {
    const headers = { cookie: `githost_session=${SESSION}; tz=UTC` };
    // Home and the Agents page lead to it: Home, which says today's, to today.
    for (const from of ["/", "/agents"])
      assert.match(
        await (await fetch(`${base}${from}`, { headers })).text(),
        /href="\/agents\/spend(?:\?days=1)?"/,
        from,
      );
    const page = async (q: string) => {
      const res = await fetch(`${base}/agents/spend${q}`, { headers });
      assert.equal(res.status, 200, q);
      return res.text();
    };
    const week = await page("?mine=1");
    assert.match(week, /\$20\.00 <span[^>]*>in the last 7 days, /);
    // Seven bars, today's last; the agent by name, how much of it all, and the issue it was on.
    assert.equal(week.match(/class="sd-day/g)?.length, 7);
    assert.match(week, /href="\/agents\/ada\/ledger-bot"[^>]*>ledger-bot<\/a>/);
    assert.match(week, /\$12\.00 <span[^>]*>60%<\/span>/);
    assert.match(
      week,
      /href="\/acceptance\/atlas\/issues\/3"[^>]*>Search is slow</,
    );
    // What came of the money, to judge it by, where there's something.
    assert.match(
      week,
      /Merged: <a href="\/acceptance\/atlas\/pull\/9"[^>]*>Search a folder in one pass<\/a> and 2 more</,
    );
    assert.equal(week.match(/12 commits on the default branch/g)?.length, 1);
    // Whether anybody is charged for it.
    assert.match(week, /On a Claude subscription, they count toward/);
    // What the agents it started spent is said beside its own, once, and not for one that started none.
    assert.equal(week.match(/and \$5\.00 by agents below it/g)?.length, 1);
    // One removed since still counts, a goal's words are words, and the rest says it's the rest.
    assert.match(week, />A deleted agent</);
    assert.match(week, /Tidy the &lt;docs/);
    assert.match(
      week,
      /2 other agents, which spent less each<\/span><span[^>]*>\$3\.00/,
    );
    assert.match(week, /Everything else<\/span><span[^>]*>\$1\.00/);
    assert.match(week, /No goal set/);
    assert.match(week, /Goal not recorded: /);
    // How many agents it was, those not named included.
    assert.match(week, /Which agents <span[^>]*>4 agents<\/span>/);
    // Who is spending now: the first few by name, the rest by a press, the one nobody names counted, and on its row.
    assert.match(
      week
        .slice(week.indexOf('class="sp-now'), week.indexOf("</details>"))
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .replaceAll(" ,", ","),
      /6 agents are spending now ?: ledger-bot, tern, plover and 3 others knot, dunlin and 1 more/,
    );
    assert.equal(week.match(/>spending now</g)?.length, 1);
    // Today is beside its week, with what a usual day costs, and what merged today.
    const today = await page("?mine=1&days=1");
    assert.match(today, /\$4\.00 <span[^>]*>today so far/);
    assert.match(today, /No agent is spending now</);
    assert.match(today, /last spent <[^>]*>6\shours ago</);
    assert.match(today, />A usual day is about \$4\.00</);
    assert.match(today, /Which agents <span[^>]*>1 agent<\/span>/);
    assert.equal(today.match(/class="sd-day/g)?.length, 7);
    assert.match(today, /href="\/agents\/spend\?mine=1"[^>]*>All 7 days</);
    assert.doesNotMatch(week, /usual/);
    // An organization that isn't hers to answer for has no page. This month is offered, and a day's bar leads to that day alone, which leads on to the days beside it.
    assert.match(week, /href="\/agents\/spend\?mine=1&(?:amp;)?days=month"/);
    const bar =
      /href="(\/agents\/spend\?mine=1&(?:amp;|#38;)?day=[\d-]+)"/.exec(
        week,
      )?.[1];
    assert.ok(bar !== undefined, "no day is a link");
    const day = await page(
      bar.replace("/agents/spend", "").replace(/&(?:amp;|#38;)/, "&"),
    );
    assert.match(day, /aria-current="true"/);
    assert.equal(day.match(/class="sd-day/g)?.length, 7);
    assert.match(day, />All 7 days<\/a>/);
    assert.match(day, /\$4\.00/);
    assert.doesNotMatch(day, /Tidy the|pull request merged/);
    assert.equal(
      (await fetch(`${base}/agents/spend?org=nobodys`, { headers })).status,
      404,
    );
  });

  void test("Who started whom: each agent under the one that started it, its words whole, what it's on only where the viewer reads it", async () => {
    const headers = { cookie: `githost_session=${SESSION}` };
    // The Agents page leads to it.
    assert.match(
      await (await fetch(`${base}/agents`, { headers })).text(),
      /href="\/agents\/tree"[^>]*>Who started whom</,
    );
    const res = await fetch(`${base}/agents/tree`, { headers });
    assert.equal(res.status, 200);
    // Her organizations (2), how many agents she and at most three of them have (4), the team, which of their
    // repositories she reads, the titles of the issues their goals are (1), plus the shell's.
    const calls = Number(res.headers.get("x-githost-web-subrequests"));
    assert.ok(calls <= 12, `${String(calls)} calls`);
    const page = await res.text();
    // Asked for her own, nothing has to be counted.
    const own = await fetch(`${base}/agents/tree?mine=1`, { headers });
    const ownCalls = Number(own.headers.get("x-githost-web-subrequests"));
    assert.ok(ownCalls <= 8 && ownCalls < calls, `${String(ownCalls)} calls`);
    // A stop she made herself is hers: "you", never her login. Its chip says stopped, so the
    // line under it starts "By", and doesn't say stopped twice.
    assert.match(page, /By you: the ledger moved to books/);
    assert.doesNotMatch(page, /Stopped by you/);
    // Words however old; where she may not read them, that, and never that there are none.
    assert.match(page, /Reading\./);
    assert.match(
      page,
      />fold-diacritics-in-lookups<\/a>(?:(?!<\/li>)[\s\S])*>not available<(?:(?!<\/li>)[\s\S])*You can(?:'|&#39;)t read what it last said/,
    );
    assert.match(page, /<h1[^>]*>Who started whom</);
    // Depth first, each under the one that started it: helper and ledger-bot in a list inside
    // builder-1's item, fold-diacritics-in-lookups in one inside helper's.
    const at = (name: string) => page.indexOf(`>${name}</a>`);
    const order = [
      "builder-1",
      "helper",
      "fold-diacritics-in-lookups",
      "ledger-bot",
    ].map(at);
    assert.ok(
      order.every((n, i) => n > 0 && (i === 0 || n > order[i - 1]!)),
      `not depth first: ${order.join(",")}`,
    );
    assert.ok((page.match(/<ul class="at/g)?.length ?? 0) >= 3, "not nested");
    // A revoked agent isn't on the team.
    assert.doesNotMatch(page, />old-bot<\/a>/);
    assert.doesNotMatch(page, /vault|hidden\.md/);
    // Those it started that the page doesn't hold lead to the part of the tree below it.
    assert.match(
      page,
      /href="\/agents\/tree\?under=ada%2F[^"]+"[^>]*>Show the \d+ agents? [^<]+ started</,
    );
    const below = await fetch(`${base}/agents/tree?under=ada%2Fledger-bot`, {
      headers: { cookie: `${headers.cookie}; tz=UTC` },
    });
    assert.equal(below.status, 200);
    const belowPage = await below.text();
    // One that waits for her review waits for her, as its own page says (githost#981).
    assert.match(
      belowPage,
      />csv-writer<\/a>(?:(?!<\/li>)[\s\S])*Waiting for you/,
    );
    assert.match(belowPage, /<h1[^>]*>Started by ledger-bot</);
    // What they all spent, as Spend says it: more than those listed did, since one has retired.
    assert.match(
      belowPage,
      /2 agents · \$185\.20 spent in the last 30 days, retired agents included/,
    );
    // Once they've all retired there's no row left, and what they spent is still said (program#191).
    const retired = await (
      await fetch(`${base}/agents/tree?under=ada%2Fold-scribe`, { headers })
    ).text();
    assert.match(retired, /old-scribe has no agents now/);
    assert.match(
      retired,
      /Those that worked here have retired\. They spent \$0\.33 in the last 30 days\./,
    );
    // Its own page says the same number of the same days, and leads here.
    const lead = await (
      await fetch(`${base}/agents/ada/ledger-bot`, {
        headers: { cookie: `${headers.cookie}; tz=UTC` },
      })
    ).text();
    assert.match(
      lead,
      /href="\/agents\/tree\?under=ada%2Fledger-bot"[^>]*>The agents below it<\/a> spent \$185\.20 in the last 30 days/,
    );
    // And each row is what that agent spent of it, not all it ever has.
    assert.match(belowPage, /spent <\/span>\$96\.80</);
    assert.match(belowPage, /spent <\/span>\$30\.40</);
    assert.match(belowPage, />csv-reader<\/a>[\s\S]*?>csv-writer<\/a>/);
    assert.equal(
      (await fetch(`${base}/agents/tree?under=ada%2Fnobody`, { headers }))
        .status,
      404,
    );
    // A cursor that's no place in the tree reads from the top.
    const stale = await fetch(`${base}/agents/tree?after=zz`, { headers });
    assert.equal(stale.status, 200);
    assert.match(await stale.text(), />builder-1</);
  });

  void test("a person creates an organization they own, and a refused name is the form's error", async () => {
    const cookie = `githost_session=${SESSION}`;
    const create = (login: string, extra: Record<string, string> = {}) =>
      fetch(`${base}/organizations/new`, {
        method: "POST",
        body: new URLSearchParams({ login, name: "", base: "write", ...extra }),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const form = await (
      await fetch(`${base}/organizations/new`, { headers: { cookie } })
    ).text();
    assert.match(form, /will be its owner/);
    assert.match(form, /value="read" checked/);
    // The "+" menu offers it, and so does /orgs.
    const home = await (
      await fetch(`${base}/`, { headers: { cookie } })
    ).text();
    assert.match(home, /href="\/organizations\/new"/);
    const made = await create("lab");
    assert.equal(made.status, 303);
    assert.equal(made.headers.get("location"), "/lab");
    const taken = await create("taken", { name: "Our lab" });
    assert.equal(taken.status, 200);
    const again = await taken.text();
    assert.match(again, /taken is taken: choose another name/);
    // The name is what's wrong: its field says so too, and takes focus.
    assert.match(again, /id="org-login"[^>]*aria-invalid="true"/);
    // What was typed stays.
    assert.match(again, /value="Our lab"/);
    assert.match(again, /value="write" checked/);
    const reserved = await (await create("settings")).text();
    assert.match(reserved, /is reserved/);
    // The base role asked for is refused once the org is made: success, its page says what's left.
    const leftRead = await create("lab", { base: "admin" });
    assert.equal(leftRead.status, 303);
    assert.equal(leftRead.headers.get("location"), "/lab?made=base-read");
    const notice = await (
      await fetch(`${base}/acceptance?made=base-read`, { headers: { cookie } })
    ).text();
    assert.match(
      notice,
      /is made\.[\s\S]*?The base permissions you chose may not be set, and may still be Read\. Look in <a href="\/orgs\/acceptance\/settings\/member-privileges"[^>]*>Member privileges<\/a>/,
    );
  });

  void test("signed out, a repository the API refuses is not found; other pages redirect to sign-in", async () => {
    // The mock answers every signed-out API call 401, as for a private repository.
    const repo = await fetch(`${base}/acceptance/atlas`, {
      redirect: "manual",
    });
    assert.equal(repo.status, 404);
    const res = await fetch(`${base}/repos`, { redirect: "manual" });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/signin?next=%2Frepos");
    // Your agents' pages under /agents/, beside the agents' public profiles, ask you to sign in too.
    for (const path of ["/agents/spend", "/agents/stopped", "/agents/tree"]) {
      const mine = await fetch(`${base}${path}`, { redirect: "manual" });
      assert.equal(mine.status, 303, path);
      assert.equal(
        mine.headers.get("location"),
        `/signin?next=${encodeURIComponent(path)}`,
      );
    }
  });

  void test("a session that ended goes to sign in again from any page, and back after", async () => {
    // A cookie auth no longer takes: someone who was signed in. Home and a repository's page send
    // them to sign in, as every other page does, never to the front page or a "not found".
    const ended = { cookie: "githost_session=ended.session" };
    for (const [path, to] of [
      ["/", "/signin?again=1"],
      ["/acceptance/atlas", "/signin?next=%2Facceptance%2Fatlas&again=1"],
      ["/repos", "/signin?next=%2Frepos&again=1"],
    ] as const) {
      const res = await fetch(`${base}${path}`, {
        headers: ended,
        redirect: "manual",
      });
      assert.equal(res.status, 303, path);
      assert.equal(res.headers.get("location"), to, path);
      assert.match(
        res.headers.get("set-cookie") ?? "",
        /githost_session=/,
        path,
      );
    }
    // The sign-in page says why, calmly, and where it goes back to, in words.
    const page = await fetch(
      `${base}/signin?next=%2Facceptance%2Fatlas%2Fissues%2F7&again=1`,
    );
    const html = (await page.text()).replace(/<[^>]+>/g, "");
    assert.match(html, /Sign in again/);
    assert.match(
      html,
      /session on .+ ended, so you(&#39;|')ve been signed out/,
    );
    assert.match(html, /go straight back to issue #7 in acceptance\/atlas\./);
  });

  void test("a repository's front pages list who is added directly, with their limits", async () => {
    for (const path of ["/acceptance/atlas", "/acceptance/atlas/tree"]) {
      const res = await fetch(`${base}${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
      assert.equal(res.status, 200, path);
      const panel =
        (await res.text()).split('id="access-h"')[1]?.split("</section>")[0] ??
        "";
      const text = panel.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
      assert.match(
        text,
        /scout.*writer.*limited to branches under feature\/.*changing only docs\//,
        path,
      );
      // ada and grace reach it through the org: they're on People, not here.
      assert.doesNotMatch(text, /\b(grace|ada)\b/, path);
      // An owner knows what lets them in.
      assert.doesNotMatch(text, /You have access/, path);
    }
  });

  void test("a person's own private repository says they let nobody else in, and who hasn't accepted yet", async () => {
    const page = await (
      await fetch(`${base}/ada/notes`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    const panel = page.split('id="access-h"')[1]?.split("</section>")[0] ?? "";
    assert.match(
      panel.replace(/<[^>]+>/g, "").replace(/\s+/g, " "),
      /You haven(?:'|&#39;)t given anybody else access\. ?1 invited, not accepted yet\./,
    );
    assert.match(panel, /href="\/ada\/notes\/settings\/access"/);
  });

  void test("somebody let in by their team is told so beside who is added directly", async () => {
    for (const path of ["/acceptance/atlas", "/acceptance/atlas/tree"]) {
      const res = await fetch(`${base}${path}`, {
        headers: { cookie: `githost_session=${AGENT_SESSION}` },
      });
      assert.equal(res.status, 200, path);
      const panel =
        (await res.text()).split('id="access-h"')[1]?.split("</section>")[0] ??
        "";
      assert.match(
        panel.replace(/<[^>]+>/g, "").replace(/\s+/g, " "),
        /You have access through the core team\./,
        path,
      );
      assert.match(panel, /href="[^"]*\/teams\/core"/, path);
    }
  });

  void test("signed out, a profile shows what's public about a person, an organization or an agent, whatever they own; a login that names none is not found", async () => {
    const get = (path: string) =>
      fetch(`${base}${path}`, { redirect: "manual" });
    // A person with a public repository: their profile and that repository, at /<login> as at
    // /agents/<login>, with no sign-in.
    for (const path of ["/grace", "/agents/grace"]) {
      const res = await get(path);
      assert.equal(res.status, 200, path);
      const page = await res.text();
      assert.match(page, /<h1 class="profile-login"[^>]*>Grace</, path);
      assert.match(page, /href="\/grace\/notes"[^>]*>notes</, path);
    }
    // A person whose only repository is private: their profile all the same, as on GitHub and as
    // GET /api/v3/users/hopper answers anyone, saying they have no public repository and naming
    // nothing private.
    for (const path of ["/hopper", "/agents/hopper"]) {
      const res = await get(path);
      assert.equal(res.status, 200, path);
      const page = await res.text();
      assert.match(page, /<h1 class="profile-login"[^>]*>hopper</i, path);
      assert.match(page, /No public repositories/, path);
      assert.doesNotMatch(page, /diary/, path);
    }
    // An agent: who it is, who answers for it (acceptance's public members, ada among them), and its words and work in a repository that
    // answers anyone. Nothing else it has is there or hinted at, nor the repositories that refused.
    const agent = await get("/agents/acceptance/scout");
    assert.equal(agent.status, 200, "/agents/acceptance/scout");
    const agentPage = await agent.text();
    const main = /<main[\s\S]*<\/main>/.exec(agentPage)?.[0] ?? "";
    assert.match(main, /<h1[^>]*>[^<]*scout</i);
    assert.match(
      main,
      /<a href="\/orgs\/acceptance\/people"[^>]*>The people at acceptance<\/a> answer for what it does/,
    );
    assert.match(main, /Reading the header row <strong>twice<\/strong>/);
    assert.match(
      main,
      /href="\/acceptance\/atlas\/pull\/8"[^>]*>Time the header row</,
    );
    // A bug it fixed says so before its title, with its closing words and what closed it.
    assert.match(
      main,
      />Fixed<\/span> <a href="\/acceptance\/atlas\/issues\/6"[^>]*>The header row is read twice</,
    );
    assert.match(main, /It(&#39;|')s read once now\./);
    assert.match(main, /closed by <a[^>]*>pull request #8</);
    assert.match(main, />acceptance\/atlas<\/a>/);
    assert.doesNotMatch(
      main,
      /diary|legacy|\bada\b|Sessions|Budget|Goal|Spent|Sign in|private/i,
    );
    // No such login, and no such agent: the not-found page.
    for (const path of [
      "/nobody",
      "/agents/nobody",
      "/agents/acceptance/nobody",
    ]) {
      const res = await get(path);
      assert.equal(res.status, 404, path);
      assert.match(await res.text(), /Page not found/, path);
    }
    // An agent's sessions, and the pages of one's own, still ask to sign in, with a way back.
    const sessions = await get("/agents/grace/sessions");
    assert.equal(sessions.status, 303);
    assert.equal(
      sessions.headers.get("location"),
      "/signin?next=%2Fagents%2Fgrace%2Fsessions",
    );
  });

  void test("the image proxy answers at /-/img/ itself, and refuses what isn't signed", async () => {
    // A renderer's marker no one signed (and this build has no key): the placeholder, never a
    // fetch, a page or a sign-in redirect (lib/image-proxy; test/image-proxy.test.ts has the rest).
    for (const method of ["GET", "HEAD"]) {
      const res = await fetch(
        `${base}/-/img/-/aHR0cHM6Ly9pbWcuZXhhbXBsZS9hLnBuZw`,
        { method, redirect: "manual" },
      );
      assert.equal(res.status, 403, method);
      assert.equal(res.headers.get("content-type"), "image/svg+xml");
      assert.equal(
        res.headers.get("x-githost-image-refused"),
        "not a signed image URL",
      );
    }
  });

  void test("a stranger's sign-in page is charged to their address, as its sign-in info is a read", async () => {
    const res = await fetch(`${base}/signin`);
    assert.equal(res.status, 200);
    // The address's page-view limit (PageLimiter) and auth's sign-in info.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "2");
  });

  void test("with no provider's answer waiting, /join starts at sign-in", async () => {
    const res = await fetch(`${base}/join?provider=github&login=grace`, {
      redirect: "manual",
    });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/signin");
  });

  void test("a bad token is refused, a good one sets an HttpOnly session cookie", async () => {
    const form = (token: string) => new URLSearchParams({ name: "ada", token });
    const headers = {
      origin: base,
      "content-type": "application/x-www-form-urlencoded",
    };
    const bad = await fetch(`${base}/signin`, {
      method: "POST",
      body: form("nope"),
      headers,
      redirect: "manual",
    });
    assert.equal(bad.status, 401);
    assert.match(await bad.text(), /don&#39;t match|don't match/);
    const ok = await fetch(`${base}/signin?next=/pulls`, {
      method: "POST",
      body: form(TOKEN),
      headers,
      redirect: "manual",
    });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get("location"), "/pulls");
    const cookie = ok.headers.get("set-cookie") ?? "";
    assert.ok(cookie.startsWith(`githost_session=${SESSION};`), cookie);
    assert.match(cookie, /HttpOnly/i);
  });

  void test("a commit's colors that aren't ready don't hold up its page, which says where the rest are", async () => {
    const at = `/acceptance/atlas/commit/${"a0".repeat(20)}`;
    const cookie = `githost_session=${SESSION}`;
    const read = async (path: string): Promise<Response> =>
      fetch(`${base}${path}`, { headers: { cookie } });
    const fileOf = (html: string): string =>
      /data-path="src\/parse\.ts"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
    const page = await (await read(at)).text();
    assert.match(page, new RegExp(`data-colors="${at}/colors"`));
    assert.match(fileOf(page), /splitOutsideQuotes/);
    assert.doesNotMatch(fileOf(page), /class="t-k"/);
    const colors = await read(`${at}/colors`);
    assert.equal(colors.status, 200);
    const html = await colors.text();
    assert.match(fileOf(html), /class="t-k"/);
    // The diff alone: no page around it, and nothing more to ask for.
    assert.doesNotMatch(html, /<header|data-colors=/);
    // The reader's own view of the diff is the one that's colored.
    assert.match(
      await (await read(`${at}?w=1&diff=split`)).text(),
      new RegExp(`data-colors="${at}/colors\\?w=1&(?:amp;|#38;)?diff=split"`),
    );
    assert.equal(
      (await read(`/acceptance/atlas/commit/${"ee".repeat(20)}/colors`)).status,
      404,
    );
  });

  void test("a comparison's colors that aren't ready don't hold up its page, which says where the rest are", async () => {
    const query = "base=main&head=topic%2F000";
    const read = async (path: string): Promise<Response> =>
      fetch(`${base}/acceptance/atlas/${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    /** Where a page says its colors are, as a browser reads it. */
    const colorsOf = (html: string): string | undefined =>
      /data-colors="\/acceptance\/atlas\/([^"]*)"/
        .exec(html)?.[1]
        ?.replaceAll(/&(?:amp|#38);/g, "&");
    const page = await (await read(`compare?${query}`)).text();
    assert.equal(colorsOf(page), `compare-colors?${query}`);
    assert.match(page, /Commas inside quotes/);
    assert.doesNotMatch(page, /class="t-k"/);
    const colors = await read(`compare-colors?${query}`);
    assert.equal(colors.status, 200);
    const html = await colors.text();
    assert.match(html, /class="t-k"/);
    // The diff alone: no page around it, and nothing more to ask for.
    assert.doesNotMatch(html, /<header|data-colors=/);
    // One file of it, a pull request's heads and the reader's own view all go along.
    for (const more of [
      "&file=src%2Fparse.ts",
      "&w=1&diff=split",
      "&file=src%2Fparse.ts&w=1&diff=split",
    ])
      assert.equal(
        colorsOf(await (await read(`compare?${query}${more}`)).text()),
        `compare-colors?${query}${more}`,
      );
    assert.equal(
      colorsOf(await (await read(`compare?pull=7&onto=main&${query}`)).text()),
      `compare-colors?pull=7&onto=main&${query}`,
    );
    // Colors that take longer than a wait: the answer says where to ask again, and nobody keeps it.
    const long = "compare-colors?base=main&head=topic%2F001";
    const some = await read(long);
    assert.equal(colorsOf(await some.text()), long);
    assert.match(some.headers.get("cache-control") ?? "", /no-store/);
    // A comparison with nothing changed has none to wait for.
    assert.equal(
      colorsOf(await (await read("compare?base=main&head=main")).text()),
      undefined,
    );
    assert.equal((await read("compare-colors?base=main")).status, 404);
  });

  void test("a post that isn't a form, to a page that reads one, is a 400 that says so", async () => {
    const text = (value: string): Uint8Array<ArrayBuffer> =>
      new TextEncoder().encode(value);
    // Bytes carry no type of their own, so the first is sent with none.
    for (const [type, body] of [
      [undefined, text("name=ada&token=x")],
      ["application/json", text("{}")],
      ["multipart/form-data", text("--x--")],
      [
        "multipart/form-data; boundary=x",
        text('--x\r\ncontent-disposition: form-data; name="name"\r\n\r\nad'),
      ],
    ] as const) {
      const res = await fetch(`${base}/signin`, {
        method: "POST",
        body,
        headers: {
          origin: base,
          ...(type === undefined ? {} : { "content-type": type }),
        },
        redirect: "manual",
      });
      const said = await res.text();
      assert.equal(res.status, 400, `${type}: ${said.slice(0, 300)}`);
      assert.match(said, /takes a form/);
    }
  });

  void test("connecting an app: its name is text, the answer goes back to it, an expired request starts again", async () => {
    const cookie = `githost_session=${SESSION}`;
    const page = await fetch(`${base}/connect?req=r1`, { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.match(
      page.headers.get("content-security-policy") ?? "",
      /form-action 'self' https:\/\/app\.example/,
    );
    const html = await page.text();
    assert.match(html, /&lt;b&gt;Notes&lt;\/b&gt; app/);
    assert.doesNotMatch(html, /<b>Notes<\/b>/);
    assert.match(html, /From <code[^>]*>app\.example<\/code>/);
    // One yes: the app is them, for everything they can do, and nothing is approved by name.
    assert.match(html, /can do anything you can do on githost/);
    assert.doesNotMatch(html, /name="act"/);
    for (const [action, location] of [
      ["approve", "https://app.example/callback?code=c1"],
      ["decline", "https://app.example/callback?error=access_denied"],
    ] as const) {
      const res = await fetch(`${base}/connect?req=r1`, {
        method: "POST",
        body: new URLSearchParams({ req: "r1", action }),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
      assert.equal(res.status, 303, action);
      assert.equal(res.headers.get("location"), location, action);
    }
    // A browser her full-access token opened is her: it connects one, and changes how she signs in.
    const byToken = await (
      await fetch(`${base}/connect?req=r1`, {
        headers: { cookie: `githost_session=${TOKEN_SESSION}` },
      })
    ).text();
    assert.match(byToken, /value="decline"/);
    assert.match(byToken, /value="approve"/);
    // An agent's browser is told it can't, and offered only the way back.
    const byAgent = await (
      await fetch(`${base}/connect?req=r1`, {
        headers: { cookie: `githost_session=${AGENT_SESSION}` },
      })
    ).text();
    assert.match(byAgent, /An agent can(?:'|&#39;)t connect an app/);
    assert.match(byAgent, /value="decline"/);
    assert.doesNotMatch(byAgent, /value="approve"/);
    const methods = await (
      await fetch(`${base}/settings/sign-in`, {
        headers: { cookie: `githost_session=${TOKEN_SESSION}` },
      })
    ).text();
    assert.match(methods, /link another first/);
    const expired = await fetch(`${base}/connect?req=expired`, {
      headers: { cookie },
    });
    assert.equal(expired.status, 410);
    assert.match(
      await expired.text(),
      /This request expired\. Start connecting again from the app\./,
    );
  });

  void test("Settings → Connections lists the connected apps and ends one after a confirmation", async () => {
    const cookie = `githost_session=${SESSION}`;
    const html = await (
      await fetch(`${base}/settings/connections`, { headers: { cookie } })
    ).text();
    assert.match(html, /Notes app/);
    assert.match(html, /From<\/dt><dd[^>]*>app\.example/);
    assert.match(html, /Returns to<\/dt><dd[^>]*>app\.example/);
    assert.match(html, /Last used<\/dt><dd[^>]*>Never/);
    const confirm = await (
      await fetch(`${base}/settings/connections?confirm=revoke&id=c1`, {
        headers: { cookie },
      })
    ).text();
    assert.match(confirm, /End the connection to Notes app\?/);
    const end = await fetch(`${base}/settings/connections`, {
      method: "POST",
      body: new URLSearchParams({ action: "revoke", id: "c1" }),
      headers: {
        cookie,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(end.status, 303);
    assert.match(
      end.headers.get("location") ?? "",
      /done=The\+connection\+is\+ended/,
    );
  });

  void test("a commit links the pull request it landed in", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/commit/${"a1".repeat(20)}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(
      page,
      /Merged in <a href="\/acceptance\/atlas\/pull\/3"[^>]*>#3<\/a>/,
    );
  });

  void test("code pages date a commit by its committer date; its page says authored, committed and pushed apart", async () => {
    // Add parse(): authored Dec 6 10:00, committed Dec 8 10:00, pushed Dec 8 11:00 (test/mock/repo.ts).
    const [authored, committed, pushed] = [
      "2026-12-06T10:00:00.000Z",
      "2026-12-08T10:00:00.000Z",
      "2026-12-08T11:00:00.000Z",
    ];
    const get = async (path: string) =>
      (
        await fetch(`${base}${path}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    const history = await get("/acceptance/atlas/commits");
    assert.match(history, /Commits on Dec 8, 2026/);
    assert.ok(
      history.includes(`datetime="${committed}"`),
      "history dates by the commit",
    );
    assert.ok(
      !history.includes(`datetime="${pushed}"`),
      "history never dates by the push",
    );
    assert.ok(
      !history.includes(`datetime="${authored}"`),
      "nor by the author's date",
    );
    const page = await get(`/acceptance/atlas/commit/${"a0".repeat(20)}`);
    assert.match(
      page,
      new RegExp(
        `As the commit claims:</span> authored by[\\s\\S]*?datetime="${authored}"[\\s\\S]*?committed[\\s\\S]*?datetime="${committed}"`,
      ),
    );
    assert.match(
      page,
      new RegExp(
        `As the host recorded:</span> pushed by[\\s\\S]*?builder-1[\\s\\S]*? to main on [\\s\\S]*?datetime="${pushed}"[\\s\\S]*?verified`,
      ),
    );
    // githost's own check reads by its name, with no link (it has no page) and no "agent".
    assert.match(
      page,
      /reported by <span class="who[^"]*"[^>]*>(?:(?!<a ).)*?<span[^>]*>githost\[bot\]<\/span>\s*<\/span>/s,
    );
  });

  void test("a binary file's blame is a page that says it has no lines to blame, not an error", async () => {
    const res = await fetch(
      `${base}/acceptance/atlas/blame?ref=refs%2Fheads%2Fmain&path=assets%2Flogo.png`,
      { headers: { cookie: `githost_session=${SESSION}` } },
    );
    const page = await res.text();
    assert.equal(res.status, 200, page.slice(0, 300));
    assert.ok(page.includes("Binary file: no lines to blame."));
  });

  void test("a history pushed in one go reads old: legacy's pages date each commit by its own committer date", async () => {
    const get = async (path: string) =>
      (
        await fetch(`${base}${path}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    const pushed = "2026-12-08T10:00:00.000Z";
    const history = await get("/acceptance/legacy/commits");
    for (const day of [
      "Nov 24, 2026",
      "Nov 10, 2026",
      "Oct 27, 2026",
      "Oct 13, 2026",
      "Oct 6, 2026",
    ])
      assert.match(history, new RegExp(`Commits on ${day}`));
    assert.ok(
      !history.includes(`datetime="${pushed}"`),
      "no row dated by the push",
    );
    // A row's date sits beside its author, before who pushed it: after the push it read as the push's.
    assert.match(
      history,
      /Rhea Moon[\s\S]*?<time datetime="2026-11-24T11:00:00.000Z"[\s\S]*?pushed by[\s\S]*?builder-1/,
    );
    const file = await get(
      "/acceptance/legacy/blob?ref=refs%2Fheads%2Fmain&path=tides.md",
    );
    assert.ok(
      file.includes('datetime="2026-11-10T16:45:00.000Z"'),
      "the file's last change, by its commit",
    );
    assert.ok(!file.includes(`datetime="${pushed}"`));
    const blame = await get(
      "/acceptance/legacy/blame?ref=refs%2Fheads%2Fmain&path=tides.md",
    );
    assert.ok(blame.includes('datetime="2026-10-06T09:00:00.000Z"'));
    const moons = await get(`/acceptance/legacy/commit/${"c3".repeat(20)}`);
    assert.match(
      moons,
      /As the commit claims:<\/span> authored by[\s\S]*?datetime="2026-10-20T14:00:00.000Z"[\s\S]*?committed[\s\S]*?datetime="2026-10-27T08:15:00.000Z"/,
    );
    assert.match(
      moons,
      new RegExp(
        `As the host recorded:</span> pushed by[\\s\\S]*?datetime="${pushed}"`,
      ),
    );
    assert.ok(
      moons.includes("moons.md") && !moons.includes("No file changes"),
      "its diff",
    );
    // Past a month the day reads as the site writes it, never ISO; blame leads with the author.
    assert.ok(!history.includes(">2026-1"), "no raw ISO day in history");
    assert.match(blame, /Written by[\s\S]*?Rhea Moon/);
    assert.match(
      blame,
      /Rhea Moon[\s\S]*?<time[^>]*>[^<]*<\/time>[\s\S]*?pushed by builder-1/,
    );
  });

  void test("the inbox puts what's ready for you first, each line through its thread, in a fixed number of calls", async () => {
    const res = await fetch(`${base}/notifications?view=all`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    // Ready for you comes first, with the review requested; then what's only information: a comment where ada
    // takes part, and an account's notice she's read (githost#793).
    assert.match(
      page,
      /<h2 id="g-ready"[^>]*>Ready for you<\/h2>[\s\S]*?Quote-aware CSV parsing[\s\S]*?<h2 id="g-info"[\s\S]*?Empty input crashes parse\(\)/,
    );
    assert.match(page, /<h2 id="g-info"[\s\S]*?used 80% of your plan/);
    // A mention names whoever wrote the words under it, not whoever wrote there last (githost#157).
    const row = page
      .split('<li class="nt-row')
      .find((li) => li.includes("Choose the export columns"))
      ?.replace(/<[^>]*>/g, "")
      .replace(/\s+/g, " ");
    assert.match(
      row ?? "",
      /builder-1.* mentioned you on Choose the export columns/,
    );
    assert.match(row ?? "", /should the first column be the date\?/);
    assert.doesNotMatch(row ?? "", /grace/);
    // Each line opens through its thread, which reads it and goes on to the one act it asks.
    // Said as /agents says it (lib/ready.ts): the sender, "requested your review on", the item, and a Review button.
    assert.match(
      page,
      /requested your review on <a class="n-title"[^>]*href="\/notifications\/41"[^>]*>Quote-aware CSV parsing/,
    );
    assert.match(
      page,
      /aria-label="Review: Quote-aware CSV parsing"[^>]*>[\s\S]*?Review/,
    );
    assert.match(
      page,
      /href="\/notifications\/42"[^>]*>(?:<span class="sr-only"[^>]*>Unread: <\/span>)?Can you look at the parser\?/,
    );
    assert.match(page, /Quoted fields with commas split in two\./);
    assert.match(page, /href="\/notifications\/44"/);
    // A run waiting for approval says who has it, and its button opens the pull request.
    assert.match(
      page,
      /has a run waiting for your approval on <a class="n-title"[^>]*href="\/notifications\/46"[^>]*>Stream large files/,
    );
    assert.match(
      page,
      /aria-label="Open #4: Stream large files"[^>]*>[\s\S]*?Open #4/,
    );
    // A review asked for in a repository since archived waits on no one: information, with no button.
    assert.match(
      page,
      /<h2 id="g-info"[\s\S]*?Tidy the old notes[\s\S]*?Repository archived/,
    );
    assert.doesNotMatch(page, /aria-label="Review: Tidy the old notes"/);
    // An offer, not a backlog: no count beside Ready for you.
    assert.doesNotMatch(
      page,
      /<h2 id="g-ready"[^>]*>Ready for you<\/h2>\s*<span/,
    );
    // identify, the unread count, three reads of the Inbox (the page's, what's ready, the newest 100) each with the directory's names, the reader's orgs (2), what waits on them to merge (3), which repositories asked something are archived, and which agents wait on them (4 here).
    assert.equal(
      res.headers.get("x-githost-web-subrequests"),
      SUBREQUESTS_NOTIFICATIONS,
    );
  });

  void test("marking everything read is taken back from the line that says it's done (githost#157)", async () => {
    const cookie = `githost_session=${SESSION}`;
    const press = async (form: Record<string, string>) => {
      const r = await fetch(`${base}/notifications`, {
        method: "POST",
        headers: { cookie, origin: base },
        body: new URLSearchParams(form),
        redirect: "manual",
      });
      return {
        to: new URL(r.headers.get("location") ?? "", base),
        // The notice shows only with the stamp its redirect sets (lib/flash.ts).
        stamp: r.headers.get("set-cookie")?.split(";")[0] ?? "",
      };
    };
    const said = (at: { to: URL }, key: string) =>
      at.to.searchParams.get(key) ?? "";
    const after = await press({ action: "read-all" });
    assert.equal(said(after, "done"), "Marked everything read.");
    const page = await (
      await fetch(after.to, {
        headers: { cookie: `${cookie}; ${after.stamp}` },
      })
    ).text();
    const id =
      /name="action" value="unread-all"[\s\S]{0,120}?name="id" value="(\d+)"/.exec(
        page,
      )?.[1] ?? "";
    assert.equal(id, said(after, "undo"));
    const undone = await press({ action: "unread-all", id });
    assert.match(said(undone, "done"), /unread again/);
    // One that something was marked read after says so, and nothing is claimed.
    const late = await press({ action: "unread-all", id: "5" });
    assert.match(said(late, "failed"), /can't be undone/);
  });

  void test("a message passed on from a retired agent says whom it was written to, and when (#741)", async () => {
    const page = await (
      await fetch(`${base}/notifications/460`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    const said = page.replace(/<[^>]*>/g, "").replace(/\s+/g, " ");
    assert.match(
      said,
      /Written to ada\/old-scribe, which has since been retired, so it comes to you/,
    );
    // When it was written, two days before the stand-ins' noon of December 9, and not when it came.
    assert.match(page, /datetime="2026-12-07T12:00:00/);
    assert.doesNotMatch(page, /datetime="2026-12-09T11:00:00/);
  });

  void test("a message thread opens here; any other thread is read and opens its one act", async () => {
    const message = await fetch(`${base}/notifications/42`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(message.status, 200);
    const words = await message.text();
    assert.match(words, /Quoted fields with commas split in two\./);
    // Its Markdown is drawn, as on the agent's own page, and HTML in it stays words.
    assert.match(
      words,
      /<li>\s*<strong>North pier<\/strong> &lt;b&gt;first&lt;\/b&gt;/,
    );
    const pull = await fetch(`${base}/notifications/41`, {
      headers: { cookie: `githost_session=${SESSION}` },
      redirect: "manual",
    });
    assert.equal(pull.status, 303);
    // A review requested opens the conversation, where what the change is for is (githost#157).
    assert.match(
      pull.headers.get("location") ?? "",
      /^\/acceptance\/atlas\/pull\/3$/,
    );
    const notice = await fetch(`${base}/notifications/44`, {
      headers: { cookie: `githost_session=${SESSION}` },
      redirect: "manual",
    });
    assert.equal(notice.status, 303);
    assert.equal(notice.headers.get("location"), "/settings/billing");
    // One about an issue opens the issue, not its repository.
    const unstarted = await fetch(`${base}/notifications/461`, {
      headers: { cookie: `githost_session=${SESSION}` },
      redirect: "manual",
    });
    assert.equal(unstarted.status, 303);
    assert.match(
      unstarted.headers.get("location") ?? "",
      /^\/acceptance\/atlas\/issues\/5$/,
    );
    const gone = await fetch(`${base}/notifications/999`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(gone.status, 404);
  });

  void test("a page a browser fetches before it's opened marks nothing read and begins no visit (#1190)", async () => {
    const ask = (path: string, purpose?: string, cookie = SESSION) =>
      fetch(base + path, {
        headers: {
          ...(cookie === "" ? {} : { cookie: `githost_session=${cookie}` }),
          ...(purpose === undefined ? {} : { "sec-purpose": purpose }),
          "sec-fetch-dest": "document",
        },
        redirect: "manual",
      });
    for (const purpose of ["prefetch", "prefetch;prerender"])
      for (const path of ["/", "/notifications/42", "/notifications/41"]) {
        const early = await ask(path, purpose);
        // An error is what makes the browser throw it away; nothing of theirs is in it, and nothing was asked for.
        assert.equal(early.status, 403, `${path} ${purpose}`);
        assert.equal(await early.text(), "Not before it's opened.");
        assert.equal(early.headers.get("location"), null);
        assert.match(early.headers.get("cache-control") ?? "", /no-store/);
        assert.ok(
          Number(early.headers.get("x-githost-web-subrequests")) <= 2,
          `${path} asked ${String(early.headers.get("x-githost-web-subrequests"))}`,
        );
      }
    assert.equal((await ask("/")).status, 200);
    assert.equal((await ask("/notifications/42")).status, 200);
    assert.equal((await ask("/notifications/41")).status, 303);
    // A stranger's front page begins no visit, and a page that only reads is anybody's to have ready.
    assert.equal((await ask("/", "prefetch", "")).status, 200);
    assert.equal((await ask("/notifications", "prefetch")).status, 200);
  });

  void test("a message from an agent shows what you've sent it since, from its timeline (program#185)", async () => {
    const res = await fetch(`${base}/notifications/45`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(
      page,
      /It keeps quoted commas whole\.[\s\S]*?replied[\s\S]*?Thanks, I(?:'|&#39;)ll review it this afternoon\.[\s\S]*?Reply to ada\/builder-1/,
    );
    // What was sent before the message isn't under it.
    assert.doesNotMatch(page, /Start on the parser when you can/);
  });

  void test("an inbox narrowed to one repository says it's that one that's empty, and leads back to all", async () => {
    const res = await fetch(
      `${base}/notifications?view=participating&repo=acceptance%2Fempty-repo`,
      { headers: { cookie: `githost_session=${SESSION}` } },
    );
    const page = await res.text();
    assert.match(page, /Nothing in empty-repo you(?:'|&#39;)re part of/);
    assert.match(
      page,
      /href="\/notifications\?view=participating"[^>]*>[\s\S]{0,80}?Show every repository/,
    );
    assert.doesNotMatch(page, /No conversations you(?:'|&#39;)re in/);
  });

  void test("search finds the repositories the viewer reads, by name, in one call", async () => {
    const res = await fetch(`${base}/search?q=atl`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    // A phone's top bar names the page, not what was searched for.
    assert.match(page, /<span class="section-title"[^>]*>Search</);
    assert.match(page, /href="\/acceptance\/atlas"/);
    assert.match(page, /A CSV toolkit written by agents\./);
    // A first page counts.
    assert.match(page, /<h2 id="results-h"[^>]*>1 repository<\/h2>/);
    // identify, the unread count, the merged reads' search, the directory for an owner named "atl", and for the
    // reader's agents, whose they'd be, those named "atl", and those asked for something with it, of her and
    // of her organization.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "8");
    assert.doesNotMatch(page, /See atl's repositories/);
    // Qualifiers reach repo: org: narrows to the owner, pushed:'s ">" isn't code, and one repo
    // doesn't answer is said.
    const ask = async (q: string): Promise<string> =>
      (
        await fetch(`${base}/search?q=${encodeURIComponent(q)}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    assert.match(await ask("atl org:acceptance"), /href="\/acceptance\/atlas"/);
    assert.match(await ask("atl user:someone-else"), /No results/);
    const pushed = await ask("atl pushed:>2020-01-01 stars:>5");
    assert.match(pushed, /href="\/acceptance\/atlas"/);
    assert.doesNotMatch(pushed, /searched per repository/);
    assert.match(pushed, /Searched without[\s\S]{0,400}stars:&gt;5/);
    const none = await (
      await fetch(`${base}/search?q=zzz`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(none, /No results/);
    // A cursor the reads didn't give is the first page; an over-long query says so, not a 500.
    for (const c of ["", "edited"]) {
      const first = await fetch(`${base}/search?q=atl&cursor=${c}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
      assert.equal(first.status, 200);
      assert.doesNotMatch(await first.text(), />\s*Newest\s*</);
    }
    const long = await fetch(`${base}/search?q=${"a".repeat(300)}`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(long.status, 200);
    assert.match(await long.text(), /at most 256 characters/);
  });

  void test("/pulls lists pull requests across repositories, an agent for its owner", async () => {
    const res = await fetch(`${base}/pulls`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /href="\/acceptance\/atlas\/pull\/3"/);
    assert.match(page, /Parse quoted fields/);
    // An agent by its bare name, its full login in the title; "for ada" is left out, ada being the
    // viewer (lib/format.ts ownerObvious).
    assert.match(page, /title="ada\/builder-1"[^>]*>builder-1</);
    assert.doesNotMatch(
      page,
      />builder-1<[\s\S]{0,200}?\bfor\b[\s\S]{0,200}?>ada</,
    );
    // A conflicting pull request: its chip, and whose move it is.
    assert.match(page, /Stream large files[\s\S]{0,2000}?conflicts/);
    // In a sentence the agent is its bare name; its head was pushed three times.
    assert.match(page, />builder-1 needs to update the branch with main</);
    assert.match(page, /revision 3/);
    // A queued pull says its place, from the merged reviews.
    assert.match(page, /In the merge queue · 2nd/);
    assert.doesNotMatch(page, /Read headers/);
    // identify, the unread count, the merged reviews, their people and their repositories.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "5");
    const closed = await (
      await fetch(`${base}/pulls?state=closed`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(closed, /Read headers/);
    assert.doesNotMatch(closed, /Parse quoted fields/);
  });

  void test("/activity draws the merged feed, an agent's push for its owner, and polls our tail", async () => {
    const res = await fetch(`${base}/activity`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /opened[\s\S]{0,300}?Stream large files/);
    assert.match(
      page,
      /approved[\s\S]{0,300}?href="\/acceptance\/atlas\/pull\/3"/,
    );
    assert.match(
      page,
      /commented on[\s\S]{0,300}?href="\/acceptance\/atlas\/issues\/5"/,
    );
    // An agent by its bare name, its full login in the title; "for ada" is left out, ada being the
    // viewer (lib/format.ts ownerObvious).
    assert.match(page, /title="ada\/builder-1"[^>]*>builder-1</);
    assert.doesNotMatch(
      page,
      />builder-1<[\s\S]{0,200}?\bfor\b[\s\S]{0,200}?>ada</,
    );
    assert.doesNotMatch(page, />ada\/builder-1</);
    assert.match(page, /stream/);
    // A label isn't something Activity says.
    assert.doesNotMatch(page, /labeled/);
    // A comment's and a review's opening words, and how a pull request merged, and where.
    assert.match(
      page,
      /The second row splits at the newline inside the quotes: \(code\) …/,
    );
    assert.match(page, /Reads right to me\./);
    assert.match(
      page,
      /merged[\s\S]{0,400}?href="\/acceptance\/atlas\/pull\/2"[\s\S]{0,1200}?into[\s\S]{0,600}?main/,
    );
    assert.match(page, /squash as/);
    // A merge past its branch's rule says what it skipped, the check by its name in code, as the pull
    // request's page says it.
    assert.match(
      page,
      /bypassing the branch(?:'|&#x27;|&#39;)s rule<\/strong>:(?:<!-- -->)? ?(?:<!-- -->)?failing check <code>test<\/code>(?:<!-- -->)?, (?:<!-- -->)?merge queue required/,
    );
    // A push to a pull request names the revision it made.
    assert.match(
      page,
      /pushed revision 2 to[\s\S]{0,400}?href="\/acceptance\/atlas\/pull\/4"/,
    );
    // A bypasser's push is a push, said past the rule; not "restored".
    assert.match(
      page,
      /pushed to[\s\S]{0,600}?release[\s\S]{0,300}?bypassing the branch(?:'|&#x27;|&#39;)s rule<\/strong>/,
    );
    assert.doesNotMatch(page, /restored[\s\S]{0,600}?release/);
    // The merge's own push to main, and the closing that came with it, are said by its row: seven
    // rows, not nine.
    assert.doesNotMatch(
      page,
      /closed[\s\S]{0,400}?href="\/acceptance\/atlas\/pull\/2"/,
    );
    assert.equal(page.match(/<li class="fe[ "]/g)?.length, 7);
    // The side list counts what the feed shows.
    assert.match(page, /In the latest 7 events/);
    // The owners the merged reads left out are said, not dropped silently.
    assert.match(
      page,
      /Repositories under 1 more account aren(?:'|&#39;)t included here/,
    );
    // identify, the unread count, the merged events, their people and their repositories.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "5");
    // A cursor the reads didn't give shows the newest page.
    const odd = await fetch(`${base}/activity?before=c1.bm9wZQ`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(odd.status, 200);
    assert.match(await odd.text(), /Stream large files/);

    const tail = await fetch(
      `${base}/-/read/events?after=c1.W1sxLCI5Il1d&wait=0`,
      {
        headers: { cookie: `githost_session=${SESSION}` },
      },
    );
    assert.equal(tail.status, 200);
    assert.deepEqual(await tail.json(), {
      events: [],
      cursor: "c1.W1sxLCI5Il1d",
    });
    const stale = await fetch(`${base}/-/read/events?after=c1.bm9wZQ&wait=0`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(stale.status, 410);
    assert.deepEqual(await stale.json(), { cursor: "c1.W1sxLCI5Il1d" });
    // A tail past the feed's window (410 from the reads) restarts from the head, as does a page.
    const gone = await fetch(`${base}/-/read/events?after=c1.Z29uZQ&wait=0`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(gone.status, 410);
    assert.deepEqual(await gone.json(), { cursor: "c1.W1sxLCI5Il1d" });
    const expired = await fetch(`${base}/activity?before=c1.Z29uZQ`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(expired.status, 200);
    assert.match(await expired.text(), /Stream large files/);
    const out = await fetch(`${base}/-/read/events?after=c1.W1sxLCI5Il1d`);
    assert.equal(out.status, 401);
    // A machine's calls too: a save sent to sign in would come back 200 and read as saved.
    const save = await fetch(`${base}/-/machine/file?agent=a/b&path=x`, {
      method: "PUT",
      body: "x",
      redirect: "manual",
    });
    assert.equal(save.status, 401);
  });

  void test("Involving you searches titles across repositories, and says which qualifiers it ignored", async () => {
    const res = await fetch(
      `${base}/search?type=issues&q=${encodeURIComponent("quoted is:open head:v1")}`,
      { headers: { cookie: `githost_session=${SESSION}` } },
    );
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /href="\/acceptance\/atlas\/pull\/3"/);
    assert.match(page, /href="\/acceptance\/atlas\/issues\/5"/);
    assert.match(page, /Searched without[\s\S]{0,200}?head:v1/);
    // identify, the unread count, the merged reviews, their people and their repositories.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "5");
    // With nothing typed: what's open and involves you.
    const open = await (
      await fetch(`${base}/search?type=issues`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(open, /Quoted newlines split rows/);
    assert.doesNotMatch(open, /Read headers/);
    // repo: isn't an oracle on private names (W2): one the viewer can't read reads as one that
    // isn't there, and a stranger is told about neither.
    const repoQ = async (repo: string, cookie: boolean): Promise<string> =>
      (
        await fetch(
          `${base}/search?type=issues&q=${encodeURIComponent("repo:" + repo)}`,
          cookie ? { headers: { cookie: `githost_session=${SESSION}` } } : {},
        )
      ).text();
    const said = (page: string): string =>
      /Nothing matches[\s\S]{0,300}?<\/p>/
        .exec(page)?.[0]
        .replace(/hopper\/\w+/g, "x") ?? "";
    const hidden = await repoQ("hopper/diary", true);
    const missing = await repoQ("hopper/nowhere", true);
    assert.match(hidden, /Nothing matches[\s\S]{0,200}?repo:hopper\/diary/);
    assert.equal(said(hidden), said(missing));
    for (const repo of ["hopper/diary", "hopper/nowhere"])
      assert.doesNotMatch(await repoQ(repo, false), /Nothing matches/);
    // One the viewer reads is searched.
    assert.doesNotMatch(
      await repoQ("acceptance/atlas", true),
      /Nothing matches/,
    );
  });

  void test("a repository's Issues and Pull requests search its titles, the tab deciding which", async () => {
    const pulls = await (
      await fetch(`${base}/acceptance/atlas/search?q=quoted&type=pulls`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(pulls, /Parse quoted fields/);
    assert.doesNotMatch(pulls, /Quoted newlines split rows/);
    const issues = await (
      await fetch(`${base}/acceptance/atlas/search?q=quoted&type=issues`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(issues, /Quoted newlines split rows/);
    assert.doesNotMatch(issues, /Parse quoted fields/);
  });

  void test("the Actions tab lists repo's runs, a run its jobs by stage, and a job its steps", async () => {
    const get = (path: string) =>
      fetch(`${base}${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const list = await get("/acceptance/atlas/actions");
    assert.equal(list.status, 200);
    const runs = pathsAsText(await list.text());
    assert.match(runs, /href="\/acceptance\/atlas\/actions\/runs\/11"/);
    // A run held for approval waits on someone: attention, not danger, and no time taken.
    const fixAt = runs.indexOf("Fix the docs link");
    const heldRow = runs.slice(
      runs.lastIndexOf("<li", fixAt),
      runs.indexOf("</li>", fixAt),
    );
    assert.match(heldRow, /not yet approved/);
    assert.doesNotMatch(heldRow, /danger/);
    assert.doesNotMatch(heldRow, /title="Took"/);
    // ada's own agent, to ada, by its short name (lib/format.ts agentNamed).
    assert.match(runs, /title="ada\/builder-1"[^>]*>builder-1</);
    // identify, the unread count, the repository (2), the workflows and runs, their people.
    assert.equal(list.headers.get("x-githost-web-subrequests"), "8");
    // A workflow named by its file, as GitHub's workflow URL does.
    const oneWorkflow = await get("/acceptance/atlas/actions?workflow=ci.yml");
    // Two more to somebody who writes here and pays: its file, and what it cost.
    assert.equal(oneWorkflow.headers.get("x-githost-web-subrequests"), "10");
    const byFile = await oneWorkflow.text();
    assert.match(byFile, /\.githost\/workflows\/ci\.yml/);
    // What it cost its account this month, to one of its administrators, and the way to the rest of the month.
    assert.match(
      byFile.replace(/\s+/g, " "),
      /\$1\.14 on <a href="\/orgs\/acceptance\/settings\/billing#machines"[^>]*>cloud machines<\/a> this month: 31 jobs, 9 hours</,
    );
    // Where the account doesn't answer, the runs are shown all the same.
    await failRead("t1", "GET", "/usage/machines/workflow", 503);
    try {
      const without = await get("/acceptance/atlas/actions?workflow=ci.yml");
      assert.equal(without.status, 200);
      const text = await without.text();
      assert.match(text, /href="\/acceptance\/atlas\/actions\/runs\/11"/);
      assert.doesNotMatch(text, /billing#machines/);
    } finally {
      await failRead("t1", "GET", "/usage/machines/workflow", null);
    }
    // Nobody else is shown it, nor asks for it: ada's agent only reads the repository.
    const reader = await fetch(
      `${base}/acceptance/atlas/actions?workflow=ci.yml`,
      { headers: { cookie: `githost_session=${AGENT_SESSION}` } },
    );
    assert.equal(reader.status, 200);
    assert.doesNotMatch(await reader.text(), /billing#machines/);
    // Not over every run, nor of one that used none.
    assert.doesNotMatch(runs, /billing#machines/);
    // One nothing starts leaves no run, so the list of every run says so, and its own page says why.
    assert.match(
      runs,
      /Nothing starts <a [^>]*>Deploy<\/a>: its file asks only/,
    );
    assert.doesNotMatch(byFile, /Nothing starts <a/);
    const idle = await (
      await get("/acceptance/atlas/actions?workflow=2")
    ).text();
    assert.match(idle, /Nothing starts this workflow\./);
    assert.doesNotMatch(idle, /billing#machines/);
    assert.match(idle, /check_run<\/code>\./);
    // Somebody who writes here turns CI off, sees who did, and turns it back on; each button says which way.
    const turn = (cookie: string, action: string) =>
      fetch(`${base}/acceptance/atlas/actions?workflow=1`, {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie: `githost_session=${cookie}`,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: `action=${action}`,
      });
    assert.match(byFile, /name="action" value="off"/);
    assert.match(
      (await turn(SESSION, "off")).headers.get("location") ?? "",
      /^\/acceptance\/atlas\/actions\?workflow=1&done=CI\+is\+off\.$/,
    );
    const offPage = await get("/acceptance/atlas/actions?workflow=1");
    // Its file isn't read: there's no running it by hand.
    assert.equal(offPage.headers.get("x-githost-web-subrequests"), "9");
    const isOff = await offPage.text();
    assert.match(isOff, /This workflow is off, on every branch\./);
    assert.match(isOff, /Turned off by/);
    // One of its runs is still going, and the page leads to it.
    assert.match(
      isOff,
      /carries on until somebody cancels it[\s\S]*?workflow=1&(?:amp;|#38;)?status=in_progress"/,
    );
    assert.match(isOff, /name="action" value="on"/);
    assert.doesNotMatch(isOff, /name="action" value="off"|Run workflow/);
    // What it cost this month is still so.
    assert.match(isOff, /billing#machines/);
    const readerSees = await fetch(
      `${base}/acceptance/atlas/actions?workflow=1`,
      { headers: { cookie: `githost_session=${AGENT_SESSION}` } },
    );
    const seen = await readerSees.text();
    assert.match(seen, /This workflow is off, on every branch\./);
    assert.doesNotMatch(seen, /name="action" value="o/);
    // Nobody who only reads turns it, whatever they send.
    await turn(AGENT_SESSION, "on");
    assert.match(
      await (await get("/acceptance/atlas/actions?workflow=1")).text(),
      /This workflow is off/,
    );
    assert.match(
      (await turn(SESSION, "on")).headers.get("location") ?? "",
      /done=CI\+is\+on\+again\./,
    );
    // And one that isn't among the workflows listed, with its runs.
    const beyond = await (
      await get("/acceptance/atlas/actions?workflow=past-the-page.yml")
    ).text();
    assert.match(beyond, /Past the page/);
    assert.match(beyond, /href="\/acceptance\/atlas\/actions\/runs\/11"/);
    const run = await (await get("/acceptance/atlas/actions/runs/11")).text();
    assert.match(
      run,
      /Started by<\/dt><dd[^>]*><a href="\/acceptance\/atlas\/actions\/runs\/12"[^>]*>Tests run 5<\/a>/,
    );
    assert.match(run, /href="\/acceptance\/atlas\/actions\/jobs\/22"/);
    assert.match(run, /failed at Run tests/);
    // Its artifacts: a kept one downloads, an expired one is only named.
    assert.match(run, /actions\/runs\/11\/artifacts\/2"[^>]*>report</);
    assert.match(run, />trace</);
    assert.doesNotMatch(run, /artifacts\/1"/);
    // Triggered by ada's agent, named alone: "for ada" is obvious to ada.
    assert.match(
      run,
      /Triggered by[\s\S]{0,8000}?title="ada\/builder-1"[^>]*>builder-1</,
    );
    // An attempt the run never had shows the latest attempt's jobs, not an empty one.
    assert.match(
      await (await get("/acceptance/atlas/actions/runs/11?attempt=99")).text(),
      /failed at Run tests/,
    );
    // A writer re-runs a finished run (the failed jobs, or all of them), and cancels a queued one.
    assert.match(run, /Re-run failed jobs/);
    assert.match(run, /Re-run all jobs/);
    assert.match(
      await (await get("/acceptance/atlas/actions/runs/12")).text(),
      /Cancel run/,
    );
    const post = (runId: number, action: string) =>
      fetch(`${base}/acceptance/atlas/actions/runs/${String(runId)}`, {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie: `githost_session=${SESSION}`,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: `action=${action}`,
      });
    const rerun = await post(11, "rerun-failed");
    assert.equal(rerun.status, 303);
    assert.match(
      rerun.headers.get("location") ?? "",
      /done=Re-running\+the\+failed/,
    );
    const canceled = await post(12, "cancel");
    assert.match(canceled.headers.get("location") ?? "", /done=Canceling/);
    // repo's refusal is the flash: a finished run can't be canceled.
    const refused = await post(11, "cancel");
    assert.match(
      refused.headers.get("location") ?? "",
      /failed=the\+run\+has\+finished/,
    );
    // A fork's run waits for a writer: Approve and run, which starts it; only a held run approves.
    const held = await (await get("/acceptance/atlas/actions/runs/13")).text();
    assert.match(held, /not yet approved/);
    assert.match(held, /Approve and run/);
    // It waits on someone, so it reads as attention; it hasn't started, so no Took, and no jobs.
    assert.match(
      held,
      /label-attention[^"]*"[^>]*>[\s\S]{0,400}not yet approved/,
    );
    assert.match(
      held,
      /Someone who can write the whole repository approves it\./,
    );
    assert.match(held, /<dt[^>]*>Queued<\/dt>/);
    assert.doesNotMatch(held, /<dt[^>]*>Took<\/dt>/);
    assert.match(held, /No jobs until it's approved\./);
    assert.doesNotMatch(held, /Re-run all jobs/);
    // A run past 30 days can't be re-run, as on GitHub: no buttons, and the page says why.
    const old = await (await get("/acceptance/atlas/actions/runs/14")).text();
    assert.doesNotMatch(old, /Re-run (all|failed) jobs/);
    assert.match(
      old,
      /Runs can be re-run for 30 days, and this one is older\./,
    );
    // Its job never started, at the month's limit on machines. Where to raise it is a link, on the run's page and the
    // job's (githost#919).
    if (server === undefined) throw new Error("the workers aren't up");
    const ns = await server.getDurableObjectNamespace(
      "RepoDomain",
      "githost-web",
    );
    const billing = "/orgs/acceptance/settings/billing#machines";
    await ns.get(ns.idFromName("r7")).fetch("https://repo/__billing", {
      method: "PUT",
      body: base + billing,
    });
    for (const path of ["runs/14", "jobs/26"])
      assert.ok(
        (
          await (await get("/acceptance/atlas/actions/" + path)).text()
        ).includes(
          `Billing, for acceptance: <a href="${billing}">${base}${billing}</a>`,
        ),
        path,
      );
    // Why it ended is said once, though it's among the job's annotations too.
    const stopped = await (
      await get("/acceptance/atlas/actions/jobs/26")
    ).text();
    assert.equal(stopped.split("Billing, for acceptance").length - 1, 1);
    assert.doesNotMatch(stopped, /aria-label="Annotations"/);
    const approve = await post(13, "approve");
    assert.match(approve.headers.get("location") ?? "", /done=Approved/);
    const notHeld = await post(11, "approve");
    assert.match(
      notHeld.headers.get("location") ?? "",
      /failed=the\+run\+isn%27t\+waiting/,
    );
    // The job's stored log, step by step; a long one says where the page stops reading it.
    const job = await (await get("/acceptance/atlas/actions/jobs/22")).text();
    // What the job said of itself comes first, with githost's own address a link and no file named; then what it said
    // of files, the first few and the rest a press away; then how many more there are. All before its steps.
    const said = job.indexOf("no value here: DEPLOY_KEY");
    assert.ok(said > 0, "why it may have failed");
    assert.match(
      job,
      /<a href="\/acceptance\/atlas\/settings\/secrets\/actions">http[^<]*\/settings\/secrets\/actions<\/a>/,
    );
    assert.doesNotMatch(job, /\.github, line 1/);
    const lines = [1, 2, 3, 7].map((n) =>
      job.indexOf(`unused import ${String(n)}`),
    );
    const press = job.indexOf("Show 5 more annotations");
    const order = [said, lines[0], lines[1], press, lines[2], lines[3]];
    assert.deepEqual(
      order,
      order.toSorted((a, b) => Number(a) - Number(b)),
    );
    assert.match(
      job,
      /href="\/acceptance\/atlas\/blob\?ref=c{40}&amp;path=src%2Fparse\.ts#L4"/,
    );
    assert.match(job, /It made 1 more\./);
    assert.ok(job.indexOf('id="log-h"') > press, "before its steps");
    // A job that made none says nothing of them.
    assert.doesNotMatch(
      await (await get("/acceptance/atlas/actions/jobs/21")).text(),
      /aria-label="Annotations"/,
    );
    // A job whose run was deleted is still linked from its commit's checks: it says so, and how it ended.
    const ofDeleted = await get("/acceptance/atlas/actions/jobs/27");
    assert.equal(ofDeleted.status, 410);
    const deletedSays = await ofDeleted.text();
    assert.match(deletedSays, /<h1[^>]*>This workflow run was deleted<\/h1>/);
    assert.match(deletedSays, /<strong[^>]*>gone<\/strong> ended still counts/);
    assert.equal((await get("/-/run-deleted")).status, 404);
    // A writer re-runs one job of a finished run (and the jobs that need it), back on the run's page.
    assert.match(job, /Re-run this job/);
    // One that names an environment links to its deployments.
    assert.match(
      await (await get("/acceptance/atlas/actions/jobs/23")).text(),
      /href="\/acceptance\/atlas\/deployments[^"]*production"/,
    );
    const postJob = (jobId: number) =>
      fetch(`${base}/acceptance/atlas/actions/jobs/${String(jobId)}`, {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie: `githost_session=${SESSION}`,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "action=rerun&run=11",
      });
    const again = await postJob(22);
    assert.equal(again.status, 303);
    assert.match(
      again.headers.get("location") ?? "",
      /^\/acceptance\/atlas\/actions\/runs\/11\?done=Re-running\+this\+job/,
    );
    // repo's refusal is the flash, on the job's own page.
    assert.match(
      (await postJob(24)).headers.get("location") ?? "",
      /^\/acceptance\/atlas\/actions\/jobs\/24\?failed=the\+run\+is\+still\+going/,
    );
    assert.match(job, /Run tests/);
    assert.match(job, /parse::quoted_newline \.\.\. FAILED/);
    assert.match(job, /Process completed with exit code 101/);
    // The whole log is a link, streamed by web with the viewer's seal; a stranger is refused it.
    assert.match(
      job,
      /href="\/acceptance\/atlas\/actions\/jobs\/22\/logs"[^>]*>View the raw log</,
    );
    const raw = await get("/acceptance/atlas/actions/jobs/22/logs");
    assert.equal(raw.status, 200);
    assert.equal(raw.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(raw.headers.get("x-content-type-options"), "nosniff");
    assert.equal(raw.headers.get("cache-control"), "private, no-store");
    const rawText = await raw.text();
    // Its length passes through (a client that takes gzip gets it compressed, without one).
    const whole = await fetch(`${base}/acceptance/atlas/actions/jobs/22/logs`, {
      headers: {
        cookie: `githost_session=${SESSION}`,
        "accept-encoding": "identity",
      },
    });
    assert.equal(
      whole.headers.get("content-length"),
      String(new TextEncoder().encode(rawText).length),
    );
    assert.match(rawText, /parse::quoted_newline \.\.\. FAILED/);
    const stranger = await fetch(
      `${base}/acceptance/atlas/actions/jobs/22/logs`,
      { redirect: "manual" },
    );
    assert.equal(stranger.status, 404);
    assert.equal(await stranger.text(), "404: Not Found\n");
    assert.equal(
      (await get("/acceptance/atlas/actions/jobs/21/logs")).status,
      404,
    );
    assert.equal(
      (await get("/acceptance/atlas/actions/jobs/x1/logs")).status,
      404,
    );
    const long = await (await get("/acceptance/atlas/actions/jobs/21")).text();
    // One range per response, cut after its last whole line; Show more of the log opens the next.
    assert.match(long, /Compiling part 1</);
    assert.doesNotMatch(long, /Compiling part 2/);
    assert.match(long, /Showing the first 34 B of its 5\.2 MB log/);
    assert.match(
      long,
      /href="[^"]*jobs\/21\?log=34&(amp;)?log_line=3#log-chunk"[^>]*>Show more of the log</,
    );
    // A later range is the only range its response reads: its lines, the next, and the start.
    const next = await (
      await get("/acceptance/atlas/actions/jobs/21?log=34&log_line=3")
    ).text();
    assert.doesNotMatch(next, /Compiling part (0|1)</);
    assert.match(
      next,
      /id="log-chunk"[\s\S]*id="L3"[\s\S]*Compiling part 2<[\s\S]*Compiling part 3</,
    );
    assert.match(next, /log=68&(amp;)?log_line=5#log-chunk/);
    assert.match(
      next,
      /Earlier parts of the log[\s\S]*href="\/acceptance\/atlas\/actions\/jobs\/21#log-h"/,
    );
    // A failure is at a log's end: the page links it, whatever the log's length.
    const end =
      /href="([^"]*jobs\/21\?log=4194304&(?:amp;)?log_end=1)#log-chunk"[^>]*>Go to the end</.exec(
        long,
      );
    assert.ok(end?.[1] !== undefined);
    assert.doesNotMatch(job, /Go to the end/);
    const last = await (await get(end[1].replaceAll("&amp;", "&"))).text();
    assert.match(last, /<h2[^>]*>The end of the log</);
    assert.match(last, /The last 1(\.0)? MB of a 5\.2 MB log/);
    // It opens mid-line: the cut line goes, and the next is this part's first.
    assert.match(last, /id="L1"[\s\S]*Compiling part \d{6}</);
    // A job whose runner died keeps what it posted, and says why it stops there.
    const dead = await (await get("/acceptance/atlas/actions/jobs/23")).text();
    assert.match(dead, /pushing</);
    assert.match(dead, /stopped mid</);
    assert.match(dead, /The log ends early: the runner stopped reporting/);
    assert.match(dead, />ends early</);
    assert.doesNotMatch(dead, /No log was stored/);
    // A running job's page has its first parts, and its island reads the rest here, by the session.
    const running = await (
      await get("/acceptance/atlas/actions/jobs/24")
    ).text();
    assert.match(running, /tick 4</);
    assert.doesNotMatch(running, /tick 5</);
    const livePath = "/acceptance/atlas/actions/jobs/24/live";
    const tick = await get(`${livePath}?after=6`);
    assert.equal(tick.status, 200);
    assert.equal(tick.headers.get("cache-control"), "private, no-store");
    // The session and the unread count, then the name, the job and its log.
    assert.equal(tick.headers.get("x-githost-web-subrequests"), "5");
    const body: unknown = await tick.json();
    assert.partialDeepStrictEqual(body, {
      job: { id: 24, status: "in_progress" },
      text: "tick 5\ntick 6\ntick 7\n",
      next: 9,
      progress: "live",
      behind: false,
    });
    assert.equal((await get(`${livePath}?after=x`)).status, 400);
    assert.equal(
      (await get("/acceptance/atlas/actions/jobs/99/live")).status,
      404,
    );
    assert.equal(
      (await fetch(base + livePath, { redirect: "manual" })).status,
      404,
    );
    // A range that isn't there goes back to the start.
    const past = await fetch(
      `${base}/acceptance/atlas/actions/jobs/22?log=9999&log_line=2`,
      { redirect: "manual", headers: { cookie: `githost_session=${SESSION}` } },
    );
    assert.equal(past.status, 302);
    assert.equal(
      past.headers.get("location"),
      "/acceptance/atlas/actions/jobs/22",
    );
    // A job's check run (the API's id for it) is its job's page.
    const asCheck = await fetch(`${base}/acceptance/atlas/runs/22`, {
      redirect: "manual",
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(asCheck.status, 302);
    assert.equal(
      asCheck.headers.get("location"),
      "/acceptance/atlas/actions/jobs/22",
    );
    assert.equal((await get("/acceptance/atlas/actions/runs/99")).status, 404);
  });

  void test("a check run a tool reported has a page: what it said first, its annotations at their lines, who reported it and on what", async () => {
    const page = async (path: string) => {
      const res = await fetch(base + path, {
        redirect: "manual",
        headers: { cookie: `githost_session=${SESSION}` },
      });
      return {
        status: res.status,
        at: res.headers.get("location"),
        html: await res.text(),
      };
    };
    const lint = await page("/acceptance/atlas/runs/30");
    assert.equal(lint.status, 200);
    const said = lint.html.indexOf("1 warning");
    assert.ok(said > 0, "its title");
    // Its annotation, linked to the file at its line, before who reported it.
    const note = lint.html.indexOf("fields is not defined");
    assert.ok(note > said, "its annotation, after the title");
    assert.match(
      lint.html,
      /href="\/acceptance\/atlas\/blob\?ref=c{40}&amp;path=src%2Fparse\.ts#L3"/,
    );
    assert.ok(
      lint.html.indexOf("Reported by") > note,
      "who reported it, after what it said",
    );
    assert.match(lint.html, /href="\/acceptance\/atlas\/commit\/c{40}"/);
    // Its next page is empty; a cursor that isn't one reads from the first.
    assert.equal((await page("/acceptance/atlas/runs/30?after=1")).status, 200);
    const bad = await page("/acceptance/atlas/runs/30?after=nope");
    assert.equal(bad.status, 302);
    assert.equal(bad.at, "/acceptance/atlas/runs/30");
    // githost's own check: its summary rendered as a comment is, its HTML never run; reported by
    // githost; and a details address that isn't the web's is no link.
    const overlaps = await page("/acceptance/atlas/runs/31");
    assert.equal(overlaps.status, 200);
    assert.ok(overlaps.html.includes("Overlaps fix/quotes on 1 file"));
    assert.ok(overlaps.html.includes("fix/quotes also changes"));
    assert.ok(!overlaps.html.includes("<script>alert(1)"));
    assert.ok(!overlaps.html.includes("javascript:alert"));
    assert.match(overlaps.html, /githost\[bot\]/);
    // None for a check run that isn't, or an id that isn't one.
    assert.equal((await page("/acceptance/atlas/runs/999")).status, 404);
    assert.equal((await page("/acceptance/atlas/runs/x1")).status, 404);
  });

  void test("a repository's Commits search shows the commits that match, and says why a query can't be read", async () => {
    const search = async (q: string) => {
      const res = await fetch(
        `${base}/acceptance/atlas/search?${new URLSearchParams({ q, type: "commits" })}`,
        { headers: { cookie: `githost_session=${SESSION}` } },
      );
      assert.equal(res.status, 200, q);
      return res.text();
    };
    const page = await search("parse");
    // The commit's subject, linked to it, and who committed it.
    assert.match(
      page,
      /href="\/acceptance\/atlas\/commit\/[0-9a-f]{40}"[^>]*>Add parse\(\)<\/a>/,
    );
    assert.match(page, /Ada Lovelace committed/);
    assert.doesNotMatch(await search("zzqqxx"), /Add parse\(\)/);
    assert.match(
      await search("merge:maybe"),
      /can(?:'|&#39;)t read merge:maybe as a commit search qualifier/,
    );
  });

  void test("a repository's Code search shows its index's matches, and says why a query can't be read", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/search?q=parse`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    // The match, its line, and a link to the file at the commit the index read.
    assert.match(
      page,
      /class="sr-path" href="\/acceptance\/atlas\/blob\?ref=(?:a1){20}&amp;path=src%2Fcsv\.ts"/,
    );
    assert.match(page, /<mark[^>]*>parse<\/mark>Csv/);
    assert.doesNotMatch(page, /isn(?:'|&#39;)t available yet/);
    const bad = await (
      await fetch(
        `${base}/acceptance/atlas/search?q=${encodeURIComponent("((")}`,
        {
          headers: { cookie: `githost_session=${SESSION}` },
        },
      )
    ).text();
    assert.match(bad, /unbalanced parenthesis/);
    // repo: adds repositories, each asked as the viewer, and past five the page says so; org: adds
    // the owner's the viewer reads (#587).
    const search = async (q: string) =>
      (
        await fetch(
          `${base}/acceptance/atlas/search?q=${encodeURIComponent(q)}`,
          { headers: { cookie: `githost_session=${SESSION}` } },
        )
      ).text();
    const named = (n: number) =>
      Array.from(
        { length: n },
        (_, i) => ` repo:acceptance/r${String(i)}`,
      ).join("");
    assert.match(
      await search("parse" + named(5)),
      /at most 5 repositories, this one included, and this one names 6/,
    );
    const org = await search("parse org:acme");
    assert.match(org, /<mark[^>]*>parse<\/mark>Csv/);
    assert.doesNotMatch(org, /Searched without/);
  });

  void test("signed out, / is the front page, in the instance's name", async () => {
    const res = await fetch(`${base}/`);
    const page = await res.text();
    assert.equal(res.status, 200);
    // The subhead is there; its words are brand's and design's to change without editing this test.
    assert.match(page, /<p class="hero-sub"[^>]*>\S/);
    // Joining is closed (no provider), so the front offers sign-in only.
    assert.doesNotMatch(page, /Get started/);
    // One title: a picture of another page brings that page's h1, which takes a lower level here.
    const titles = (page.match(/<h1\b[^>]*>/g) ?? []).filter(
      (h) => !h.includes("aria-level="),
    );
    assert.equal(titles.length, 1, titles.join(" "));
    // A shared link to it says what it is: the page has its own head, not Layout's.
    assert.match(page, /<meta property="og:title" content="[^"]+"/);
    assert.match(page, /<meta property="og:description" content="[^"]+"/);
    assert.match(
      page,
      /<meta property="og:image" content="https?:\/\/[^"]+\/social-card\.png"/,
    );
  });

  void test("a file kept in Git LFS says its contents aren't here, in place of its pointer (githost#601)", async () => {
    // Named as Markdown, which would otherwise open on a preview of the pointer's text.
    for (const plain of ["", "&plain=1"]) {
      const res = await fetch(
        `${base}/acceptance/atlas/blob?path=assets%2Ffilm.md${plain}`,
        { headers: { cookie: `githost_session=${SESSION}` } },
      );
      assert.equal(res.status, 200);
      const page = await res.text();
      assert.match(page, /This file.{1,6}s contents aren.{1,6}t on githost/);
      assert.match(page, /4\.2 MB · Git LFS/);
      assert.match(page, />Raw pointer</);
      // How to send it: a clone made to bring a repository here has only pointers until it fetches the files.
      assert.match(
        page,
        /git lfs fetch --all\ngit lfs push --all http\S+\/acceptance\/atlas\.git</,
      );
      assert.ok(!page.includes("4d7a2146"), "the pointer's text isn't shown");
      assert.doesNotMatch(page, /Edit this file/);
    }
  });

  void test("a file kept in Git LFS that's here is shown, or given to download (githost#601)", async () => {
    const get = (path: string) =>
      fetch(`${base}/acceptance/atlas/${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const photo = await (await get("blob?path=assets%2Fphoto.png")).text();
    assert.match(photo, /<img src="[^"]*\/raw\?path=assets%2Fphoto\.png"/);
    assert.match(photo, />Download</);
    assert.doesNotMatch(photo, /aren.{1,6}t on githost/);
    assert.ok(!photo.includes("oid sha256:"), "the pointer's text isn't shown");
    const data = await (await get("blob?path=assets%2Fset.csv")).text();
    assert.match(data, />Download it</);
    const picture = await get("raw?path=assets%2Fphoto.png");
    assert.equal(picture.headers.get("content-type"), "image/png");
    assert.equal(await picture.text(), "the picture");
    const missing = await get("raw?path=assets%2Ffilm.md");
    assert.equal(missing.status, 404);
    assert.match(await missing.text(), /aren't on githost/);
    // Its page has one trash can, which deletes it from the branch and says that its contents stay.
    assert.doesNotMatch(photo, /removals\/file/);
    const trash = /href="([^"]*\/delete\?[^"]*)"/.exec(photo)?.[1];
    assert.ok(trash !== undefined, "a way to delete it");
    const deleting = await (
      await fetch(base + trash.replace(/&#38;|&amp;/g, "&"), {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(
      deleting,
      /takes only its pointer\. Its contents \([^)]*\) stay/,
    );
    // From there an administrator may remove its contents, on a page that says what that does.
    const ask = /href="([^"]*activity\/removals\/file[^"]*)"/.exec(
      deleting,
    )?.[1];
    assert.ok(ask !== undefined, "a way to remove it");
    const removing = await fetch(base + ask.replace(/&#38;|&amp;/g, "&"), {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    const says = await removing.text();
    assert.match(says, />\s*Remove its contents/);
    // What still uses it is said first, and is no refusal.
    assert.match(says, /main uses this file/);
    assert.match(
      says,
      /assets\/photo\.png<\/code> and 1 more\. A new clone won.{1,6}t have it/,
    );
    const press = (body: string) =>
      fetch(base + ask.replace(/&#38;|&amp;/g, "&"), {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie: `githost_session=${SESSION}`,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        body,
      });
    const unsaid = await press("");
    assert.equal(unsaid.status, 422);
    assert.match(await unsaid.text(), /has changed\. Read it again first/);
    assert.equal((await press("in_use=true")).status, 303);
    const removed = await (await get("blob?path=assets%2Fkeys.zip")).text();
    // Whoever may write is told who.
    assert.match(removed, /removed them/);
    assert.doesNotMatch(removed, /An administrator removed/);
    assert.doesNotMatch(removed, /removals\/file/);
    const coming = await (await get("blob?path=assets%2Fboat.mov")).text();
    assert.match(coming, /still on its way from GitHub/);
    assert.doesNotMatch(coming, /git lfs push/);
    const pointer = await get("raw?path=assets%2Ffilm.md&pointer=1");
    assert.match(await pointer.text(), /^version https:/);
  });

  void test("a web page runs only in githost's own frame (githost#773)", async () => {
    const cookie = `githost_session=${SESSION}`;
    const frame = "/acceptance/atlas/frame?path=tally.html";
    const file = await fetch(`${base}/acceptance/atlas/blob?path=tally.html`, {
      headers: { cookie },
    });
    assert.ok((await file.text()).includes(`data-running="${frame}"`));
    // It may frame that one address, and no other of githost's.
    const framed = (file.headers.get("content-security-policy") ?? "")
      .split(";")
      .find((part) => part.trim().startsWith("frame-src "));
    assert.ok(
      framed?.split(" ").includes(`${base}/acceptance/atlas/frame`) === true,
      framed,
    );
    const asked = (headers: Record<string, string>, path = frame) =>
      fetch(base + path, {
        headers: { cookie, ...headers },
        redirect: "manual",
      });
    const ours = {
      "sec-fetch-dest": "iframe",
      "sec-fetch-site": "same-origin",
    };
    const ran = await asked(ours);
    assert.equal(ran.status, 200);
    assert.equal(ran.headers.get("content-type"), "text/html; charset=utf-8");
    // Word for word, both of them: a word more is a way out, and a change here is one to try test/page-wall.ts on.
    assert.equal(
      ran.headers.get("content-security-policy"),
      "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
        "img-src data: blob:; font-src data: blob:; media-src data: blob:; form-action 'none'; frame-src 'none'; " +
        "base-uri 'none'; frame-ancestors 'self'",
    );
    const copy = await asked(ours, frame + "&copy=1");
    assert.equal(
      copy.headers.get("content-security-policy"),
      "sandbox allow-same-origin allow-modals; default-src 'none'; style-src 'unsafe-inline'; img-src data:; " +
        "font-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
    );
    for (const answer of [ran, copy])
      assert.equal(answer.headers.get("connection-allowlist"), "()");
    assert.equal(ran.headers.get("x-frame-options"), null);
    const text = await ran.text();
    assert.ok(text.startsWith("<!doctype html><script>"));
    assert.ok(text.includes("<h1>Tally</h1>") && !text.includes("\uFEFF"));
    // A pull request's version, which may be a fork's, isn't said to be the repository's.
    const theirs = await fetch(
      `${base}/acceptance/atlas/open?ref=${encodeURIComponent("refs/pull/9/head")}&path=tally.html`,
      { headers: { cookie } },
    );
    const line = /class="rp-who"[^]*?<\/p>/
      .exec(await theirs.text())?.[0]
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ");
    assert.ok(line !== undefined, String(theirs.status));
    assert.match(
      line,
      /^ ?class="rp-who"[^>]*> Not a githost page With pull request #9(?:&#39;|')s changes, not merged yet\. Put here by your agent builder-1\. The commit names “Builder One”\. /,
    );
    // Opened by itself, or framed by another site, it's the file's page.
    for (const other of [
      {},
      { "sec-fetch-dest": "document", "sec-fetch-site": "same-origin" },
      { "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" },
    ]) {
      const res = await asked(other);
      assert.equal(res.status, 303);
      assert.equal(
        res.headers.get("location"),
        "/acceptance/atlas/blob?path=tally.html",
      );
    }
    // Nothing but a web page runs, whatever it's asked as.
    const script = await asked(
      ours,
      "/acceptance/atlas/frame?path=src/parse.ts",
    );
    assert.equal(script.status, 303);
  });

  void test("the Overview and /tree are served", async () => {
    for (const p of [
      "/acceptance/atlas",
      "/acceptance/empty-repo",
      "/acceptance/atlas/tree",
      "/acceptance/atlas/tree?ref=refs/heads/main&path=src",
    ])
      assert.ok((await statusAt(p)) < 400, p);
  });

  void test("an old name redirects only someone who can read the repository", async () => {
    const get = (path: string, signedIn: boolean) =>
      fetch(`${base}${path}`, {
        headers: signedIn ? { cookie: `githost_session=${SESSION}` } : {},
        redirect: "manual",
      });
    // ada reads atlas: its old name sends her to the same page under the new one.
    const moved = await get("/acceptance/old-atlas/tree?path=src", true);
    assert.equal(moved.status, 301);
    assert.equal(
      moved.headers.get("location"),
      "/acceptance/atlas/tree?path=src",
    );
    // hopper's diary refuses ada and anyone signed out: its old name is not found, as an unknown
    // name is, and never says the new one.
    for (const signedIn of [true, false]) {
      const res = await get("/hopper/secret-diary/issues", signedIn);
      assert.equal(res.status, 404, `signed in: ${String(signedIn)}`);
      assert.equal(res.headers.get("location"), null);
      assert.doesNotMatch(await res.text(), /hopper\/diary/);
    }
  });

  void test("the Overview of a repository with a README and no project: the README, About and its ref log", async () => {
    const res = await fetch(`${base}/acceptance/legacy`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    // The README rendered, under the description.
    assert.match(page, /id="readme"/);
    assert.match(
      page,
      /<h1 aria-level="2">almanac<\/h1>\s*<p>Tides, moons and eclipses\.<\/p>/,
    );
    assert.match(page, /An almanac, its history pushed in one go\./);
    assert.doesNotMatch(page, /No README yet/);
    assert.match(page, /id="about-h"/);
    assert.match(
      page,
      /Branches<\/dt><dd[^>]*><a href="\/acceptance\/legacy\/branches"[^>]*>1<\/a>/,
    );
    // Its log is empty: no Recent activity.
    assert.doesNotMatch(page, /id="activity-h"/);
    // identify, the unread count, the repository (2), refs (2), log, pulls, README, who is added
    // directly: no one to name, so no directory batch.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "11");
  });

  void test("a README that takes too long, or fails, comes after its page, which doesn't wait for it", async () => {
    const readme = "/code/readme";
    const get = (path: string): Promise<Response> =>
      fetch(base + path, { headers: { cookie: `githost_session=${SESSION}` } });
    /** The island's own answer, asked for as the page's script does. */
    const island = async (page: string): Promise<string> => {
      const at =
        /fetch\("(\/_server-islands\/LateFront\?[^"]+)"/.exec(page)?.[1] ?? "";
      assert.notEqual(at, "", "the page asks for its README");
      const res = await get(at);
      assert.equal(res.status, 200);
      return await res.text();
    };
    try {
      await failRead("code", "POST", readme, 2_500);
      for (const path of ["/acceptance/atlas", "/acceptance/atlas/tree"]) {
        const began = Date.now();
        const res = await get(path);
        const page = await res.text();
        assert.equal(res.status, 200);
        assert.ok(Date.now() - began < 2_400, `${path} waited for its README`);
        assert.match(page, /Reading the README…/);
        assert.doesNotMatch(
          page,
          /A CSV toolkit written by agents\.<\/p>\s*<\/article>/,
        );
        assert.match(
          await island(page),
          /<article class="markdown readme-body/,
        );
      }
      await failRead("code", "POST", readme, 503);
      const res = await get("/acceptance/atlas");
      assert.equal(res.status, 200, "the rest of the page stands");
      const said = await island(await res.text());
      assert.match(
        said,
        /Couldn't read this repository&#39;s README just now\./,
      );
      assert.match(said, /href="\/acceptance\/atlas"/);
    } finally {
      await failRead("code", "POST", readme, null);
    }
    assert.doesNotMatch(
      await (await get("/acceptance/atlas")).text(),
      /Reading the README|LateFront/,
    );
  });

  void test("how a fork stands beside its parent comes after its page when it takes too long", async () => {
    if (server === undefined) throw new Error("the workers aren't up");
    const ns = await server.getDurableObjectNamespace(
      "RepoDomain",
      "githost-web",
    );
    /** The comparison answers after `ms`; below zero, it fails. */
    const standing = async (ms: number | "held"): Promise<void> => {
      await ns.get(ns.idFromName("r10")).fetch("https://repo/__standing", {
        method: "PUT",
        headers: { authorization: "Bearer test" },
        body: String(ms),
      });
    };
    const get = (path: string): Promise<Response> =>
      fetch(base + path, { headers: { cookie: `githost_session=${SESSION}` } });
    const island = async (page: string): Promise<string> => {
      const at =
        /fetch\("(\/_server-islands\/LateFork\?[^"]+)"/.exec(page)?.[1] ?? "";
      assert.notEqual(at, "", "the page asks how it stands");
      const res = await get(at);
      assert.equal(res.status, 200);
      return await res.text();
    };
    const stands = /2 commits ahead of<\/a>[\s\S]*?1 commit behind<\/a>/;
    try {
      const now = await (await get("/ada/notes")).text();
      assert.match(now, stands);
      assert.doesNotMatch(now, /LateFork|Comparing/);
      assert.match(now, /Sync fork/);
      // Where the branch's own rule takes no sync, the card offers a pull request in its place.
      await standing("held");
      const held = await (await get("/ada/notes")).text();
      assert.match(held, stands);
      assert.doesNotMatch(held, /Sync fork/);
      assert.match(
        held,
        /The rule for <[^>]+>(?:<[^>]+>)*main(?:<[^>]+>)* doesn(?:'|&#39;)t let a sync change it: <a[^>]*href="\/ada\/notes\/compare[^"]+"[^>]*>open a pull request<\/a> instead\./,
      );
      await standing(2_500);
      const began = Date.now();
      const res = await get("/ada/notes");
      const page = await res.text();
      assert.equal(res.status, 200);
      assert.ok(Date.now() - began < 2_400, "the page waited for it");
      assert.match(page, /Comparing [\s\S]*?acceptance\/atlas<\/a>…/);
      assert.doesNotMatch(page, stands);
      const card = await island(page);
      assert.match(card, stands);
      assert.match(card, /name="back" value="\/ada\/notes"/);
      await standing(-1);
      assert.match(
        await island(page),
        /Couldn&#39;t read how main compares with acceptance\/atlas just now\.|Couldn't read how main compares with acceptance\/atlas just now\./,
      );
    } finally {
      await standing(0);
    }
  });

  void test("a commit that takes too long is said to be coming, and comes in the same answer", async () => {
    const read = "/code/commit";
    const get = async (
      oid: string,
    ): Promise<{
      res: Response;
      first: number;
      saidAt: number;
      page: string;
    }> => {
      const began = Date.now();
      const res = await fetch(`${base}/acceptance/atlas/commit/${oid}`, {
        headers: {
          cookie: `githost_session=${SESSION}`,
          // The dev server compresses whatever a page says, and holds its first part back to do it.
          "accept-encoding": "identity",
        },
      });
      const text = new TextDecoder();
      let page = "";
      let first = 0;
      let saidAt = 0;
      assert.ok(res.body !== null);
      for await (const part of res.body) {
        page += text.decode(part, { stream: true });
        if (first === 0 && page.includes("Reading what it changed…"))
          first = Date.now() - began;
        if (saidAt === 0 && page.includes("parse: split on commas"))
          saidAt = Date.now() - began;
      }
      return { res, first, saidAt, page };
    };
    try {
      await failRead("code", "POST", read, 3_000);
      const { res, first, saidAt, page } = await get("a1".repeat(20));
      assert.equal(res.status, 200);
      assert.ok(
        first > 0 && first < 2_800,
        `said it was coming at ${first} ms`,
      );
      assert.match(res.headers.get("cache-control") ?? "", /no-transform/);
      assert.match(page, /class="commit-come"[\s\S]*parse: split on commas/);
      // Its message comes with the line that says the rest is coming, before the commit itself.
      assert.match(
        page,
        /class="cs"[\s\S]*parse: split on commas[\s\S]*class="commit-come"/,
      );
      assert.ok(
        saidAt > 0 && saidAt < 2_800,
        `said its message at ${saidAt} ms`,
      );
      const missing = await get("0f".repeat(20));
      assert.match(missing.page, /There's no commit 0f0f/);
    } finally {
      await failRead("code", "POST", read, null);
    }
    const quick = await get("a1".repeat(20));
    assert.doesNotMatch(quick.page, /Reading what it changed|commit-come"/);
    assert.equal((await get("0f".repeat(20))).res.status, 404);
  });

  void test("the Overview of a repository leads with its README, beside its pushes and pulls", async () => {
    const res = await fetch(`${base}/acceptance/atlas`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    // Its README leads.
    assert.match(page, /<h1 aria-level="2">atlas<\/h1>/);
    // A phone's top bar names the section it's in, and leads there (githost#1130).
    assert.match(
      page,
      /<a class="section-title" href="\/repos"[^>]*>Repositories</,
    );
    // Recent activity from repo's ref log, newest first, its agent named for its owner.
    const activity = page.slice(page.indexOf('id="activity-h"'));
    assert.match(activity, /topic\/000/);
    assert.match(activity, /#3/);
    // An agent reads by its own name in a sentence: "builder-1 pushed to #3", the
    // full name kept in the link's title.
    assert.match(activity, /title="ada\/builder-1"[^>]*>builder-1<\/a>/);
    assert.doesNotMatch(activity, />ada\/builder-1</);
    // ada's new branch, an hour old with no pull request, is offered; builder-1's, the head of #3, isn't.
    assert.match(page, /Compare &amp; pull request: topic\/000/);
    assert.doesNotMatch(page, /Compare &amp; pull request: agents/);
    // More branches than one page: About counts them all (refs-client counts, read because the page is capped).
    assert.match(
      page,
      /Branches<\/dt><dd[^>]*><a href="\/acceptance\/atlas\/branches"[^>]*>102<\/a>/,
    );
    // The open pull requests, as repo lists them.
    assert.match(page, /href="\/acceptance\/atlas\/pull\/3"/);
    // Its author by their own name too: "by builder-1 into main".
    assert.match(
      page,
      /title="ada\/builder-1"[^>]*>builder-1<\/span>(<span[^>]*> \(agent\)<\/span>)?<\/span> into/,
    );
    // identify, the unread count, the repository (2), refs (2) and their counts, log, pulls, README,
    // who is added directly, the read marker and the watches.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "13");
  });

  void test("Releases lists atlas's releases newest first, and a release's page links its asset and source", async () => {
    const get = (path: string) =>
      fetch(`${base}/acceptance/atlas${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
        redirect: "manual",
      });
    const list = await get("/releases");
    assert.equal(list.status, 200);
    const page = await list.text();
    // The draft first (ada may write), then v0.1 as the latest, its notes rendered, its author named.
    assert.ok(page.indexOf(">v0.2<") < page.indexOf(">First cut<"));
    assert.match(page, />Draft</);
    assert.match(page, />Latest</);
    assert.match(page, /<p>Parses CSV\.<\/p>/);
    assert.match(page, /href="\/acceptance\/atlas\/releases\/tag\/v0\.1"/);
    assert.match(page, />ada</);
    // The draft has no notes: no empty band between its header and its footer.
    const draft = page.slice(
      page.indexOf(">v0.2<"),
      page.indexOf(">First cut<"),
    );
    assert.doesNotMatch(draft, /rel-body|No release notes/);
    // identify, the unread count, the repository (2), the page, then its people and one render.
    assert.equal(list.headers.get("x-githost-web-subrequests"), "8");

    const one = await get("/releases/tag/v0.1");
    assert.equal(one.status, 200);
    const rel = await one.text();
    assert.match(
      rel,
      /href="\/acceptance\/atlas\/releases\/download\/v0\.1\/atlas\.tar\.gz"/,
    );
    assert.match(rel, /1\.2 kB|1,234/);
    assert.match(rel, /Source code \(zip\)/);
    assert.match(rel, /href="\/acceptance\/atlas\/commit\/[0-9a-f]{40}"/);
    // The same, and the tag's commit.
    assert.equal(one.headers.get("x-githost-web-subrequests"), "9");
    assert.equal((await get("/releases/tag/v9")).status, 404);
    // A read that fails once the page has found atlas is the error page with Try again, never
    // "Page not found", which would tell its reader atlas is gone (githost#393).
    const failing = await get("/releases?before=404");
    assert.equal(failing.status, 500);
    const failed = await failing.text();
    assert.match(failed, />Try again</);
    assert.doesNotMatch(failed, /Page not found/);

    const asset = await get("/releases/download/v0.1/atlas.tar.gz");
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get("content-disposition") ?? "", /attachment/);
    assert.equal(await asset.text(), "atlas bytes");
    assert.equal((await get("/releases/download/v0.1/other.zip")).status, 404);

    // An asset still uploading (repo answers it only to a writer): listed as uploading, with no
    // download link, and not downloadable.
    const draftPage = await get("/releases/tag/v0.2");
    assert.equal(draftPage.status, 200);
    const d = await draftPage.text();
    assert.match(d, />atlas-0\.2\.tar\.gz<\/span>/);
    assert.match(d, /Uploading · 2 kB|Uploading · 2,048/);
    assert.doesNotMatch(d, /download\/v0\.2\/atlas-0\.2\.tar\.gz/);
    assert.equal(
      (await get("/releases/download/v0.2/atlas-0.2.tar.gz")).status,
      404,
    );
  });

  void test("the Overview of an empty repository is the way to a first push", async () => {
    const res = await fetch(`${base}/acceptance/empty-repo`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /No commits yet/);
    assert.doesNotMatch(page, /No README yet/);
    // ada can write here, so the first commit can be made on the page.
    assert.match(
      page,
      /href="\/acceptance\/empty-repo\/edit\?ref=&(?:amp;|#38;)?new=1&(?:amp;|#38;)?filename=README\.md"/,
    );
    // identify, the unread count, the repository (2), who is added directly, refs (2), log, pulls:
    // no README or record.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "10");
  });

  void test("/tree at the root is Code's front page; in a folder, its entries under its latest commit", async () => {
    const get = (q: string) =>
      fetch(`${base}/acceptance/atlas/tree${q}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const root = await get("");
    assert.equal(root.status, 200);
    const home = await root.text();
    // The tree's entries, each with its last commit, the README below.
    for (const e of ["src", "README.md", "build.sh"])
      assert.match(home, new RegExp(`>${e.replace(".", "\\.")}<`), e);
    assert.match(
      home,
      /class="last-msg"[^>]*><a href="\/acceptance\/atlas\/commit\/[0-9a-f]{40}"/,
    );
    // build.sh, which the walk didn't reach before its bound: no commit, a quiet "older" linking to
    // its history, its hover saying how far the walk went.
    const older = /<a[^>]*class="older"[^>]*>older<\/a>/.exec(home)?.[0] ?? "";
    assert.match(
      older,
      /href="\/acceptance\/atlas\/commits\?[^"]*path=build\.sh/,
    );
    assert.match(
      older,
      /title="Last changed before the newest 5,000 commits on this branch"/,
    );
    assert.match(home, /<h1 aria-level="2">atlas<\/h1>/);
    assert.match(home, /id="activity-h"/);
    // identify, the unread count, the repository (2), refs (2), log, pulls, tree, latest commit,
    // README, each entry's last commit, the refs' counts, people, who is added directly, the viewer's watches.
    assert.equal(root.headers.get("x-githost-web-subrequests"), "17");
    const folder = await get("?ref=refs/heads/main&path=src");
    assert.equal(folder.status, 200);
    const src = await folder.text();
    assert.match(src, />parse\.ts</);
    // The folder's latest commit heads the list (from each entry's last), every row has its commit,
    // nothing reads "older", and ada already watches src/ on main.
    assert.match(src, /href="\/acceptance\/atlas\/commit\/[0-9a-f]{40}"/);
    assert.doesNotMatch(src, /class="older"/);
    assert.match(src, /Unwatch/);
    // identify, the unread count, the repository (2), refs (2), tree, each entry's last commit, watches.
    assert.equal(folder.headers.get("x-githost-web-subrequests"), "10");
    // A path that is a file goes to its page.
    const file = await fetch(
      `${base}/acceptance/atlas/tree?ref=refs/heads/main&path=README.md`,
      {
        headers: { cookie: `githost_session=${SESSION}` },
        redirect: "manual",
      },
    );
    assert.equal(file.status, 303);
    assert.match(file.headers.get("location") ?? "", /\/blob\?/);
  });

  void test("the error page says the page didn't load, never 'Something went wrong'", async () => {
    const res = await fetch(`${base}/500`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 500);
    const page = await res.text();
    assert.match(page, /This page didn(’|'|&#39;)t load/);
    assert.doesNotMatch(page, /Something went wrong/);
  });

  void test("a page that needs all of a repository too large to open says so, and what still opens", async () => {
    await failRead("code", "POST", "/code/tree", 422);
    try {
      const res = await fetch(
        `${base}/acceptance/atlas/tree?ref=refs/heads/main&path=src`,
        { headers: { cookie: `githost_session=${SESSION}` } },
      );
      const page = await res.text();
      assert.match(page, /This repository is too large for this page/);
      assert.match(page, /href="\/acceptance\/atlas"[^>]*>\s*Back to/);
      assert.doesNotMatch(page, /Trying again often works|Try again/);
    } finally {
      await failRead("code", "POST", "/code/tree", null);
    }
  });

  void test("a repository that doesn't answer: its reader is told by name, anyone else reads not found, and Home opens", async () => {
    const ask = async (path: string, session: string | null) => {
      const res = await fetch(base + path, {
        headers:
          session === null ? {} : { cookie: `githost_session=${session}` },
      });
      return { res, page: await res.text() };
    };
    const [told, issues, hidden, stranger, home] = await Promise.all([
      ask("/acceptance/tides", SESSION),
      ask("/acceptance/tides/issues", SESSION),
      ask("/hopper/letters", SESSION),
      ask("/acceptance/tides", null),
      ask("/", SESSION),
    ]);
    for (const { res, page } of [told, issues]) {
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("retry-after"), "15");
      assert.match(
        page,
        /acceptance\/tides isn(’|'|&#39;)t answering right now/,
      );
      assert.match(page, /This page opens by itself as soon as it can/);
      assert.doesNotMatch(page, /no answer within|http:\/\/repo/);
    }
    for (const { res, page } of [hidden, stranger]) {
      assert.equal(res.status, 404);
      assert.doesNotMatch(page, /isn(’|'|&#39;)t answering/);
    }
    assert.equal(home.res.status, 200);
  });

  void test("a repository and its owner's Tenant that both don't answer: signed in, not named and never not found; signed out, not found", async () => {
    const ask = async (session: string | null) => {
      const res = await fetch(`${base}/hopper/letters`, {
        headers:
          session === null ? {} : { cookie: `githost_session=${session}` },
      });
      return { status: res.status, page: await res.text() };
    };
    await failRead("t103", "ANY", "*", 0);
    try {
      const [reader, stranger] = await Promise.all([ask(SESSION), ask(null)]);
      assert.equal(reader.status, 503);
      assert.match(
        reader.page,
        /This page isn(’|'|&#39;)t answering right now/,
      );
      assert.doesNotMatch(reader.page, /letters isn/);
      assert.equal(stranger.status, 404);
      assert.doesNotMatch(stranger.page, /isn(’|'|&#39;)t answering/);
    } finally {
      await failRead("t103", "ANY", "*", null);
    }
  });

  void test("a 404 is the same whatever the reason: its headers name no call and no count", async () => {
    const headersOf = async (path: string, session: string | null) => {
      const res = await fetch(base + path, {
        headers:
          session === null ? {} : { cookie: `githost_session=${session}` },
      });
      await res.arrayBuffer();
      assert.equal(res.status, 404);
      return [...res.headers.keys()].filter((h) => h !== "date").toSorted();
    };
    for (const session of [SESSION, null]) {
      const missing = await headersOf("/hopper/nothing", session);
      for (const hidden of ["/hopper/diary", "/hopper/letters"])
        assert.deepEqual(await headersOf(hidden, session), missing);
      assert.ok(
        missing.every(
          (h) => h !== "server-timing" && !h.startsWith("x-githost-"),
        ),
      );
    }
  });

  void test("an owner that doesn't answer: Home and Notifications open without it, and a repository's page never reads not found", async () => {
    const ask = async (path: string) => {
      const res = await fetch(base + path, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
      return { status: res.status, page: await res.text() };
    };
    await failRead("t1", "ANY", "*", 0);
    await failRead("t101", "ANY", "*", 0);
    try {
      const [home, inbox, atlas] = await Promise.all([
        ask("/"),
        ask("/notifications"),
        ask("/acceptance/atlas"),
      ]);
      assert.equal(home.status, 200);
      assert.match(home.page, /couldn(’|'|&#39;)t (be )?read/);
      assert.equal(inbox.status, 200);
      assert.match(
        inbox.page,
        /Couldn(’|'|&#39;)t read what your agents have waiting on you/,
      );
      assert.equal(atlas.status, 503);
      assert.match(
        atlas.page,
        /acceptance\/atlas isn(’|'|&#39;)t answering right now/,
      );
    } finally {
      await failRead("t1", "ANY", "*", null);
      await failRead("t101", "ANY", "*", null);
    }
  });

  void test("an account that doesn't answer: the page says so, and that its person is still signed in", async () => {
    const res = await fetch(`${base}/repos`, {
      redirect: "manual",
      headers: { cookie: `githost_session=${SILENT_SESSION}` },
    });
    assert.equal(res.status, 503);
    // Their session is kept: nobody is signed out by an account that's only silent.
    assert.equal(res.headers.get("set-cookie"), null);
    const page = await res.text();
    assert.match(page, /Your account isn(’|'|&#39;)t answering right now/);
    assert.match(page, /still signed in/);
    assert.doesNotMatch(page, />Sign in</);
  });

  void test("mid-deploy, a page waits once, then says githost is updating and reloads itself", async () => {
    const res = await fetch(`${base}/acceptance/atlas`, {
      headers: { cookie: `githost_session=${CHANGEOVER_SESSION}` },
    });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("refresh"), "15");
    const page = await res.text();
    assert.match(page, /githost is updating/);
    assert.doesNotMatch(page, /Something went wrong|retry shortly|claims-/);
  });

  void test("mid-deploy, a form sent isn't saved: the page says so, and doesn't reload it away", async () => {
    const res = await fetch(`${base}/acceptance/atlas/issues/new`, {
      method: "POST",
      redirect: "manual",
      headers: {
        cookie: `githost_session=${CHANGEOVER_SESSION}`,
        origin: base,
        referer: `${base}/acceptance/atlas/issues/new`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "title=Hello",
    });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("refresh"), null);
    // What a board's script reads (lib/lost-save.ts).
    assert.equal(res.headers.get("x-githost-not-saved"), "updating");
    const page = await res.text();
    assert.match(page, /githost is updating/);
    assert.match(page, /wasn't saved/);
    assert.match(page, /href="\/acceptance\/atlas\/issues\/new"/);
    assert.doesNotMatch(page, /nothing you need to do/);
  });

  void test("a browser's form with words in it keeps them, mid-deploy and over a limit", async () => {
    for (const [session, status, why] of [
      [CHANGEOVER_SESSION, 503, /githost is updating, so this/],
      [LIMITED_SESSION, 429, /sent a lot in a short time/],
    ] as const) {
      const res = await fetch(`${base}/acceptance/atlas/issues/new`, {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie: `githost_session=${session}`,
          origin: base,
          "sec-fetch-dest": "document",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "title=Hello&body=Seen+in+Lyon",
      });
      assert.equal(res.status, status);
      assert.equal(res.headers.get("refresh"), null);
      const page = await res.text();
      assert.match(page, why);
      assert.match(page, /<textarea[^>]*>Seen in Lyon<\/textarea>/);
      assert.match(page, /value="Hello"/);
      assert.doesNotMatch(page, /Something went wrong/);
    }
  });

  void test("a browser's form refused, signed out, or kept for another account keeps its words", async () => {
    const send = (body: string, session: string | null) =>
      fetch(`${base}/acceptance/atlas/issues/5`, {
        method: "POST",
        redirect: "manual",
        headers: {
          ...(session === null ? {} : { cookie: `githost_session=${session}` }),
          origin: base,
          "sec-fetch-dest": "document",
          "content-type": "application/x-www-form-urlencoded",
        },
        body,
      });
    const words = /<textarea[^>]*>Seen in Lyon<\/textarea>/;
    // Refused with a redirect that carries only the reason.
    const refused = await send("action=nonsense&body=Seen+in+Lyon", SESSION);
    assert.equal(refused.status, 422);
    const page = await refused.text();
    assert.match(page, /Unknown action\./);
    assert.match(page, words);
    assert.match(page, /Send again/);
    const writer = /name="kept_as" value="(\d+)"/.exec(page)?.[1];
    assert.ok(writer !== undefined);
    // No session: nobody knows whose they are, so they're only to copy.
    const out = await send("action=comment&body=Seen+in+Lyon", null);
    assert.equal(out.status, 401);
    assert.equal(out.headers.get("cache-control"), "private, no-store");
    const signedOut = await out.text();
    assert.match(signedOut, words);
    assert.doesNotMatch(signedOut, /Send again/);
    // Signing in from the header leads back to the form too, not to this page.
    assert.match(
      signedOut,
      /<header[\s\S]*href="\/signin\?next=%2Facceptance%2Fatlas%2Fissues%2F5[^"]*"/,
    );
    // Another account's words: shown, not sent.
    const other = await send(
      `action=comment&body=Seen+in+Lyon&kept_as=${writer}0`,
      SESSION,
    );
    assert.equal(other.status, 409);
    const another = await other.text();
    assert.match(another, words);
    assert.doesNotMatch(another, /Send again/);
    // Saved, as ever.
    const saved = await send(
      `action=comment&body=Seen+in+Lyon&kept_as=${writer}`,
      SESSION,
    );
    assert.equal(saved.status, 303);
    assert.doesNotMatch(saved.headers.get("location") ?? "", /failed=/);
  });

  void test("a comment refused for a key keeps its words, says where, and goes in once it's said not to be one", async () => {
    const send = (
      to: string,
      fields: Record<string, string>,
      session: string | null = SESSION,
    ) =>
      fetch(base + to, {
        method: "POST",
        redirect: "manual",
        headers: {
          ...(session === null ? {} : { cookie: `githost_session=${session}` }),
          origin: base,
          "sec-fetch-dest": "document",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(fields),
      });
    const said = "Here you go:\r\nMADE-UP-KEY";
    const at = "/acceptance/atlas/issues/5";
    const refused = await send(at, { action: "comment", body: said });
    assert.equal(refused.status, 422);
    assert.equal(refused.headers.get("location"), null);
    const page = await refused.text();
    assert.match(page, /There(?:'|&#39;)s a key in it\./);
    assert.match(page, /Stripe API Key, line 2/);
    assert.match(
      page,
      /<textarea[^>]*>Here you go:\r?\nMADE-UP-KEY<\/textarea>/,
    );
    assert.match(
      page,
      /href="\/acceptance\/atlas\/settings\/secrets\/actions\/new"/,
    );
    assert.doesNotMatch(page, /Push protection|unblock-secret/);
    const field = (name: string) =>
      new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? "";
    assert.match(page, /formaction="\/-\/not-a-key"/);
    const fields = {
      action: "comment",
      body: said,
      kept_as: field("kept_as"),
      key_repo: field("key_repo"),
      key_send: field("key_send"),
      key_allow: field("key_allow"),
    };
    assert.equal(fields.key_send, at);
    // A release's form says it itself, since it may hold chosen files: ticked and sent again, it's saved.
    const notes = {
      tag: "v9.9.9",
      target: "main",
      name: "Cards",
      body: said,
      do: "draft",
    };
    const release = await (
      await send("/acceptance/atlas/releases/new", notes)
    ).text();
    assert.match(release, /There(?:'|&#39;)s a key in it\./);
    assert.match(release, /data-show-key="rel-body" data-lines="2"/);
    assert.match(
      release,
      /<input type="checkbox" name="key_allow" value="0+A"/,
    );
    assert.match(release, /MADE-UP-KEY<\/textarea>/);
    assert.doesNotMatch(release, /Push protection/);
    // A page that draws its own form again, and a comment on a line of a commit: the same page, to send again.
    for (const [on, form] of [
      [
        "/acceptance/atlas/labels",
        {
          action: "save",
          name: "cards",
          color: "ededed",
          description: said.replace("\r\n", " "),
        },
      ],
      [
        "/acceptance/atlas/milestones",
        { action: "save", title: "Cards", description: said },
      ],
      ["/acceptance/atlas/issues/new", { title: "Cards", body: said }],
      [
        "/acceptance/atlas/compare?base=main&head=topic/000",
        { title: "Cards", body: said, base: "main", head: "topic/000" },
      ],
      [
        "/acceptance/atlas/pull/3/files",
        {
          action: "line-comment",
          path: "src/parse.ts",
          line: "1",
          side: "RIGHT",
          head: "a".repeat(40),
          mode: "single",
          body: said,
        },
      ],
    ] as const) {
      const res = await send(on, form);
      assert.equal(res.status, 422, on);
      const again = await res.text();
      assert.match(again, /data-lines="2"/, on);
      assert.match(again, /formaction="\/-\/not-a-key"/, on);
    }
    // Elsewhere than on githost, or a list nobody was given: nothing is sent on.
    for (const wrong of [
      { key_send: "https://example.com/" },
      { key_send: "//example.com/" },
      { key_send: "/\t/example.com/" },
      { key_send: "/\t\\example.com/" },
      { key_send: "/.//example.com/" },
      { key_allow: "a,b" },
    ]) {
      const res = await send("/-/not-a-key", { ...fields, ...wrong });
      assert.equal(res.headers.get("location"), null);
      assert.ok(res.status >= 400);
    }
    // Signed out since: nothing is allowed, and the words are still there.
    const out = await send("/-/not-a-key", fields, null);
    assert.equal(out.status, 401);
    assert.match(await out.text(), /MADE-UP-KEY<\/textarea>/);
    assert.match(page, /data-show-key="kept-\d+" data-lines="2"/);
    const on = await send("/-/not-a-key", fields);
    assert.equal(on.status, 307);
    assert.equal(on.headers.get("location"), at);
    const posted = await send(at, fields);
    assert.equal(posted.status, 303);
    assert.doesNotMatch(posted.headers.get("location") ?? "", /failed=/);
  });

  /** What atlas's repository does with what's sent to it (mock/repo.ts); answers with what it made so far. */
  const going = async (how: "silent" | "lost" | null): Promise<unknown> => {
    if (server === undefined) throw new Error("the workers aren't up");
    const ns = await server.getDurableObjectNamespace(
      "RepoDomain",
      "githost-web",
    );
    const res = await ns
      .get(ns.idFromName("r7"))
      .fetch("https://repo/__going", {
        method: "PUT",
        body: JSON.stringify({ going: how }),
      });
    return ((await res.json()) as { made: unknown }).made;
  };
  /** A form on the page `from`, posted to `to` as a browser does. */
  const sendFrom =
    (from: string) => async (to: string, fields: Record<string, string>) => {
      const res = await fetch(base + to, {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie: `githost_session=${SESSION}`,
          origin: base,
          referer: base + from,
          "sec-fetch-dest": "document",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(fields).toString(),
      });
      return {
        status: res.status,
        to: decodeURIComponent(res.headers.get("location") ?? "").replaceAll(
          "+",
          " ",
        ),
        page: await res.text(),
      };
    };

  void test("a comment nobody can say was posted is sent again as it was, and posted once (githost#787)", async () => {
    const from = "/acceptance/atlas/issues/5";
    const send = sendFrom(from);
    const comment = (id: string, body: string) => ({
      sent_id: id,
      action: "comment",
      body,
      kept_typed: JSON.stringify([["body", "Comment", "textarea"]]),
    });
    // The form carries an id of its own.
    const form = await (
      await fetch(base + from, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    const id = /name="sent_id" value="([0-9a-f-]{36})"/.exec(form)?.[1] ?? "";
    assert.notEqual(id, "");
    const first = comment(id, "Seen in Lyon");
    try {
      // Posted, and the answer lost.
      await going("lost");
      const lost = await send(from, first);
      assert.equal(lost.status, 503);
      assert.match(
        lost.page,
        /We can(’|'|&#39;)t tell yet whether this was posted/,
      );
      assert.match(lost.page, /acceptance\/atlas didn(’|'|&#39;)t answer/);
      assert.match(lost.page, /<dd[^>]*>Seen in Lyon</);
      assert.match(lost.page, new RegExp(`name="sent_id" value="${id}"`));
      assert.match(lost.page, /name="sent_tries" value="1"/);
      assert.doesNotMatch(lost.page, /Not saved|wasn(’|'|&#39;)t saved/);
      // Told to stop while nothing answers: it says so, and goes on asking that.
      await going("silent");
      // A form with no id, as most have: nothing can find out, so it doesn't say that it wasn't saved.
      const { sent_id: _, ...plain } = comment(id, "Seen in Metz");
      const maybe = await send(from, plain);
      assert.match(maybe.page, /<h1[^>]*>This may not have been saved<\/h1>/);
      assert.match(maybe.page, /Seen in Metz/);
      assert.match(maybe.page, /again\. <a [^>]*>See the page in a new tab/);
      assert.doesNotMatch(maybe.page, /Not saved|Not done|without saving/);
      const stop = { ...first, sent_to: from, sent_tries: "1" };
      const stopping = await send("/-/sent", { ...stop, sent_do: "stop" });
      assert.equal(stopping.status, 503);
      assert.match(stopping.page, /You asked not to post it/);
      assert.match(stopping.page, /<h1[^>]*>Checking whether this was posted</);
      // It answers again: sent again it's posted once, and stopping it says that it's there.
      await going(null);
      const again = await send(from, { ...first, sent_tries: "1" });
      assert.equal(again.status, 303);
      assert.match(again.to, /done=Comment posted\..*#issuecomment-52$/);
      const late = await send("/-/sent", { ...stop, sent_do: "stop" });
      assert.equal(late.status, 303);
      assert.match(
        late.to,
        /issues\/5\?done=This had already been posted\.#issuecomment-52$/,
      );
      assert.deepEqual(await going(null), [
        { said: "Seen in Lyon", path: "/issues/5/comments" },
      ]);
      // Changed since it was posted: nothing's dropped, and the new words can replace it.
      const other = await send(from, { ...first, body: "Seen in Nice" });
      assert.equal(other.status, 409);
      assert.match(other.page, /<h1[^>]*>Already posted<\/h1>/);
      assert.match(other.page, /Seen in Nice/);
      assert.match(other.page, /name="sent_made" value="comment:52"/);
      assert.doesNotMatch(other.page, new RegExp(`value="${id}"`));
      const replaced = await send("/-/sent", {
        ...first,
        body: "Seen in Nice",
        sent_to: from,
        sent_made: "comment:52",
        sent_do: "update",
      });
      assert.equal(replaced.status, 303);
      assert.match(
        replaced.to,
        /issues\/5\?done=Updated with your new words\.#issuecomment-52$/,
      );
      assert.deepEqual(await going(null), [
        { said: "Seen in Nice", path: "/issues/5/comments" },
      ]);
      // Stopped before it was posted: its words are there with an id of their own, and the first can't come late.
      const second = comment(id.replace(/^.{8}/, "00000000"), "Not this one");
      const stopped = await send("/-/sent", {
        ...second,
        sent_to: from,
        sent_tries: "1",
        sent_do: "stop",
      });
      assert.equal(stopped.status, 200);
      assert.match(stopped.page, /<h1[^>]*>Not posted<\/h1>/);
      assert.match(stopped.page, /Not this one/);
      const tooLate = await send(from, second);
      assert.equal(tooLate.status, 422);
      assert.match(tooLate.page, /You stopped this one/);
      assert.doesNotMatch(tooLate.page, new RegExp(second.sent_id));
    } finally {
      await going(null);
    }
  });

  void test("a comment added to your review is added once, and is never called posted", async () => {
    const pull = "/acceptance/atlas/pull/12";
    const from = `${pull}/files`;
    const send = sendFrom(from);
    const draft = {
      sent_id: "7c1d6a52-3f0b-4d53-8a0e-1b2c3d4e5f60",
      action: "line-comment",
      mode: "review",
      path: "src/tides.ts",
      line: "3",
      side: "RIGHT",
      body: "Is this in meters?",
      kept_typed: JSON.stringify([["body", "Comment on line 3", "textarea"]]),
    };
    try {
      await going("lost");
      const lost = await send(from, draft);
      assert.equal(lost.status, 503);
      assert.match(
        lost.page,
        /We can(’|'|&#39;)t tell yet whether this was added to your review/,
      );
      assert.match(lost.page, /It(’|'|&#39;)s only ever added once/);
      assert.doesNotMatch(lost.page, /posted/);
      await going(null);
      const again = await send(from, { ...draft, sent_tries: "1" });
      assert.equal(again.status, 303);
      assert.match(again.to, /Added to your review: tides\.ts:3\./);
      // Changed since: the new words can replace the draft's.
      const other = await send(from, { ...draft, body: "Meters or feet?" });
      assert.equal(other.status, 409);
      assert.match(other.page, /<h1[^>]*>Already in your review<\/h1>/);
      assert.match(other.page, /name="sent_made" value="draft:52"/);
      assert.match(other.page, /Replace what was added/);
      // Stopping one that was added says so, and where it is.
      const late = await send("/-/sent", {
        ...draft,
        sent_to: from,
        sent_do: "stop",
      });
      assert.match(
        late.to,
        /pull\/12\?done=This had already been added to your review\.#discussion_r52$/,
      );
      // The same box, posting it on its own instead: never told that a draft is posted.
      const alone = await send(from, { ...draft, mode: "single" });
      assert.equal(alone.status, 422);
      assert.match(alone.page, /This is already in your review/);
      assert.doesNotMatch(alone.page, new RegExp(draft.sent_id));
    } finally {
      await going(null);
    }
  });

  void test("a message nobody can say was sent goes once, from an agent's page and from Notifications", async () => {
    const page = "/agents/ada/builder-1";
    const send = sendFrom(page);
    const message = {
      sent_id: "9a1d6a52-3f0b-4d53-8a0e-1b2c3d4e5f60",
      action: "message",
      text: "Lost on the way?",
      kept_typed: JSON.stringify([
        ["text", "Your message to builder-1", "textarea"],
      ]),
    };
    const form = await (
      await fetch(base + page, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(
      form,
      /data-write-form[^>]*>\s*<input type="hidden" name="sent_id" value="[0-9a-f-]{36}"/,
    );
    const lost = await send(page, message);
    assert.equal(lost.status, 503);
    assert.match(
      lost.page,
      /We can(’|'|&#39;)t tell yet whether this was sent</,
    );
    assert.match(
      lost.page,
      /The inbox this message goes to didn(’|'|&#39;)t answer/,
    );
    // A message can't be taken back, so nothing offers to.
    assert.doesNotMatch(lost.page, /posted|Don(’|'|&#39;)t send/);
    const again = await send(page, { ...message, sent_tries: "1" });
    assert.equal(again.status, 303);
    assert.match(again.to, /done=Sent to builder-1/);
    // Changed since it went: said, and sent as another message if they send it again.
    const other = await send(page, { ...message, text: "Lost again?" });
    assert.match(other.page, /This was already sent, in the words it had/);
    assert.match(other.page, /Lost again\?/);
    assert.doesNotMatch(other.page, new RegExp(message.sent_id));
    const fresh = await send("/notifications/new", {
      ...message,
      sent_id: "9b1d6a52-3f0b-4d53-8a0e-1b2c3d4e5f60",
      to: "ada/builder-1",
    });
    assert.equal(fresh.status, 503);
    assert.match(fresh.page, /whether this was sent</);
    // One of the reader's own goes by the name every page shows for it.
    const own = await send("/notifications/new", {
      ...message,
      text: "Which harbors have tables?",
      sent_id: "0c4e7d15-6a2b-4f8c-9d31-2b3c4d5e6f71",
      to: "builder-1",
    });
    assert.equal(own.status, 303);
    assert.match(own.to, /ada\/builder-1\?done=Sent to builder-1/);
  });

  void test("a session past its limit gets the 429 page, its header drawn, asking auth nothing more", async () => {
    const res = await fetch(`${base}/acceptance/atlas`, {
      headers: { cookie: `githost_session=${LIMITED_SESSION}` },
    });
    assert.equal(res.status, 429);
    const page = await res.text();
    assert.match(page, /Too many requests/);
    assert.match(page, /class="[^"]*app-header|<header/);
    // The verify, and nothing after it: no sign-in info for a header's Get started.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "1");
  });

  void test("the ref log and compare are served", async () => {
    for (const p of [
      "/acceptance/atlas/activity",
      "/acceptance/atlas/activity?ref=refs/heads/main&before=40",
      "/acceptance/atlas/compare",
      "/acceptance/atlas/compare?base=main&head=topic/000",
    ])
      assert.ok((await statusAt(p)) < 400, p);
  });

  void test("compare between two branches: where they stand, the form, its commits and files", async () => {
    const res = await fetch(
      `${base}/acceptance/atlas/compare?base=main&head=topic/000`,
      { headers: { cookie: `githost_session=${SESSION}` } },
    );
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /topic\/000 is 2 commits ahead of main\./);
    assert.match(page, /id="propose-h"[^>]*>Open a pull request</);
    assert.match(page, /<input type="hidden" name="head" value="topic\/000"/);
    // The commits head adds, oldest first, and the changes from the merge base.
    const older = page.indexOf("Add parse()");
    const newer = page.indexOf("parse: split on commas outside quotes");
    assert.ok(older > 0 && newer > older);
    assert.match(page, /id="files-h"/);
    assert.match(page, /src\/parse\.ts/);
    // The header counts the open pull requests, as every code page's does.
    assert.match(
      page,
      /Pull requests<\/span>\s*<span class="counter"[^>]*><span class="sr-only">, <\/span>[1-9]/,
    );
    // identify, the unread count, the repository (2), branches and tags (2), compare, the open
    // pull request from topic/000 into main.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "9");
    // A branch past the pickers' first 100 is asked of repo by name, and still proposes.
    const far = await fetch(
      `${base}/acceptance/atlas/compare?base=main&head=topic/099`,
      { headers: { cookie: `githost_session=${SESSION}` } },
    );
    const farPage = await far.text();
    assert.match(farPage, /id="propose-h"[^>]*>Open a pull request</);
    assert.match(farPage, /<option value="topic\/099" selected/);
    assert.equal(far.headers.get("x-githost-web-subrequests"), "10");
    // A ref against itself has nothing to compare, and a tag isn't a branch to propose from.
    const same = await (
      await fetch(`${base}/acceptance/atlas/compare?base=main&head=main`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(same, /There isn(?:'|&#39;)t anything to compare/);
    assert.doesNotMatch(same, /id="propose-h"/);
    const tag = await (
      await fetch(
        `${base}/acceptance/atlas/compare?base=main&head=refs/tags/v0.1`,
        { headers: { cookie: `githost_session=${SESSION}` } },
      )
    ).text();
    assert.match(tag, /Pull requests are between branches/);
    // Past the engine's walk caps: each side's history instead.
    const tooFar = await (
      await fetch(`${base}/acceptance/atlas/compare?base=main&head=far`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(tooFar, /This comparison is too large to show here\./);
    assert.match(tooFar, /git diff main\.\.\.far/);
  });

  void test("compare across forks says where its list stops, and takes a fork past it by its owner", async () => {
    const get = (q: string) =>
      fetch(`${base}/acceptance/atlas/compare?${q}`, {
        headers: { cookie: `githost_session=${SESSION}` },
        redirect: "manual",
      });
    const res = await get("forks=1");
    const page = await res.text();
    assert.match(
      page,
      /<optgroup label="The newest fork"[^>]*>\s*<option value="ada\/notes"/,
    );
    assert.match(page, /<label for="fork"[^>]*>or a fork by its owner</);
    // An owner alone is their fork under this name; a full name is that one.
    for (const [typed, head] of [
      ["grace", "grace:topic"],
      ["@grace", "grace:topic"],
      ["grace/notes", "grace:notes:topic"],
    ]) {
      const to = await get(
        `base=main&head=topic&head_repo=acceptance/atlas&fork=${encodeURIComponent(typed ?? "")}`,
      );
      assert.equal(to.status, 302, typed);
      assert.equal(
        new URL(to.headers.get("location") ?? "", base).searchParams.get(
          "head",
        ),
        head,
      );
    }
    // One that isn't there, and one that's no name, say so beside the field and keep what was typed.
    for (const [typed, why] of [
      ["nobody-here", /There(?:'|&#39;)s no repository nobody-here\/atlas/],
      ["not a name", /Type a fork(?:'|&#39;)s owner/],
    ] as const) {
      const said = await (
        await get(
          `base=main&head=&head_repo=acceptance/atlas&fork=${encodeURIComponent(typed)}`,
        )
      ).text();
      assert.match(said, why);
      assert.match(said, new RegExp(`name="fork"[^>]*value="${typed}"`));
    }
  });

  void test("compare names a file the page leaves out, and Load diff draws it alone; past the engine's count it says or more", async () => {
    const get = (q: string) =>
      fetch(`${base}/acceptance/atlas/compare?${q}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const page = await (await get("base=main&head=wide")).text();
    assert.match(page, /3,000 files changed or more/);
    assert.match(page, /Diff not shown here/);
    const loadAt =
      /<a href="([^"]+)"[^>]*data-load-diff="data\/big\.csv"[^>]*>Load diff/.exec(
        page,
      );
    assert.ok(loadAt !== null, "a Load diff link");
    const href = loadAt[1]!.replaceAll("&amp;", "&");
    assert.match(href, /file=data%2Fbig\.csv/);
    const one = await (
      await fetch(`${base}${href}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(one, /to one file/);
    assert.match(one, /id,name/);
    assert.doesNotMatch(one, /src\/parse\.ts/);
    // A long file folds without sending its lines, says why, and its own page has them all.
    assert.doesNotMatch(page, /long row \d/);
    const long =
      /Large diffs are not rendered by default\.[\s\S]{0,20}?<a href="([^"]+)"[^>]*data-load-diff="data\/long\.txt"/.exec(
        page,
      );
    assert.ok(long !== null, "a Load diff link on the long file");
    const all = await (
      await fetch(`${base}${long[1]!.replaceAll("&amp;", "&")}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(all, /long row 1</);
    assert.match(all, /long row 300</);
  });

  void test("compare where a pull request is already open for the branches links it instead of the form", async () => {
    const page = await (
      await fetch(
        `${base}/acceptance/atlas/compare?base=main&head=agents/builder-1/csv`,
        { headers: { cookie: `githost_session=${SESSION}` } },
      )
    ).text();
    assert.match(page, /Already open for this branch/);
    assert.match(
      page,
      /<a href="\/acceptance\/atlas\/pull\/3"[^>]*>Quote-aware CSV parsing<\/a>/,
    );
    assert.doesNotMatch(page, /id="propose-h"/);
  });

  void test("compare's form opens a pull request and goes to it; a refused or empty one stays, saying why", async () => {
    const post = (q: string, form: Record<string, string>) =>
      fetch(`${base}/acceptance/atlas/compare?${q}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie: `githost_session=${SESSION}`,
        },
        redirect: "manual",
      });
    const opened = await post("base=main&head=topic%2F000", {
      title: "Topic zero",
      body: "For @grace",
      base: "main",
      head: "topic/000",
    });
    assert.equal(opened.status, 303);
    assert.equal(
      opened.headers.get("location"),
      `/acceptance/atlas/pull/8?${new URLSearchParams({ done: "Opened pull request #8." })}`,
    );
    // identify, the unread count, the repository (2), the body's mention and the opening.
    assert.equal(opened.headers.get("x-githost-web-subrequests"), "7");
    const draft = await post("base=main&head=topic%2F000", {
      title: "Topic zero",
      body: "",
      base: "main",
      head: "topic/000",
      draft: "1",
    });
    assert.equal(draft.status, 303);
    assert.match(
      draft.headers.get("location")!,
      /done=Opened\+draft\+pull\+request\+%238\./,
    );
    // No title: the form says so, keeping what was typed, and opens nothing.
    const empty = await post("base=main&head=topic%2F000", {
      title: "  ",
      body: "Kept as typed",
      base: "main",
      head: "topic/000",
    });
    assert.equal(empty.status, 200);
    const emptyPage = await empty.text();
    assert.match(emptyPage, /Not opened\./);
    assert.match(emptyPage, /Give the pull request a title\./);
    assert.match(emptyPage, />Kept as typed<\/textarea>/);
    // Refused by repo: one is already open for these branches.
    const refused = await post("base=main&head=agents%2Fbuilder-1%2Fcsv", {
      title: "Again",
      body: "",
      base: "main",
      head: "agents/builder-1/csv",
    });
    assert.equal(refused.status, 200);
    assert.match(
      await refused.text(),
      /a pull request already exists for agents\/builder-1\/csv\./,
    );
  });

  void test("a fork's activity names the pull request that let its parent's maintainer push", async () => {
    const r = await fetch(`${base}/ada/notes/activity`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(r.status, 200);
    assert.match(
      await r.text(),
      /through <a href="\/acceptance\/atlas\/pulls?\/3#side-maintainers"[^>]*>acceptance\/atlas#3<\/a>/,
    );
  });

  void test("the ref log is repo's, a page at a time, newest first, its people named", async () => {
    const get = (q: string) =>
      fetch(`${base}/acceptance/atlas/activity${q}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const first = await get("");
    assert.equal(first.status, 200);
    const page = await first.text();
    assert.match(page, /Newest updates first/);
    // Branches and tags by default: the newest update heads the page, the 50th ends it, and the
    // next page goes on below it. Pull request 3's review ref (65) waits behind "githost's own too".
    assert.match(page, /<td class="num muted"[^>]*>66<\/td>/);
    assert.doesNotMatch(page, /<td class="num muted"[^>]*>65<\/td>/);
    assert.match(page, /<td class="num muted"[^>]*>16<\/td>/);
    assert.doesNotMatch(page, /<td class="num muted"[^>]*>15<\/td>/);
    assert.match(
      page,
      /href="\/acceptance\/atlas\/activity\?refs=all"[^>]*>(?:<span[^>]*>)?githost(?:'|&#39;)s own too</,
    );
    // What reached the default branch is one press away, by its short name.
    assert.match(
      page,
      /href="\/acceptance\/atlas\/activity\?ref=refs(?:%2F|\/)heads(?:%2F|\/)main"[^>]*>(?:<span[^>]*>)?Only main</,
    );
    assert.match(page, /topic\/000/);
    // One push came through a pull request in a repository this page can't name, so it isn't named.
    assert.equal(
      page.match(/through a pull request that allows it/g)?.length,
      1,
    );
    // Who reads "builder-1"; the full name stays in the link's title.
    assert.match(page, /title="ada\/builder-1"[^>]*>builder-1<\/a>/);
    assert.doesNotMatch(page, />ada\/builder-1</);
    // builder-1's force push kept the tip it replaced: until when, and Restore… for ada, a writer.
    assert.match(page, /Kept until/);
    assert.match(page, />force push</);
    assert.match(
      page,
      /href="\/acceptance\/atlas\/activity\?confirm=restore&(?:amp;)?archive=refs%2Farchive%2Fheads%2Fagents%2Fbuilder-1%2Fcsv%2F\d{8}T\d{6}Z-64#restore"/,
    );
    assert.match(
      page,
      /href="\/acceptance\/atlas\/activity\?before=16" rel="next"/,
    );
    // identify, the unread count, the repository (2), one page of the log, the people it names.
    assert.equal(first.headers.get("x-githost-web-subrequests"), "7");
    const next = await get("?before=16");
    assert.equal(next.status, 200);
    const older = await next.text();
    assert.match(older, /Updates before #16/);
    assert.match(older, /<td class="num muted"[^>]*>15<\/td>/);
    assert.match(older, /<td class="num muted"[^>]*>1<\/td>/);
    assert.doesNotMatch(older, /<td class="num muted"[^>]*>16<\/td>/);
    assert.match(older, /href="\/acceptance\/atlas\/activity"[^>]*>Newest</);
    assert.doesNotMatch(older, /rel="next"/);
    // Every ref, the audit trail whole: the review ref too, and the way back to branches and tags.
    const every = await (await get("?refs=all")).text();
    assert.match(every, /<td class="num muted"[^>]*>65<\/td>/);
    assert.match(
      every,
      /href="\/acceptance\/atlas\/activity\?before=17&(?:amp;)?refs=all" rel="next"|href="\/acceptance\/atlas\/activity\?refs=all&(?:amp;)?before=17" rel="next"/,
    );
    assert.match(
      every,
      /href="\/acceptance\/atlas\/activity"[^>]*>(?:<span[^>]*>)?Every branch and tag</,
    );
    // One branch's history: its updates only.
    const one = await (
      await get("?ref=refs/heads/agents/builder-1/csv")
    ).text();
    assert.match(one, /<td class="num muted"[^>]*>64<\/td>/);
    assert.doesNotMatch(one, /<td class="num muted"[^>]*>66<\/td>/);
  });

  void test("an administrator removes a kept tip for good from the ref log, once asked", async () => {
    const at = `${base}/acceptance/atlas/activity`;
    const cookie = `githost_session=${SESSION}`;
    const page = await (await fetch(at, { headers: { cookie } })).text();
    const archive = decodeURIComponent(
      /confirm=remove&(?:amp;)?archive=(refs%2Farchive%2F[^"#&]+)#remove"/.exec(
        page,
      )![1]!,
    );
    const asked = await (
      await fetch(
        `${at}?${new URLSearchParams({ confirm: "remove", archive })}`,
        { headers: { cookie } },
      )
    ).text();
    assert.match(asked, /Remove [0-9a-f]{8} for good\?/);
    assert.match(asked, /If the commits held a secret, change the secret too/);
    const post = (name: string) =>
      fetch(at, {
        method: "POST",
        body: new URLSearchParams({ action: "remove", archive: name }),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        redirect: "manual",
      });
    const said = async (name: string): Promise<URLSearchParams> => {
      const r = await post(name);
      assert.equal(r.status, 303);
      return new URL(r.headers.get("location")!, base).searchParams;
    };
    assert.match((await said(archive)).get("done") ?? "", /^Removed\. /);
    assert.match(
      (await said(archive.replace(/\d+$/, "9999"))).get("failed") ?? "",
      /^Not removed: /,
    );
  });

  void test("an administrator removes a commit for good: asks, sees what holds it, confirms", async () => {
    const cookie = `githost_session=${SESSION}`;
    const at = `${base}/acceptance/atlas/activity/removals`;
    const commit = "a1".repeat(20);
    const log = await (
      await fetch(`${base}/acceptance/atlas/activity`, { headers: { cookie } })
    ).text();
    assert.match(
      log,
      /href="\/acceptance\/atlas\/activity\/removals"[^>]*>removed for good</,
    );
    // What it can't reach comes first; ?commit= fills the field.
    const ask = await fetch(`${at}?commit=${commit}`, { headers: { cookie } });
    assert.equal(ask.status, 200);
    // identify, the unread count, the repository (2).
    assert.equal(ask.headers.get("x-githost-web-subrequests"), "5");
    const asking = await ask.text();
    assert.match(asking, /First, change the secret/);
    assert.match(asking, new RegExp(`name="commit"[^>]*value="${commit}"`));
    const post = (path: string, body: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(body),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        redirect: "manual",
      });
    const asked = await post("/acceptance/atlas/activity/removals", {
      commit: ` ${commit.toUpperCase()} `,
    });
    assert.equal(asked.status, 303);
    assert.equal(
      asked.headers.get("location"),
      "/acceptance/atlas/activity/removals/3",
    );
    // A short id is refused beside the field; repo's 409 (another under way) is said there too.
    const short = await post("/acceptance/atlas/activity/removals", {
      commit: commit.slice(0, 8),
    });
    assert.equal(short.status, 422);
    const shortPage = await short.text();
    assert.match(shortPage, /Give the commit(?:'|&#39;)s full id/);
    assert.match(shortPage, /id="rm-commit"[^>]*aria-invalid="true"/);
    const busy = await post("/acceptance/atlas/activity/removals", {
      commit: "ab".repeat(20),
    });
    assert.equal(busy.status, 422);
    assert.match(await busy.text(), /another removal is under way/);
    // Ready: what it lets go of, by kind, and its file found elsewhere; Remove… asks first.
    const ready = await fetch(`${at}/3`, { headers: { cookie } });
    // identify, the unread count, the repository (2), the removal, the commit.
    assert.equal(ready.headers.get("x-githost-web-subrequests"), "7");
    const readyPage = await ready.text();
    assert.match(readyPage, /Ready to remove/);
    // The commit as its author left it, and what goes with it in words.
    assert.match(
      readyPage,
      /<h1[^>]*>Remove “parse: split on commas outside quotes”</,
    );
    assert.match(readyPage, /a1a1a1a1<\/a> by Builder One, <time/);
    assert.match(readyPage, /Every commit after it goes too/);
    assert.match(
      readyPage,
      /The copy githost saved of <span class="ref"[^>]*><span class="ref-t"[^>]*>old-idea</,
    );
    assert.match(
      readyPage,
      /Pull request #1<\/a>, closed or merged\. It keeps its conversation/,
    );
    assert.match(readyPage, /config\/prod\.env/);
    assert.match(readyPage, /not for the secret itself/);
    assert.doesNotMatch(readyPage, />Remove a1a1a1a1</);
    const confirming = await (
      await fetch(`${at}/3?confirm=remove`, { headers: { cookie } })
    ).text();
    assert.match(confirming, />Remove a1a1a1a1</);
    // The confirmation names what loses it, there and then.
    assert.match(
      confirming,
      /<span class="ref-t"[^>]*>old-idea<\/span><\/span>(?:'|&#39;)s saved copy and pull request #1 lose the commit/,
    );
    assert.match(confirming, /This can(?:'|&#39;)t be undone/);
    const confirmed = await post("/acceptance/atlas/activity/removals/3", {
      action: "confirm",
    });
    assert.equal(confirmed.status, 303);
    assert.equal(
      confirmed.headers.get("location"),
      "/acceptance/atlas/activity/removals/3?confirmed=1",
    );
    // In the way: main is named, linked to its history, and nothing is offered but asking again.
    const shown = await (
      await fetch(`${at}/4`, { headers: { cookie } })
    ).text();
    assert.match(shown, /Move these first/);
    assert.match(
      shown,
      /href="\/acceptance\/atlas\/activity\?ref=refs%2Fheads%2Fmain"/,
    );
    assert.doesNotMatch(shown, /Remove it…/);
    const gone = await (await fetch(`${at}/5`, { headers: { cookie } })).text();
    assert.match(
      gone,
      /The 2 saved copies and pull requests that held it no longer do/,
    );
    assert.match(gone, /<h1[^>]*>a1a1a1a1 is removed</);
    // A secret is changed whatever happens here: said first while it's removed, and still once it's gone.
    assert.match(gone, /If it held a secret, make sure it(?:'|&#39;)s changed/);
    const removing = await (
      await fetch(`${at}/6`, { headers: { cookie } })
    ).text();
    assert.match(
      removing,
      /If it holds a secret, change it now[\s\S]*Don(?:'|&#39;)t wait for this to finish[\s\S]*this page keeps up with it/,
    );
    assert.match(removing, /one may wait up to 30 seconds/);
    assert.match(removing, /can still fetch it until storage is rewritten/);
    assert.doesNotMatch(removing, /few minutes/);
    // Stopped: why, what to do, and that what let go of it has.
    const stopped = await (
      await fetch(`${at}/7`, { headers: { cookie } })
    ).text();
    assert.match(stopped, /It stopped, and the commit is still here\./);
    assert.match(stopped, /1 saved copy or pull request had already lost it/);
    assert.match(
      stopped,
      /Somebody gave it to the branch main after this began/,
    );
    // Failed: which commit, as while it was removing; why, in words; then which part had happened.
    const failed = await (
      await fetch(`${at}/8`, { headers: { cookie } })
    ).text();
    assert.doesNotMatch(failed, /Removal 8/);
    assert.match(
      failed,
      /It didn(?:'|&#39;)t finish: githost couldn(?:'|&#39;)t read the repository(?:'|&#39;)s storage\.[\s\S]*2 saved copies and pull requests had already lost it, and stay that way\. The commit may still be stored here\.[\s\S]*Ask again<\/a> to finish\./,
    );
    assert.equal(
      (await fetch(`${at}/99`, { headers: { cookie } })).status,
      404,
    );
  });

  void test("only an administrator sees the removal pages", async () => {
    // builder-1 reads atlas, and no more.
    const cookie = `githost_session=${AGENT_SESSION}`;
    for (const path of [
      "/acceptance/atlas/activity/removals",
      "/acceptance/atlas/activity/removals/3",
    ])
      assert.equal(
        (await fetch(`${base}${path}`, { headers: { cookie } })).status,
        404,
        path,
      );
    assert.equal(
      (await fetch(`${base}/acceptance/atlas/activity/removals`)).status,
      404,
    );
  });

  void test("a kept tip restores from the ref log, and a taken name is refused beside the field", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/activity`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    const archive = decodeURIComponent(
      /archive=(refs%2Farchive%2F[^"#&]+)/.exec(page)![1]!,
    );
    const confirm = await (
      await fetch(
        `${base}/acceptance/atlas/activity?${new URLSearchParams({ confirm: "restore", archive })}`,
        { headers: { cookie: `githost_session=${SESSION}` } },
      )
    ).text();
    assert.match(confirm, /Restore agents\/builder-1\/csv to /);
    // "as before builder-1 replaced it": the agent by its own name, as in the table.
    assert.match(
      confirm,
      /as before <span class="who who-agent"[\s\S]*?>builder-1<\/a>[\s\S]*? replaced it/,
    );
    const post = (form: Record<string, string>) =>
      fetch(`${base}/acceptance/atlas/activity`, {
        method: "POST",
        body: new URLSearchParams({ archive, sha: "a2".repeat(20), ...form }),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie: `githost_session=${SESSION}`,
        },
        redirect: "manual",
      });
    const done = await post({ to: "here" });
    assert.equal(done.status, 303);
    const to = new URL(done.headers.get("location")!, base);
    assert.equal(to.pathname, "/acceptance/atlas/activity");
    assert.equal(to.searchParams.get("ref"), "refs/heads/agents/builder-1/csv");
    assert.match(
      to.searchParams.get("done") ?? "",
      /^Restored\. agents\/builder-1\/csv points at a2a2a2a/,
    );
    // identify, the unread count, the repository (2) and the restore.
    assert.equal(done.headers.get("x-githost-web-subrequests"), "6");
    const taken = await post({ to: "new", branch: "main" });
    assert.equal(taken.status, 200);
    const refused = await taken.text();
    assert.match(
      refused,
      /main already exists, and restoring to it would replace its tip/,
    );
    assert.match(refused, /aria-invalid="true"/);
  });

  void test("Branches shows the open pull request from each branch", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/branches`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    // The pull's state and number are one link.
    assert.match(
      page,
      /href="\/acceptance\/atlas\/pull\/3"[^>]*>(?:(?!<\/a>)[\s\S])*#3/,
    );
    // Deleted branches, from repo's kept tips: ada's old-idea, with its restore.
    const deleted = page.slice(page.indexOf("old-idea"));
    assert.ok(page.includes("old-idea"));
    assert.match(deleted, />ada</);
    assert.match(
      page,
      /archive=refs%2Farchive%2Fheads%2Fold-idea%2F\d{8}T\d{6}Z-40|archive=refs\/archive\/heads\/old-idea\/\d{8}T\d{6}Z-40/,
    );
  });

  void test("Tags names each tag's published release", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/tags`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(page, /href="\/acceptance\/atlas\/releases\/tag\/v0\.1"/);
    assert.match(page, /First cut/);
  });

  void test("GitHub's file and folder addresses lead to ours, a branch's slashes told from the path's", async () => {
    const at = async (path: string) => {
      const r = await fetch(`${base}/acceptance/atlas/${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
        redirect: "manual",
      });
      await r.body?.cancel();
      return `${r.status} ${r.headers.get("location")}`;
    };
    // The default branch goes unnamed: a file there has one address (format.ts linkRef).
    const ours = (page: string, ref: string, path: string) => {
      const q = new URLSearchParams();
      if (ref !== "") q.set("ref", ref);
      if (path !== "") q.set("path", path);
      return `302 /acceptance/atlas/${page}${q.size > 0 ? `?${q}` : ""}`;
    };
    const sha = "a1".repeat(20);
    assert.equal(
      await at("blob/agents/builder-1/csv/src/parse.ts"),
      ours("blob", "refs/heads/agents/builder-1/csv", "src/parse.ts"),
    );
    assert.equal(
      await at("blob/main/README.md?plain=1"),
      `${ours("blob", "", "README.md")}&plain=1`,
    );
    assert.equal(
      await at(`blob/${sha}/README.md`),
      ours("blob", sha, "README.md"),
    );
    assert.equal(
      await at("tree/v0.1/src"),
      ours("tree", "refs/tags/v0.1", "src"),
    );
    assert.equal(await at("tree/main"), ours("tree", "", ""));
    assert.equal(
      await at("commits/agents/builder-1/csv/src"),
      ours("commits", "refs/heads/agents/builder-1/csv", "src"),
    );
    assert.equal(await at("commits/main"), ours("commits", "", ""));
    assert.equal(
      await at("blame/main/README.md"),
      ours("blame", "", "README.md"),
    );
    assert.equal(
      await at("blob/HEAD/a%20b%23.md"),
      ours("blob", "", "a b#.md"),
    );
    assert.match(await at("blob/%E0%A4%A/x"), /^40[04] /);
  });

  void test("GitHub's addresses under a pull request lead to ours, and an issue's number to its issue", async () => {
    const at = async (path: string) => {
      const r = await fetch(`${base}/acceptance/atlas/pull/${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
        redirect: "manual",
      });
      await r.body?.cancel();
      return `${r.status} ${r.headers.get("location")}`;
    };
    const a = "a1".repeat(20);
    const b = "b2".repeat(20);
    const ours = (rest: string) => `302 /acceptance/atlas/${rest}`;
    assert.equal(await at("3/checks"), ours("pull/3#checks"));
    assert.equal(await at("3/changes?w=1"), ours("pull/3/files?w=1"));
    for (const tab of ["commits", "files", "changes"])
      assert.equal(await at(`3/${tab}/${a}`), ours(`commit/${a}?pull=3`), tab);
    assert.equal(
      await at(`3/files/${a}..${b}`),
      ours(`compare?base=${a}&head=${b}`),
    );
    assert.equal(await at("5"), "301 /acceptance/atlas/issues/5");
    for (const none of ["3/nothing", "3/commits/main", `x/commits/${a}`, "99"])
      assert.match(await at(none), /^404 /, none);
  });

  // Its page is called Collaborators, so that's the address people and agents try (githost#883).
  void test("a repository's settings/collaborators leads to its Collaborators page", async () => {
    const r = await fetch(`${base}/acceptance/atlas/settings/collaborators`, {
      headers: { cookie: `githost_session=${SESSION}` },
      redirect: "manual",
    });
    await r.body?.cancel();
    assert.equal(r.status, 301);
    assert.equal(
      r.headers.get("location"),
      "/acceptance/atlas/settings/access",
    );
  });

  // A permission is a setting, not part of the repository's name (program#393): the
  // header shows no role.
  void test("every code page's header names the owner and the open pulls, never the viewer's role", async () => {
    for (const p of ["branches", "tags", "commits", "blob?path=README.md"]) {
      const page = await (
        await fetch(`${base}/acceptance/atlas/${p}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
      assert.match(page, /class="repo-owner"[^>]*>acceptance</, p);
      assert.doesNotMatch(page, /Your role/, p);
      assert.match(
        page,
        /Pull requests<\/span>\s*<span class="counter"[^>]*><span class="sr-only">, <\/span>[1-9]/,
        p,
      );
    }
  });

  void test("Pull requests lists repo's pulls, naming their people from the directory", async () => {
    const get = async (q: string) =>
      (
        await fetch(`${base}/acceptance/atlas/pulls${q}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    const res = await fetch(`${base}/acceptance/atlas/pulls`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    const open = await res.text();
    // identify, the unread count, the repository (2), the page, and for a writer the ref log and
    // the open pulls' heads, then their people: fixed, whatever the repository's size.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "9");
    // The writer's own new branch, from the ref log, offered as a pull request; #3's head isn't.
    assert.match(open, /Compare &amp; pull request: topic\/000/);
    assert.doesNotMatch(open, /Compare &amp; pull request: agents/);
    // Both states' counts come with the page; an agent author reads by its own name, for its owner,
    // and links to its full name.
    assert.match(open, /href="\/acceptance\/atlas\/pull\/3"/);
    assert.match(open, /href="\/acceptance\/atlas\/pull\/2"/);
    assert.doesNotMatch(open, /href="\/acceptance\/atlas\/pull\/1"/);
    assert.match(open, />builder-1<\/a>/);
    // A pull whose head moved twice since it opened says so.
    assert.match(open, /revision 3/);
    assert.doesNotMatch(open, />ada\/builder-1<\/a>/);
    // #2 is first in main's queue, from the list's own items: its row says so, and the head links
    // the queue.
    assert.match(open, /In the merge queue · 1st/);
    assert.match(
      open,
      /href="\/acceptance\/atlas\/queue\/main"[^>]*>[\s\S]*?View <span class="mono"[^>]*>main<\/span>(?:&#39;|')s queue/,
    );
    // An agent in a sentence is its bare name.
    assert.doesNotMatch(open, /ada\/builder-1 needs/);
    // builder-1's draft is its to finish, and its pull open to any reviewer is ready for review to ada (who may
    // review): nobody asked her by name, so it never says it was requested.
    const row = (html: string, title: string) =>
      html
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .split(title)[1]
        ?.slice(0, 300) ?? "";
    assert.match(
      row(open, "Stream large files"),
      /This draft is builder-1(?:'|&#39;)s to finish/,
    );
    assert.match(row(open, "Trim trailing commas"), /Ready for review/);
    // The agent itself, signed in: its draft is its own, and it isn't asked to review its own pull.
    const asAgent = await (
      await fetch(`${base}/acceptance/atlas/pulls`, {
        headers: { cookie: `githost_session=${AGENT_SESSION}` },
      })
    ).text();
    assert.match(
      row(asAgent, "Stream large files"),
      /Your draft: mark it ready for review/,
    );
    assert.doesNotMatch(
      row(asAgent, "Trim trailing commas"),
      /Review requested from you/,
    );
    const closed = await get("?state=closed");
    assert.match(closed, /href="\/acceptance\/atlas\/pull\/1"/);
    assert.match(closed, /merged/);
  });

  void test("Issues lists repo's issues, filtered by a label or a person the directory names", async () => {
    const get = async (q: string) =>
      (
        await fetch(`${base}/acceptance/atlas/issues${q}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    const open = await get("");
    assert.match(open, /href="\/acceptance\/atlas\/issues\/5"/);
    assert.doesNotMatch(open, /href="\/acceptance\/atlas\/issues\/4"/);
    // The label menu lists repo's labels, and the milestone menu its milestones of both states.
    assert.match(open, /v1\.0/);
    assert.match(open, /v0\.9/);
    assert.match(open, /label=docs/);
    // Searched, the milestone menu still finds a closed one, in the one search repo makes of both
    // states: no more calls than the menu unsearched.
    assert.match(await get("?milestones_q=0.9"), /v0\.9/);
    const calls = async (q: string) =>
      (
        await fetch(`${base}/acceptance/atlas/issues${q}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).headers.get("x-githost-web-subrequests");
    assert.equal(await calls("?milestones_q=0.9"), await calls(""));
    const closed = await get("?state=closed");
    assert.match(closed, /href="\/acceptance\/atlas\/issues\/4"/);
    const byAgent = await get("?assignee=ada%2Fbuilder-1");
    assert.match(byAgent, /href="\/acceptance\/atlas\/issues\/5"/);
    // More people than one directory lookup takes: one batch names them all, the unknown by id.
    const crowd = await fetch(`${base}/acceptance/atlas/issues?label=crowd`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(crowd.status, 200);
    assert.match(await crowd.text(), /Crowd 59/);
    const byNoOne = await get("?assignee=nobody-here");
    assert.doesNotMatch(byNoOne, /href="\/acceptance\/atlas\/issues\/5"/);
  });

  void test("an issue reads repo's page: its body as HTML, comments and events named, and a comment posts", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/issues/5`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(
      page,
      /<p>On it: an empty file is zero rows, not an error\.<\/p>/,
    );
    // An agent with whom it acts for after it reads by its own name; alone, as an
    // assignee, by its full one.
    assert.match(page, />builder-1<\/a>/);
    // Whom it's assigned to is the sidebar's: the head no longer says it again under "Next".
    assert.doesNotMatch(page, /Assigned to builder-1 for ada\./);
    // Participants names the agent alone: whom it acts for is ada, the reader, so it goes unsaid
    // (lib/format.ts ownerObvious).
    assert.doesNotMatch(
      page,
      />builder-1<\/a>[^<]*(?:<[^>]*>[^<]*){0,4}?<span[^>]*people-for/,
    );
    // A mention from a repository the reader reads is named, with its title; one from a
    // repository they can't read is left out (cross-repo-titles).
    assert.match(
      page,
      /Mentioned in issue <a href="\/ada\/notes\/issues\/3"[^>]*><span[^>]*>Notes link to parse<\/span> <span[^>]*>ada\/notes#3<\/span>/,
    );
    // Its actor unknown, the cross-reference has no subject: never "Someone mentioned this".
    assert.doesNotMatch(page, /Someone<\/span>\s*mentioned/);
    // The sidebar's Assignees reads the agent by its own name too; the link keeps the full login.
    assert.match(
      /id="side-assignees"[\s\S]*?<\/ul>/.exec(page)?.[0] ?? "",
      /title="ada\/builder-1"[^>]*>builder-1<\/a>/,
    );
    assert.doesNotMatch(page, /A hidden mention/);
    // The owner's issue types are the sidebar's Type picker, none picked yet.
    const typed = /id="side-type"[\s\S]*?<\/form>/.exec(page)?.[0] ?? "";
    assert.match(typed, /No type/);
    assert.match(typed, /name="type" value="Bug"/);
    assert.match(typed, /Apply type/);
    // Relationships: no parent yet, and a form to give it one by number.
    const family = /id="side-parent"[\s\S]*?<\/details>/.exec(page)?.[0] ?? "";
    assert.match(family, /Mark as blocked by/);
    assert.match(family, /name="action" value="parent"/);
    // The timeline draws the assignment, and the header counts the open pull requests.
    // In the sentence the agent reads by its own name; its link keeps the full one.
    assert.match(
      page,
      /assigned [\s\S]{0,4000}?title="ada\/builder-1"[^>]*>builder-1<\/a>/,
    );
    assert.match(
      page,
      /<span class="sr-only">, <\/span>2<span class="sr-only"> open<\/span>/,
    );
    // Notifications, after the facts: ada commented, so she's subscribed and is told why, and the
    // button unsubscribes (docs/using/notifications.md#subscriptions).
    const notify = /id="side-notify"[\s\S]*?<\/section>/.exec(page)?.[0] ?? "";
    assert.match(notify, /<h2[^>]*>Notifications<\/h2>/);
    assert.match(
      notify,
      /name="action" value="unsubscribe"[^>]*>[\s\S]*?Unsubscribe/,
    );
    assert.match(notify, /receiving notifications because you commented\./);
    assert.ok(
      page.indexOf('id="side-notify"') > page.indexOf('id="side-milestone"'),
    );
    const unsubscribed = await fetch(`${base}/acceptance/atlas/issues/5`, {
      method: "POST",
      body: new URLSearchParams({ action: "unsubscribe" }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.equal(unsubscribed.status, 303);
    assert.match(
      unsubscribed.headers.get("location")!,
      /done=Unsubscribed\..*#side-notify$/,
    );
    const pull = await fetch(`${base}/acceptance/atlas/issues/3`, {
      headers: { cookie: `githost_session=${SESSION}` },
      redirect: "manual",
    });
    assert.equal(pull.status, 301);
    assert.equal(pull.headers.get("location"), "/acceptance/atlas/pull/3");
    const posted = await fetch(`${base}/acceptance/atlas/issues/5`, {
      method: "POST",
      body: new URLSearchParams({ action: "comment", body: "Thanks @ada" }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.equal(posted.status, 303);
    assert.match(
      posted.headers.get("location")!,
      /done=Comment\+posted.*#issuecomment-52$/,
    );
  });

  void test("an issue says what it's blocked by and what it blocks, and the list says Blocked", async () => {
    const get = async (p: string) =>
      (
        await fetch(base + p, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    const page = await get("/acceptance/atlas/issues/5");
    const side = page.split('id="side-parent"')[1]?.split("</section>")[0];
    assert.match(side ?? "", /Blocked by[\s\S]*Open:[\s\S]*issues\/8"/);
    assert.match(side ?? "", /Closed:[\s\S]*issues\/2"/);
    assert.match(
      side ?? "",
      /Blocking[\s\S]*Closed as not planned:[\s\S]*issues\/9"/,
    );
    assert.match(side ?? "", /Remove: #8 no longer blocks #5/);
    assert.doesNotMatch(side ?? "", /you can(?:'|&#39;)t see/);
    const list = await get("/acceptance/atlas/issues");
    const rows = list.split('class="lr ').slice(1);
    assert.equal(rows.filter((r) => />Blocked</.test(r)).length, 1);
    assert.match(rows.find((r) => />Blocked</.test(r)) ?? "", /Empty input/);
  });

  void test("an open issue says when its agent was last at work here, on its page and in the list (githost#907)", async () => {
    const get = async (path: string) =>
      (
        await fetch(`${base}${path}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    const said = /last at work here 4 days ago/;
    const page = await get("/acceptance/atlas/issues/5");
    const side = page.split('id="side-assignees"')[1]?.split("</section>")[0];
    assert.match(side ?? "", /It was last at work here 4 days ago\./);
    // And in the line that stands for the sidebar on a phone.
    const facts = page.split("facts-line issue-facts")[1]?.split("</p>")[0];
    assert.match(
      facts ?? "",
      /Assigned to [^<]* \(last at work here 4 days ago\)/,
    );
    const list = await get("/acceptance/atlas/issues?state=all");
    const rows = list.split('class="lr ').slice(1);
    assert.equal(rows.filter((r) => said.test(r)).length, 1);
    assert.match(rows.find((r) => said.test(r)) ?? "", /Empty input/);
    const quiet = await get("/acceptance/atlas/issues?assignee=*quiet");
    assert.match(quiet, /Assignee: Quiet agent/);
    assert.match(quiet, /Empty input/);
  });

  void test("editing or uploading on what isn't a branch names the default branch to use", async () => {
    for (const path of ["edit?ref=nope&path=README.md", "upload?ref=nope"]) {
      const page = await (
        await fetch(`${base}/acceptance/atlas/${path}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
      assert.match(page, />open the files on main</, path);
    }
  });

  void test("a pull request's commits are compare's, oldest first, from repo's pull", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/pull/3/commits`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    const older = page.indexOf("Add parse()");
    const newer = page.indexOf("parse: split on commas outside quotes");
    assert.ok(older > 0 && newer > older);
    assert.match(page, /Quote-aware CSV parsing/);
    // Edit is on the Conversation tab only: here no empty row of actions stands over the title.
    assert.match(page, /class="item-head-row"/);
    assert.doesNotMatch(page, /item-head-acts/);
    const none = await fetch(`${base}/acceptance/atlas/pull/99/commits`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(none.status, 404);
  });

  void test("a pull request's files are compare's, with repo's threads on their lines, and a line comment posts", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/pull/3/files`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(page, /src\/parse\.ts/);
    assert.match(page, /Quotes inside quotes are doubled/);
    assert.match(page, /Commas inside quotes stay in their field/);
    // The head's check-run annotation, under the line it's on, linking its check run.
    assert.match(page, /fields is not defined/);
    assert.match(page, /href="\/acceptance\/atlas\/runs\/30"[^>]*>lint</);
    const posted = await fetch(`${base}/acceptance/atlas/pull/3/files`, {
      method: "POST",
      body: new URLSearchParams({
        action: "line-comment",
        body: "And a trailing comma?",
        path: "src/parse.ts",
        line: "3",
        side: "RIGHT",
      }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.equal(posted.status, 303);
    assert.match(posted.headers.get("location")!, /#discussion_r72$/);
    // A comment read at a head that has since moved isn't posted, and the page says why.
    const moved = await fetch(`${base}/acceptance/atlas/pull/3/files`, {
      method: "POST",
      body: new URLSearchParams({
        action: "line-comment",
        body: "And a trailing comma?",
        path: "src/parse.ts",
        line: "3",
        side: "RIGHT",
        head: "f".repeat(40),
      }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.match(
      decodeURIComponent(moved.headers.get("location") ?? "").replace(
        /\+/g,
        " ",
      ),
      /failed=The branch moved since this diff was drawn/,
    );
    // Applying a suggestion commits it onto the head (repo's /suggestions), and says so.
    const applied = await fetch(`${base}/acceptance/atlas/pull/3/files`, {
      method: "POST",
      body: new URLSearchParams({ action: "apply", comment: "71" }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.match(
      decodeURIComponent(applied.headers.get("location")!).replace(/\+/g, " "),
      /done=Suggestion applied as 5a5a5a5a: the pull request has a new head\./,
    );
  });

  void test("a thread cut at the page read's cap says so, and Files changed reads it whole", async () => {
    const get = (p: string) =>
      fetch(`${base}/acceptance/atlas/pull/3${p}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      }).then((r) => r.text());
    const conversation = await get("");
    assert.match(conversation, /1 later reply isn(?:'|&#39;)t shown here/);
    assert.match(
      conversation,
      /href="\/acceptance\/atlas\/pull\/3\/files\?replies=1#discussion_r71"/,
    );
    assert.doesNotMatch(conversation, /discussion_r73/);
    // Files changed, as first drawn, has the page read's threads: the cut one links to itself whole.
    const cut = await get("/files");
    assert.match(
      cut,
      /href="\/acceptance\/atlas\/pull\/3\/files\?replies=1#discussion_r71"[^>]*>Show every reply</,
    );
    const files = await get("/files?replies=1");
    assert.match(files, /id="discussion_r73"/);
    assert.doesNotMatch(files, /later repl/);
  });

  void test("the sidebar's verdicts count reviews outside the timeline window, and sentences name the agent by its own name", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/pull/3`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    const side = /id="side-reviewers"[\s\S]*?<\/section>/.exec(page)?.[0] ?? "";
    // ada approved before the window's comment: the approval stands, not "commented".
    assert.match(side, /[Aa]pproved/);
    assert.doesNotMatch(side, /commented/);
    assert.match(page, /Ask builder-1 to rebase/);
    // Notifications: ada isn't subscribed to this one, so the sidebar offers Subscribe.
    const notify = /id="side-notify"[\s\S]*?<\/section>/.exec(page)?.[0] ?? "";
    assert.match(
      notify,
      /name="action" value="subscribe"[^>]*>[\s\S]*?Subscribe/,
    );
    assert.match(
      notify,
      /not receiving notifications from this pull request\./,
    );
    assert.doesNotMatch(page, /Ask ada\/builder-1 to rebase/);
  });

  void test("a pull request from a fork offers its author maintainers' edits, and shows everyone when they're on", async () => {
    const cookie = `githost_session=${SESSION}`;
    const side = async (n: number) => {
      const page = await fetch(`${base}/acceptance/atlas/pull/${n}`, {
        headers: { cookie },
      });
      assert.equal(page.status, 200);
      return (
        /id="side-maintainers"[\s\S]*?<\/section>/.exec(
          await page.text(),
        )?.[0] ?? ""
      );
    };
    const off = await side(77);
    assert.match(off, /name="allow" value="1"/);
    assert.match(off, /Allow anyone who can write to atlas</);
    // Another's: she writes here, so she may turn it off, and never on.
    const on = await side(78);
    assert.match(on, /can push to[\s\S]*fix-typo/);
    assert.match(on, /name="allow" value="0"/);
    assert.match(on, /Stop allowing it/);
    // One from this repository's own branch has nothing to allow.
    assert.equal(await side(3), "");
    const allowed = await fetch(`${base}/acceptance/atlas/pull/77`, {
      method: "POST",
      body: new URLSearchParams({ action: "maintainers", allow: "1" }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie,
      },
      redirect: "manual",
    });
    const to = allowed.headers.get("location") ?? "";
    assert.match(
      decodeURIComponent(to).replace(/\+/g, " "),
      /done=Maintainers can push to this branch\./,
    );
    assert.match(to, /#side-maintainers$/);
  });

  void test("a suggestion on a fork's pull request is offered to a maintainer its author let in, and says the pull request follows", async () => {
    const files = `${base}/acceptance/atlas/pull/78/files`;
    const cookie = `githost_session=${SESSION}`;
    const page = await (await fetch(files, { headers: { cookie } })).text();
    assert.match(page, /name="action" value="apply"/);
    // One that went in says as which commit, in place of a button.
    const went = await (
      await fetch(`${base}/acceptance/atlas/pull/77/files`, {
        headers: { cookie },
      })
    ).text();
    assert.match(
      went,
      /Applied as <a [^>]*href="\/acceptance\/atlas\/commit\/(?:6b){20}\?pull=77"/,
    );
    assert.doesNotMatch(
      went,
      /name="action" value="apply"|can(?:&#39;|')t be applied/,
    );
    const applied = await fetch(files, {
      method: "POST",
      body: new URLSearchParams({ action: "apply", comment: "71" }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie,
      },
      redirect: "manual",
    });
    assert.match(
      decodeURIComponent(applied.headers.get("location") ?? "").replace(
        /\+/g,
        " ",
      ),
      /done=Suggestion applied as 6b6b6b6b, in the fork\. The pull request takes it in a moment/,
    );
    // Followed, and its comment not outdated yet: it's in, so it isn't offered again.
    const followed = await (await fetch(files, { headers: { cookie } })).text();
    assert.match(followed, /Applied as </);
    assert.doesNotMatch(followed, /name="action" value="apply"/);
  });

  void test("merging that's on says so, who turned it on, and what it waits for, where no queue does (githost#972)", async () => {
    const box = async (n: number) => {
      const page = await (
        await fetch(`${base}/acceptance/atlas/pull/${String(n)}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
      return page
        .slice(page.indexOf('id="merge"'), page.indexOf('id="review"'))
        .replace(/<[^>]+>/g, " ")
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, " ")
        .replace(/ ([.,])/g, "$1");
    };
    const draft = await box(6);
    assert.match(
      draft,
      /This pull request is still a draft It merges by itself once it's marked ready for review\./,
    );
    assert.match(draft, /Merging is on (?:a )?You turned it on\. Turn off/);
    // The button itself says what the press does, and nothing under it says to mark it ready first.
    assert.match(draft, /Draft Nothing else holds it\. Mark ready and merge/);
    assert.doesNotMatch(draft, /Mark it ready for review first/);
    const unapproved = await box(7);
    assert.match(
      unapproved,
      /Review required It merges by itself once it has the approval it needs\./,
    );
    assert.match(
      unapproved,
      /Merging is on .{0,40}builder-1.{0,20} turned it on\. It merges by itself once nothing holds it\. Turn off/,
    );
    assert.doesNotMatch(await box(2), /Merging is on/);
    // Whoever's approval is the last thing missing reads that it merges, beside Approve, on both pages that have it.
    const approve = async (path: string) => {
      const page = await (
        await fetch(`${base}/acceptance/atlas/pull/${path}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
      const from = page.indexOf('value="APPROVE"');
      assert.notEqual(from, -1, path);
      return page
        .slice(from, page.indexOf("</label>", from))
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ");
    };
    const merges = /Merging is on: once you approve, this merges by itself\./;
    assert.match(await approve("7"), merges);
    assert.match(await approve("7/files"), merges);
    // Otherwise it's the reviewer's own view, never githost's word that nothing holds it.
    assert.match(await approve("2"), /You think it('|&#39;)s ready as it is\./);
    assert.doesNotMatch(await approve("2/files"), /Merging is on/);
  });

  void test("a merge queue is repo's, in line, and a branch without one has no queue page", async () => {
    const get = (b: string) =>
      fetch(`${base}/acceptance/atlas/queue/${b}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const page = await (await get("main")).text();
    assert.match(page, /Merges by squash/);
    // Each entry is its pull: its title and who opened it; who queued it only when that's someone
    // else (ada opened #2 and queued it).
    assert.match(page, /Document the parse API/);
    assert.doesNotMatch(page, /Pull request #2/);
    assert.match(
      page.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "),
      /Document the parse API #2 (?:a )?ada \d+ days? ago/,
    );
    assert.doesNotMatch(page, /queued by/);
    assert.equal((await get("docs")).status, 404);
    // The queued pull's own page reads its entry from GET /pulls/:n: its place, linked to the queue.
    const ownHtml = await (
      await fetch(`${base}/acceptance/atlas/pull/2`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    const own = ownHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    assert.match(own, /In the merge queue · 1st in line for main/);
    // Its merge box agrees: queued, not built yet, and ada (who queued it) may take it out.
    assert.match(
      ownHtml,
      /Queued: 1st in line for <span class="ref"[^>]*><span class="ref-t"[^>]*>main<\/span><\/span>/,
    );
    assert.match(
      own,
      /Not built yet Built onto main , with nothing ahead of it\./,
    );
    assert.doesNotMatch(own, /Merge into main/);
    assert.match(own, /Remove from queue/);
    assert.match(
      ownHtml,
      /href="\/acceptance\/atlas\/queue\/main"[^>]*>[\s\S]*?View <span class="ref"[^>]*><span class="ref-t"[^>]*>main<\/span><\/span>(?:&#39;|')s queue/,
    );
  });

  void test("New issue opens one on repo and goes to it", async () => {
    const form = await (
      await fetch(`${base}/acceptance/atlas/issues/new`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.doesNotMatch(form, /kind=file|name="project"/);
    // Who can be assigned is picked from repo's assignable read: one way to find a name, so no typed field.
    assert.match(form, /name="assignee" value="ada"/);
    assert.match(form, /name="assignee" value="ada\/builder-1"/);
    assert.doesNotMatch(form, /id="assignees_text"/);
    // The organization's types that can be set, and not one that's disabled (githost#351).
    assert.match(form, /name="type" value="Task"/);
    assert.doesNotMatch(form, /name="type" value="Bug"/);
    // The title's hint asks the page's own read of repo's similar open issues.
    assert.match(
      form,
      /endpoint&quot;:\[0,&quot;\/acceptance\/atlas\/similar&quot;\]/,
    );
    const like = await fetch(
      `${base}/acceptance/atlas/similar?similar=${encodeURIComponent("Empty parse input")}`,
      { headers: { cookie: `githost_session=${SESSION}` } },
    );
    assert.equal(like.status, 200);
    assert.deepEqual(await like.json(), {
      similar: [
        {
          number: 5,
          title: "Empty input crashes parse()",
          pull: false,
        },
      ],
    });
    const posted = await fetch(`${base}/acceptance/atlas/issues/new`, {
      method: "POST",
      body: new URLSearchParams({
        title: "Trailing commas",
        body: "See @ada",
        label: "bug",
        assignee: "ada",
      }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.equal(posted.status, 303);
    // The issue it opened is the answer, with no line above it saying so (design-chief).
    assert.equal(
      posted.headers.get("location"),
      "/acceptance/atlas/issues/6?done=",
    );
    // Projects' Save, from the issue's sidebar: a post that changes nothing says so, and one past
    // five changes is refused whole, before any Project is asked.
    const sixChanges = await fetch(`${base}/acceptance/atlas/issues/5`, {
      method: "POST",
      body: new URLSearchParams([
        ["action", "project-save"],
        ...["1", "2", "3", "4", "5", "6"].map((id): [string, string] => [
          "project",
          id,
        ]),
      ]),
      headers: { origin: base, cookie: `githost_session=${SESSION}` },
      redirect: "manual",
    });
    assert.equal(sixChanges.status, 303);
    assert.match(
      sixChanges.headers.get("location")!,
      /failed=You\+can\+change\+up\+to\+5\+projects\+at\+a\+time\..*#side-projects$/,
    );
    const unnamed = await fetch(`${base}/acceptance/atlas/issues/5`, {
      method: "POST",
      body: new URLSearchParams({ action: "project-save", project: "" }),
      headers: { origin: base, cookie: `githost_session=${SESSION}` },
      redirect: "manual",
    });
    assert.equal(unnamed.status, 303);
    assert.match(
      unnamed.headers.get("location")!,
      /done=Nothing\+changed\..*#side-projects$/,
    );
    // The same from a pull request's sidebar, which comes back to the pull request.
    const unnamedPull = await fetch(`${base}/acceptance/atlas/pull/3`, {
      method: "POST",
      body: new URLSearchParams({ action: "project-save", project: "" }),
      headers: { origin: base, cookie: `githost_session=${SESSION}` },
      redirect: "manual",
    });
    assert.equal(unnamedPull.status, 303);
    assert.match(
      unnamedPull.headers.get("location") ?? "",
      /^\/acceptance\/atlas\/pull\/3\?.*done=Nothing\+changed\..*#side-projects$/,
    );
    const open = (fields: [string, string][]) =>
      fetch(`${base}/acceptance/atlas/issues/new`, {
        method: "POST",
        body: new URLSearchParams([
          ["title", "Assigned"],
          ["body", ""],
          ...fields,
        ]),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie: `githost_session=${SESSION}`,
        },
        redirect: "manual",
      });
    // The same person named twice counts once against the cap.
    const twice = await open([
      ["assignee", "ada"],
      ["assignee", "ADA"],
    ]);
    assert.equal(twice.status, 303);
    // An agent named alone is refused with how to name it, and the form keeps what was chosen.
    const bare = await open([
      ["assignee", "builder-1"],
      ["type", "Task"],
    ]);
    const said = await bare.text();
    assert.match(
      said,
      /acceptance has no agent called that. Name anybody else&#39;s agent as owner\/name/,
    );
    assert.match(said, /name="type" value="Task" checked/);
    // Find (components/collab/SideChoice.astro) opens nothing: the form comes back with its draft,
    // the list searched, and what's ticked still listed and ticked (githost#388).
    const finding = await open([
      ["title", "Kept"],
      ["assignee", "ada/builder-1"],
      ["label", "bug"],
      ["labels_q", "zzz-none"],
      ["find", "new-labels"],
    ]);
    assert.equal(finding.status, 200);
    const found = await finding.text();
    assert.match(found, /name="label" value="bug" checked/);
    assert.match(found, /name="assignee" value="ada\/builder-1" checked/);
    assert.match(found, /name="labels_q" value="zzz-none"/);
    assert.match(found, /No labels match (?:"|&quot;)zzz-none(?:"|&quot;)\./);
    assert.doesNotMatch(found, /Give the issue a title/);
    const many = new URLSearchParams({ title: "Everywhere", body: "" });
    for (let id = 1; id <= 6; id++) many.append("project", String(id));
    const tooMany = await fetch(`${base}/acceptance/atlas/issues/new`, {
      method: "POST",
      body: many,
      headers: { origin: base, cookie: `githost_session=${SESSION}` },
      redirect: "manual",
    });
    assert.match(await tooMany.text(), /Choose at most 5 projects/);
  });

  void test("a file page's Watch says when the viewer already watches the file", async () => {
    const get = (ref: string) =>
      fetch(`${base}/acceptance/atlas/blob?ref=${ref}&path=README.md`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    // ada watches README.md on the default branch (repo's list for atlas): Watching, to unwatch.
    const watched = await get("refs/heads/main");
    const page = await watched.text();
    assert.match(page, /name="action" value="unwatch"/);
    assert.match(
      page,
      /aria-pressed="true"(?:(?!<\/button>)[\s\S])*>Watching file</,
    );
    // identify, the unread count, the repository (2), its refs (2), the file, its latest commit,
    // its preview, and the viewer's watches here.
    assert.equal(watched.headers.get("x-githost-web-subrequests"), "11");
    // At the top of the files: all of them, on the branch shown. Signed out, there's nobody to tell.
    const top = await (
      await fetch(`${base}/acceptance/atlas/tree`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(top, /name="glob" value="\*\*"/);
    assert.match(top, />Watch files</);
    assert.doesNotMatch(
      await (await fetch(`${base}/acceptance/atlas/tree`)).text(),
      />Watch files</,
    );
    // The same file on another branch, which that watch doesn't follow: Watch.
    const other = await (await get("refs/heads/topic/000")).text();
    assert.match(other, /name="action" value="watch"/);
  });

  void test("a version without the file says so by name, keeps the menu, and stays a 404", async () => {
    const get = (ref: string, path: string) =>
      fetch(`${base}/acceptance/atlas/blob?ref=${ref}&path=${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const missing = await get("refs/heads/main", "no/such-file.md");
    const page = await missing.text();
    assert.equal(missing.status, 404);
    assert.match(page, /main has no no\/such-file\.md/);
    assert.match(page, /Browse main(?:'|&#39;)s files/);
    assert.match(page, /View all branches/);
    assert.doesNotMatch(page, /Page not found/);
    // A version the menu doesn't list is no version to name: the plain not-found page.
    const unknown = await get("refs/heads/no-such-branch", "no/such-file.md");
    assert.equal(unknown.status, 404);
    assert.match(await unknown.text(), /Page not found/);
  });

  void test("a ref picker listing 100 of its branches says so, and links them all", async () => {
    const page = await (
      await fetch(
        `${base}/acceptance/atlas/blob?ref=refs/heads/main&path=README.md`,
        {
          headers: { cookie: `githost_session=${SESSION}` },
        },
      )
    ).text();
    assert.match(
      page,
      /Showing 100, latest pushed first · (?:<\/span>)?<a href="\/acceptance\/atlas\/branches"[^>]*>View all branches<\/a>/,
    );
    assert.doesNotMatch(page, /Showing \d+, latest first/);
  });

  void test("a stranger's raw files are charged on their own limit, not as page views", async () => {
    // A README's images load through raw: ten on a page would spend a stranger's page views quickly.
    // Raw has its own limit (RawLimiter, 600 a minute), so 70 in a row pass.
    const statuses = new Set<number>();
    for (let i = 0; i < 70; i++) {
      const res = await fetch(
        `${base}/grace/notes/raw?ref=refs%2Fheads%2Fmain&path=img-${i}.png`,
        { redirect: "manual" },
      );
      await res.arrayBuffer();
      statuses.add(res.status);
    }
    assert.equal(statuses.has(429), false, [...statuses].join(","));
  });

  void test("raw files and archives download next to the pages, as bytes that set no cookie", async () => {
    const cookie = `githost_session=${SESSION}`;
    const raw = await fetch(
      `${base}/acceptance/atlas/raw?ref=refs%2Fheads%2Fmain&path=README.md`,
      { headers: { cookie }, redirect: "manual" },
    );
    assert.equal(raw.status, 200);
    assert.match(raw.headers.get("content-type") ?? "", /^text\/plain/);
    assert.equal(raw.headers.get("content-security-policy") !== null, true);
    assert.equal(raw.headers.get("set-cookie"), null);
    assert.match(await raw.text(), /^# atlas/);
    const missing = await fetch(
      `${base}/acceptance/atlas/raw?ref=refs%2Fheads%2Fmain&path=nope.txt`,
      { headers: { cookie }, redirect: "manual" },
    );
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), "404: Not Found\n");
    const zip = await fetch(
      `${base}/acceptance/atlas/archive/refs/heads/main.zip`,
      {
        headers: { cookie },
        redirect: "manual",
      },
    );
    assert.equal(zip.status, 200);
    assert.equal(zip.headers.get("content-type"), "application/zip");
    assert.match(
      zip.headers.get("content-disposition") ?? "",
      // An acceptance repository's archive is `<name>-<ref>`.
      /^attachment; filename=atlas-main\.zip$/,
    );
    assert.equal(zip.headers.get("set-cookie"), null);
    await zip.arrayBuffer();
  });

  void test("the org pages read the org's Tenant: its members with their roles, its teams, and the viewer's orgs", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const people = await get("/orgs/acceptance/people");
    assert.match(people, /href="\/ada"[^>]*>ada<\/a>/);
    assert.match(people, /grace/);
    // Where an owner invites somebody, what they'll be able to open once they join (githost#1063).
    assert.match(
      people,
      /A member then gets Read on every acceptance repository/,
    );
    // An agent is named owner/name and marked as one; a pending invitation isn't a member yet.
    assert.match(
      people,
      /acceptance\/scout<\/a><span class="label[^"]*"[^>]*>Agent/,
    );
    // To an owner it's listed after the members, as GitHub's pending invitations.
    assert.match(people, /Pending invitations[\s\S]*hopper/);
    assert.doesNotMatch(
      people.slice(0, people.indexOf("Pending invitations")),
      /hopper/,
    );
    assert.match(people, />Owner</);
    // By login.
    assert.match(people, /acceptance\/scout[\s\S]*>ada<[\s\S]*>grace</);
    // An owner invites someone here, as on GitHub's People tab.
    assert.match(people, /href="#invite"[\s\S]{0,3000}?Invite member/);
    assert.match(
      people,
      /<form method="post" action="\/orgs\/acceptance\/people"/,
    );
    const teams = await get("/orgs/acceptance/teams");
    assert.match(teams, /Core/);
    assert.match(teams, /2 members/);
    assert.match(teams, /Reviewers/);
    const mine = await get("/orgs");
    assert.match(mine, /href="\/acceptance"[^>]*>acceptance<\/a>/);
    assert.match(mine, /Owner/);
    // No such org: not found.
    const missing = await fetch(`${base}/orgs/no-such-org/people`, {
      headers: { cookie },
    });
    assert.equal(missing.status, 404);
  });

  void test("an org's page lists its repositories the viewer reaches, newest push first", async () => {
    const res = await fetch(`${base}/acceptance`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /href="\/acceptance\/atlas"[^>]*>atlas<\/a>/);
    assert.match(page, /A CSV toolkit written by agents\./);
    assert.match(page, /empty-repo/);
    assert.match(page, />Owner</);
    // A member reads the base role, and the Tenant's count of every repository.
    assert.match(
      page,
      /Base permissions<\/dt>\s*<dd[^>]*>(?:<a href="\/orgs\/acceptance\/settings\/member-privileges"[^>]*>)?Read</,
    );
    assert.match(page, /Repositories[\s\S]{0,200}?>2</);
    // identify, the unread count, the org (3, and a member's base role), its repositories, and to a
    // member its team: members and their names (2), agents (1).
    assert.equal(res.headers.get("x-githost-web-subrequests"), "10");
    // An edited cursor is the first page, not an error.
    const edited = await fetch(`${base}/acceptance?cursor=nope`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(edited.status, 200);
    // No account at all is not found; a bare name that's an acceptance repository the viewer
    // reads goes to it.
    const nobody = await fetch(`${base}/no-such-login`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(nobody.status, 404);
    const bare = await fetch(`${base}/atlas`, {
      redirect: "manual",
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(bare.status, 302);
    assert.equal(bare.headers.get("location"), "/acceptance/atlas");
    // Signed out: the org's public face, Overview its only tab, its public repositories only.
    const stranger = await fetch(`${base}/acceptance`);
    assert.equal(stranger.status, 200);
    const face = await stranger.text();
    assert.match(face, /empty-repo/);
    assert.doesNotMatch(face, /href="\/acceptance\/atlas"/);
    assert.doesNotMatch(face, /\/orgs\/acceptance\/people/);
  });

  void test("the runners pages read auth's runners and each runner's queue, and add a computer with a code", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const runnersPage = await get("/settings/runners");
    // What waits on a computer leads to it by its name, and one nobody has leads to the list.
    const byName = async (name: string) =>
      await fetch(`${base}/settings/runners?named=${name}`, {
        headers: { cookie },
        redirect: "manual",
      });
    const studioNow = await byName("studio");
    assert.equal(studioNow.status, 303);
    assert.equal(studioNow.headers.get("location"), "/settings/runners/r3");
    assert.equal((await byName("nobodys")).status, 200);
    assert.match(runnersPage, /laptop/);
    // Somebody with a Claude plan learns where it works (githost#388).
    assert.match(
      runnersPage.replace(/<[^>]+>/g, "").replace(/\s+/g, " "),
      /you save in Keys, on your own computers, with githost-runner, or in a codespace\. On a computer or in a codespace, they use the Claude you sign in to there/,
    );
    assert.match(runnersPage, /value="join"/);
    // A browser her full-access token opened is her, and adds one too.
    const byTokenRunners = await (
      await fetch(`${base}/settings/runners`, {
        headers: { cookie: `githost_session=${TOKEN_SESSION}` },
      })
    ).text();
    assert.match(byTokenRunners, /value="join"/);
    // What githost-runner there says (Claude Code not signed in) leads to the computer's page, which has its words.
    assert.match(
      runnersPage,
      /To look at<\/dt><dd[^>]*><a href="\/settings\/runners\/r1"[^>]*>one thing</,
    );
    // A computer that took itself off is still said, with who removed it.
    assert.match(runnersPage, /id="removed-h"[^>]*>Removed</);
    assert.match(runnersPage, /old laptop[\s\S]*Removed itself/);
    // Those still in use come before those that are gone.
    assert.match(runnersPage, /id="transcripts-h"[\s\S]*id="removed-h"/);
    // Her Claude Code computers, each with its answer and a link to choose.
    assert.match(runnersPage, /id="transcripts-h"[^>]*>Used with Claude Code</);
    assert.match(
      runnersPage,
      /<a href="\/settings\/runners\/computers\/laptop-0001"[^>]*>Ada(&#39;|')s laptop<\/a>[\s\S]*Not chosen yet: kept on the computer/,
    );
    // What tells one from another: when it was first and last used, and by which agent; and who added one with githost-runner.
    assert.match(
      runnersPage,
      /Ada(?:&#39;|')s laptop<\/a>[\s\S]*?First used<\/dt>[\s\S]*?Last used<\/dt><dd[^>]*><time[\s\S]*?<\/time> by <a[^>]*>ada\/builder-1<\/a>/,
    );
    assert.match(
      runnersPage,
      /Added<\/dt><dd[^>]*><time[\s\S]*?<\/time> by you</,
    );
    const laptop = await get("/settings/runners/computers/laptop-0001");
    assert.match(laptop, /Is Ada(?:&#39;|')s laptop yours\?/);
    assert.match(
      laptop,
      /<a href="\/settings\/tokens\?for=ada%2Fbuilder-1"[^>]*>(?:<span>)?See its tokens</,
    );
    assert.match(
      laptop,
      /<a href="\/agents\/ada\/builder-1\?confirm=revoke#revoke"[^>]*>(?:<span>)?Revoke…</,
    );
    // One whose only agent is revoked: that it's over, and nothing left to press but removing it.
    const studio = await get("/settings/runners/computers/studio-0001");
    assert.match(
      studio,
      /The agent used on it can(?:&#39;|')t do anything anymore,/,
    );
    // What it did, by its id too: a newer agent can have its name.
    assert.match(
      studio,
      new RegExp(
        `href="/settings/security-log\\?by=ada%2F[^"&]+&(?:amp;|#38;)?id=${String(2 ** 40 + 3)}"`,
      ),
    );
    // Nobody there can send a transcript: her answer still shows, and one never given isn't asked for.
    assert.match(studio, /id="transcripts"/);
    assert.doesNotMatch(studio, /No transcripts from/);
    const attic = await get("/settings/runners/computers/attic-0001");
    assert.match(attic, /No transcripts from [\s\S]{0,40}? come to githost\./);
    assert.doesNotMatch(
      attic,
      /Keep transcripts from|haven(?:&#39;|')t said yet|value="githost"/,
    );
    // And what that covers, and what it doesn't.
    assert.match(studio, /Any agents it made were revoked too\./);
    assert.match(
      studio,
      /What somebody else did with it before that isn(?:&#39;|')t undone\.[\s\S]*?go on working until you remove them[\s\S]*?href="\/docs\/using\/access#if-an-agents-token-leaks"/,
    );
    assert.match(studio, /ada\/old-bot[\s\S]*?>Revoked</);
    assert.doesNotMatch(studio, /See its tokens|somebody may have/);
    // One no agent has used since githost kept when: only when it was first.
    const desktop = await get("/settings/runners/computers/desktop-0001");
    assert.match(desktop, /First used/);
    assert.doesNotMatch(desktop, /Last used/);
    assert.match(
      desktop,
      /githost doesn(?:&#39;|')t know which agents were used on it/,
    );
    const one = await get("/settings/runners/r1");
    // The queue's view, its agents named through the directory, and who registered it: ada, reading it, as "you".
    assert.match(one, /acceptance\/scout/);
    assert.match(one, /claude: not logged in on this machine/);
    assert.match(one, /120 GB/);
    assert.match(one, /> by you</);
    assert.doesNotMatch(one, /by ada/);
    assert.match(await get("/orgs/acceptance/settings/runners"), /rack/);
    // Its key was found in a push: that it still works, and how to end it. ada's laptop says nothing of it.
    assert.match(
      await get("/orgs/acceptance/settings/runners/r2"),
      /The key for rack was in a push by scout to acme\/atlas, and it still works\.[\s\S]*githost-runner leave[\s\S]*confirm=remove#danger/,
    );
    assert.doesNotMatch(one, /The key for/);
    // What the laptop runs, and that both are out of date; the rack, which hasn't said, shows neither.
    assert.match(one, /<dt[^>]*>githost-runner<\/dt><dd[^>]*>0\.1\.0<\/dd>/);
    assert.match(one, /<dt[^>]*>Claude Code<\/dt><dd[^>]*>2\.1\.300<\/dd>/);
    assert.match(
      one,
      /githost-runner 0\.2\.0 is installed on this computer, but hasn(?:'|&#39;)t connected yet\. To start it, run <code[^>]*>githost-runner<\/code> there\./,
    );
    assert.match(
      one,
      /Claude Code 2\.1\.300 on this computer is older than githost-runner needs \(2\.1\.348 or later\), so agents may stop starting there\. Run <code[^>]*>claude update<\/code> on it\./,
    );
    const unsaid = await get("/orgs/acceptance/settings/runners/r2");
    // The laptop is offline: how to start it, which Home's row for an agent that waits for it leads to. The rack is on.
    const start =
      /To bring it back online,<\/strong> wake it or turn it on\. If it still shows as offline after a minute, open a terminal there and run <code[^>]*>githost-runner<\/code>, in the project(?:'|&#39;)s folder/;
    assert.match(one, start);
    assert.doesNotMatch(unsaid, start);
    assert.doesNotMatch(
      unsaid,
      />githost-runner<\/dt>|>Claude Code<\/dt>|is installed on this computer/,
    );
    // Workflows (githost#463): the laptop runs atlas's, with what that means said beside it; the rack says why it runs none,
    // and offers nothing.
    assert.match(
      one,
      /id="rv-wf-h"[^>]*>Workflows<[\s\S]*href="\/acceptance\/atlas"[^>]*>acceptance\/atlas<[\s\S]*Workflows in acceptance\/atlas will run on this computer as you\. Anyone who can push there can change what they run\./,
    );
    assert.match(
      unsaid,
      /can(&#39;|')t take workflow jobs\.<\/strong> githost-runner runs workflow jobs on Linux and macOS\./,
    );
    assert.doesNotMatch(unsaid, /name="offer"/);
    // An offer is said in words before the yes.
    const offering = await get("/settings/runners/r1?offer=acceptance/atlas");
    assert.match(
      offering,
      /id="offer"[\s\S]*Workflows in acceptance\/atlas will run on this computer as you\. Anyone who can push there can change what they run\./,
    );
    assert.match(offering, /name="action" value="workflows-offer"/);
    // An agent holds no runners, and signed in by its session it can't manage its tokens: each page
    // says whose they are, a 403 in words, and its settings list neither.
    const asAgent = (path: string, session = RUN_SESSION) =>
      fetch(`${base}${path}`, {
        headers: { cookie: `githost_session=${session}` },
        redirect: "manual",
      });
    for (const [path, title] of [
      ["/settings/runners", "These computers belong to ada"],
      ["/settings/tokens", "ada manages these tokens"],
    ] as const) {
      const r = await asAgent(path);
      const html = await r.text();
      assert.equal(r.status, 403, path);
      assert.match(html, new RegExp(`<h1[^>]*>${title}</h1>`));
      assert.match(html, /href="\/ada"[^>]*>Open ada</);
    }
    assert.equal(
      (await asAgent("/settings/runners/r1")).headers.get("location"),
      "/settings/runners",
    );
    // Signed in with its full token, its tokens are its own to manage, as its page links to.
    const own = await asAgent("/settings/tokens", AGENT_SESSION);
    assert.equal(own.status, 200);
    // An agent's browser makes no token: no button to a form auth refuses, and why.
    const ownHtml = await own.text();
    assert.doesNotMatch(ownHtml, /Generate new token/);
    assert.match(ownHtml, /An agent makes its own with its token itself/);
    const profile = await (await asAgent("/settings/profile")).text();
    assert.match(profile, /href="\/settings\/agents"/);
    assert.doesNotMatch(profile, /href="\/settings\/(tokens|runners)"/);
    // A runner that isn't yours is not found.
    const missing = await fetch(`${base}/settings/runners/r2`, {
      headers: { cookie },
    });
    assert.equal(missing.status, 404);
    // Add a computer: the code is shown in this response only, in the command to run there, never in a
    // URL; --host names this githost, which isn't githost.ai.
    const made = await post("/settings/runners", { action: "join" });
    assert.equal(made.status, 200);
    const madeHtml = await made.text();
    assert.match(
      madeHtml,
      new RegExp(
        `>brew install githostai/tap/githost-runner &amp;&amp; githost-runner join --host ${base.replace(/[.]/g, "\\.")} <span[^>]*>7QK2-M4XD-9TWH</span><`,
      ),
    );
    // First, install.sh, which needs nothing there: the same code, run from where that puts it, and how to take it off.
    assert.match(
      madeHtml,
      new RegExp(
        `>curl -fsSL https://raw\\.githubusercontent\\.com/githostai/githost/main/scripts/release/install\\.sh \\| sh &amp;&amp; ~/\\.local/bin/githost-runner join --host ${base.replace(/[.]/g, "\\.")} <span[^>]*>7QK2-M4XD-9TWH</span><`,
      ),
    );
    assert.match(
      madeHtml,
      /run <code[^>]*>~\/\.local\/bin\/githost-runner leave &amp;&amp; rm ~\/\.local\/bin\/githost-runner<\/code> there\./,
    );
    assert.ok(
      madeHtml.indexOf("install.sh") < madeHtml.indexOf("brew install"),
    );
    assert.match(
      madeHtml,
      /run <code[^>]*>githost-runner leave &amp;&amp; brew uninstall githost-runner<\/code> there\./,
    );
    // Windows has no Homebrew: the same code, in PowerShell, with install.ps1, and how to take it off there.
    assert.match(
      madeHtml,
      new RegExp(
        `>irm https://raw\\.githubusercontent\\.com/githostai/githost/main/scripts/release/install\\.ps1 \\| iex; githost-runner join --host ${base.replace(/[.]/g, "\\.")} <span[^>]*>7QK2-M4XD-9TWH</span><`,
      ),
    );
    assert.match(
      madeHtml,
      /then uninstall githost-runner under Settings › Apps › Installed apps\./,
    );
    const joinPath = `/settings/runners/join/101-${"0".repeat(31)}1`;
    assert.match(madeHtml, new RegExp(`href="${joinPath}"`));
    // The three words are compared before the yes at the computer, not after it.
    assert.match(
      madeHtml,
      /It shows three words too, or asks you to type the ones you see\. Answer yes there only if you made this code yourself, and no if the words differ\./,
    );
    // How to take it off again, and the page moves on by itself once the computer answers.
    assert.match(
      madeHtml,
      /githost-runner leave &amp;&amp; brew uninstall githost-runner/,
    );
    assert.match(madeHtml, new RegExp(`data-join-wait="${joinPath}"`));
    assert.doesNotMatch(made.headers.get("location") ?? "", /7QK2/);
    // As the page reads (9: the person's Claude Code computers, who added or used each, and the organizations they own,
    // among them), and auth's code (1).
    assert.equal(made.headers.get("x-githost-web-subrequests"), "10");
    // The computer that answered, as it says it is, its words, and both answers as easy as each other.
    const joining = (await get(joinPath))
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ");
    assert.match(joining, /Add Sam(?:'|&#39;)s MacBook\?/);
    assert.match(
      joining,
      /A computer that says it(?:'|&#39;)s Sam(?:'|&#39;)s MacBook wants to run your agents/,
    );
    assert.match(joining, /Lisbon, PT, 192\.0\.2\.1/);
    assert.match(
      joining,
      /githost-runner on Sam(?:'|&#39;)s MacBook shows these words: apple river stone/,
    );
    assert.match(
      joining,
      /What agents can do there\. Agents you allow work in Claude Code, as the person signed in to it\. They run commands without asking first, unless the Claude Code settings there say to ask\. On githost they work under their own names, not yours\./,
    );
    assert.match(joining, /Not this computer Add this computer/);
    const poll = await fetch(`${base}${joinPath}?poll=1`, {
      headers: { cookie },
    });
    assert.deepEqual(await poll.json(), { state: "ready" });
    // What to call it, filled in with what it calls itself. Another computer's name adds nothing, and keeps what was typed.
    assert.match(
      await get(joinPath),
      /<label for="jc-name"[^>]*>Name<\/label>\s*<input id="jc-name" name="name"[^>]* value="Sam(?:'|&#39;)s MacBook"/,
    );
    const same = await post(joinPath, {
      action: "add",
      words: "apple river stone",
      name: "rack",
      others: "ada/builder-1",
    });
    assert.equal(same.status, 422);
    const sameHtml = await same.text();
    assert.match(
      sameHtml,
      /Not added yet\. There(?:'|&#39;)s already a computer called rack\. Choose another name\./,
    );
    assert.match(sameHtml, /name="name"[^>]* value="rack"/);
    assert.match(sameHtml, /name="others"[^>]* value="ada\/builder-1"/);
    const called = await post(joinPath, {
      action: "add",
      words: "apple river stone",
      name: "Studio",
    });
    assert.match(await called.text(), /Studio is added</);
    // A yes only to the words the page showed.
    const wrong = await post(joinPath, {
      action: "add",
      words: "other words here",
    });
    assert.equal(wrong.status, 200);
    assert.match(
      await wrong.text(),
      /Those weren(?:'|&#39;)t the words on Sam(?:'|&#39;)s MacBook<[\s\S]*?If you mistyped a word, make a new code and try again\. [\s\S]*?Lisbon, PT/,
    );
    const added = await post(joinPath, {
      action: "add",
      words: "apple river stone",
    });
    assert.equal(added.status, 200);
    const addedHtml = await added.text();
    assert.match(addedHtml, /Sam(?:'|&#39;)s MacBook is added</);
    assert.match(
      addedHtml,
      /Waiting for Sam(?:'|&#39;)s MacBook to connect\. If it hasn(?:'|&#39;)t within a minute, look at the terminal there/,
    );
    assert.match(
      addedHtml,
      /href="\/settings\/agents\?new=1&(?:amp;|#38;)?on=[^"]+"[^>]*>Start an agent on Sam(?:'|&#39;)s MacBook</,
    );
    // They have agents already, so one of those can be started instead.
    assert.match(
      addedHtml,
      /Or <a href="\/agents"[^>]*>start one you already have</,
    );
    const refused = await post(joinPath, { action: "refuse" });
    const no = await refused.text();
    assert.match(no, /You didn(?:'|&#39;)t add Sam(?:'|&#39;)s MacBook/);
    assert.match(no, /githost-runner there says the same\./);
    // An offer is no oracle on private names: one ada can't see reads as one that isn't there.
    const offerTo = async (repo: string): Promise<string> => {
      const r = await post("/settings/runners/r1", {
        action: "workflows-offer",
        id: "r1",
        repo,
      });
      assert.equal(r.status, 303);
      const said = new URL(r.headers.get("location") ?? "", base);
      return said.searchParams.get("failed") ?? said.search;
    };
    for (const repo of ["hopper/diary", "hopper/nowhere"])
      assert.equal(
        await offerTo(repo),
        `There's no repository called ${repo} that you can see.`,
      );
    // Taken off by someone the repository doesn't answer any more: the computer's own side is enough.
    const takenOff = await post("/settings/runners/r1", {
      action: "workflows-withdraw",
      id: "r1",
      repoId: "9",
      repo: "hopper/diary",
    });
    assert.equal(
      new URL(takenOff.headers.get("location") ?? "", base).search,
      "?" +
        String(
          new URLSearchParams({
            done: "Workflows in hopper/diary no longer run on this computer.",
          }),
        ),
    );
    // How many at once is set on the computer, and the page says where.
    assert.match(
      one,
      /<dt[^>]*>Agents at once<\/dt><dd[^>]*><span[^>]*>\d+\. To change it, edit <code[^>]*>capacity<\/code>/,
    );
    assert.doesNotMatch(one, /value="capacity"/);
    // Who may start agents on it: whoever registered it adds and takes off, by name and by id.
    assert.match(one, /Who can start agents on it/);
    assert.match(
      one,
      /Whoever you add reads, in their agents' conversations, whatever those agents read here/,
    );
    assert.match(one, /aria-label="Remove ada\/builder-1"/);
    assert.match(one, /value="allow"/);
    const asked = await get(
      `/settings/runners/r1?confirm=allowed-${2 ** 40 + 1}`,
    );
    // Nothing of theirs is there, so the question is short, with one answer.
    assert.match(
      asked,
      /builder-1 can(?:'|&#39;)t start anything more on this computer\./,
    );
    assert.doesNotMatch(asked, /value="disallow-stop"/);
    assert.match(asked, /value="disallow"/);
    // Someone else's machine: the org's owner takes off, and isn't offered Add.
    const theirs = await get("/orgs/acceptance/settings/runners/r2");
    assert.match(theirs, /aria-label="Remove ada\/builder-1"/);
    assert.doesNotMatch(theirs, /value="allow"/);
    const told = async (form: Record<string, string>) => {
      const r = await post("/settings/runners/r1", { id: "r1", ...form });
      assert.equal(r.status, 303);
      const to = new URL(r.headers.get("location") ?? "", base);
      assert.equal(to.pathname, "/settings/runners/r1");
      return to.searchParams.get("done") ?? to.searchParams.get("failed");
    };
    assert.equal(
      await told({ action: "allow", login: "ada/builder-1" }),
      "ada/builder-1 can start agents on this computer.",
    );
    assert.match(one, /value="rename"/);
    assert.equal(
      await told({ action: "rename", name: "Studio" }),
      "This computer is called “Studio” on githost.",
    );
    assert.equal(
      await told({ action: "rename", name: "rack" }),
      "There's already a computer called rack. Choose another name.",
    );
    assert.equal(
      await told({ action: "allow", login: "nobody-here" }),
      "There's no person or agent called nobody-here.",
    );
    assert.equal(
      await told({ action: "allow", login: "acceptance" }),
      "acceptance is an organization: add its people or its agents by name.",
    );
    assert.equal(
      await told({
        action: "disallow",
        allowed: String(2 ** 40 + 1),
        login: "ada/builder-1",
      }),
      "ada/builder-1 can't start agents on this computer anymore.",
    );
    // Removing it says first what it would leave there: who has a session, and work that wasn't saved.
    const leaving = (await get("/settings/runners/r1?confirm=remove"))
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ");
    assert.match(leaving, /acceptance\/scout has a session on this computer\./);
    // It last reported an hour ago, so nothing can be saved from here.
    assert.match(
      leaving,
      /This computer is offline, so githost can't save its/,
    );
    assert.doesNotMatch(leaving, /sessions? first/);
    assert.match(
      leaving,
      /githost-runner stops it on the computer as soon as it hears, once the computer is on again/,
    );
    assert.match(leaving, /can be started on another computer/);
    // One that's online offers to stop its sessions first, their work pushed, as the easier button
    // (githost#245), and counts a sleeping agent.
    const rackPage = await get(
      "/orgs/acceptance/settings/runners/r2?confirm=remove",
    );
    assert.match(
      rackPage,
      /<form[^>]*>\s*<input type="hidden" name="id" value="r2"[^>]*>\s*<input type="hidden" name="name" value="rack"[^>]*>\s*<button class="btn btn-primary"[^>]* name="action" value="stop-sessions"[^>]*>Stop 2 sessions first<\/button>/,
    );
    // Remove is still there, tied to its own form, in the red outline: one loud button.
    assert.match(
      rackPage,
      /<button class="btn btn-outline-danger"[^>]* form="remove-form"[^>]* value="remove"[^>]*>Remove rack<\/button>/,
    );
    // Taking builder-1 off the rack names the agent it started there, and offers to stop that one too (githost#1037).
    const off = await get(
      `/orgs/acceptance/settings/runners/r2?confirm=allowed-${2 ** 40 + 1}`,
    );
    const offWords = off.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
    assert.match(
      offWords,
      /Started by builder-1 and still here: scout\. ?If you leave it running, it goes on doing what builder-1 asks, and can start others here\./,
    );
    assert.match(
      offWords,
      /builder-1 comes off the list\. It(?:'|&#39;)s at work here itself/,
    );
    assert.match(
      off,
      /value="disallow-stop"[^>]*>Remove ada\/builder-1 and stop that agent</,
    );
    assert.match(off, /value="disallow"[^>]*>Remove ada\/builder-1 only</);
    const both = await post("/orgs/acceptance/settings/runners/r2", {
      action: "disallow-stop",
      id: "r2",
      allowed: String(2 ** 40 + 1),
      login: "ada/builder-1",
    });
    assert.equal(
      new URL(both.headers.get("location") ?? "", base).searchParams.get(
        "done",
      ),
      "ada/builder-1 is off the list. It's still at work here, under Sessions, below, and can start others until its own session ends. The agent it started was asked to stop, and pushes its work first. It leaves Sessions once it has stopped.",
    );
    const rack = rackPage.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
    assert.match(rack, /have sessions on this computer\./);
    assert.match(
      rack,
      /Stopping them first pushes their work, and Remove stays here for after\./,
    );
    assert.doesNotMatch(rack, /This computer is offline/);
    const stopping = await post("/orgs/acceptance/settings/runners/r2", {
      action: "stop-sessions",
      id: "r2",
      name: "rack",
    });
    assert.equal(stopping.status, 303);
    const back = new URL(stopping.headers.get("location") ?? "", base);
    assert.equal(back.pathname, "/orgs/acceptance/settings/runners/r2");
    assert.equal(back.searchParams.get("confirm"), "remove");
    assert.equal(back.hash, "#remove");
    assert.equal(
      back.searchParams.get("done"),
      "The 2 sessions on rack were asked to stop, and push their work first. When they've ended, you can remove rack below.",
    );
    // What the org's page reads to know its viewer owns it, then the queue's one call: none per session.
    assert.equal(stopping.headers.get("x-githost-web-subrequests"), "6");
    assert.match(
      leaving,
      /couldn't be pushed when a session ended: ada\/builder-1 in acceptance\/atlas\./,
    );
    const removed = await post("/settings/runners/r1", {
      action: "remove",
      id: "r1",
      name: "laptop",
    });
    assert.equal(removed.status, 303);
    assert.match(
      removed.headers.get("location") ?? "",
      /done=laptop\+is\+removed/,
    );
    // Removed at the Account, and its queue revoked: it takes nothing more.
    assert.equal(removed.headers.get("x-githost-web-subrequests"), "4");
  });

  void test("the agents pages read and write the owner's agents on auth, and a restored one's new token is shown once", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const mine = pathsAsText(await get("/settings/agents"));
    assert.match(mine, /ada\/builder-1/);
    assert.match(mine, /Builder/);
    // Those that can work; the revoked are the list's other choice, with how many of each.
    assert.doesNotMatch(mine, /ada\/old-bot/);
    assert.match(
      mine,
      />Active<\/span>[\s\S]{0,200}?>1<[\s\S]*?href="\/settings\/agents\?state=revoked"[^>]*>\s*<span[^>]*>Revoked<\/span>[\s\S]{0,200}?>1</,
    );
    // The most each may do, leading to where that's changed, and its latest act, from ada's Tenant (GET /feed/agents).
    assert.match(
      mine,
      /Role<\/dt><dd[^>]*><a href="\/agents\/ada\/builder-1#may-h"[^>]*>Up to Write in 2 repositories<\/a><\/dd><\/div>\s*<div[^>]*><dt[^>]*>Last active<\/dt><dd[^>]*><time/,
    );
    // One that's revoked says when it was created: its roles stay while it's
    // revoked, so no count reads as none.
    const revokedOnes = pathsAsText(
      await get("/settings/agents?state=revoked"),
    );
    assert.doesNotMatch(revokedOnes, /ada\/builder-1/);
    assert.match(
      revokedOnes.slice(revokedOnes.indexOf(">ada/old-bot<")),
      // In the reader's zone: with no tz cookie, Cloudflare's guess, which Miniflare's stand-in cf
      // (scripts/workers.ts, cf: false) says is America/Chicago, where 00:00 UTC on Nov 3 is Nov 2.
      /^[\s\S]*?Created<\/dt><dd[^>]*><time[^>]*>Nov 2/,
    );
    // Its Restore… stays on the revoked, and so does what comes of it.
    assert.match(
      revokedOnes,
      /href="\/settings\/agents\?state=revoked&(?:amp;|#38;)?confirm=restore&(?:amp;|#38;)?login=ada%2Fold-bot"/,
    );
    // By any part of its name, a revoked one too, marked so; and nothing found says which list was looked in.
    const found = pathsAsText(await get("/settings/agents?name=BOT"));
    assert.match(found, /<input[^>]*name="name" value="BOT"/);
    assert.match(
      found,
      /1 agent with “BOT” in its name, revoked ones included/,
    );
    assert.match(found, />ada\/old-bot<[\s\S]*?>\s*Revoked\s*</);
    assert.doesNotMatch(found, /ada\/builder-1/);
    assert.match(
      pathsAsText(await get("/settings/agents?name=kite")),
      /None of your agents has “kite” in its name, active or revoked\.[\s\S]*?href="\/agents\/find\?name=kite"/,
    );
    // A search that isn't answered isn't one that found nothing.
    const unanswered = pathsAsText(
      await get("/settings/agents?name=unanswered"),
    );
    assert.match(unanswered, /Try again in a moment\./);
    assert.doesNotMatch(unanswered, /None of your agents/);
    // Paging links land on the list.
    assert.doesNotMatch(mine, /href="[^"]*after=[^"#]*"/);
    // An org's agents are its, as its apps are on GitHub: this page leads its owner to the org's own
    // Settings › Agents.
    assert.match(
      mine,
      /Your organizations' agents[\s\S]*href="\/orgs\/acceptance\/settings\/agents"[^>]*>acceptance's settings</,
    );
    // An org's agents, for its owner: the same panel, on the org's Account, in its settings.
    const theirs = pathsAsText(await get("/orgs/acceptance/settings/agents"));
    assert.match(theirs, /acceptance\/scout/);
    // One with a role on every repository was added to none: it's the one that says the most, never nothing (#404).
    assert.match(
      theirs,
      /<a href="\/agents\/acceptance\/scout#may-h"[^>]*class="ap-every"[^>]*>Admin in every repository<\/a>/,
    );
    assert.match(
      theirs,
      /<a href="\/agents\/acceptance\/scout#may-h"[^>]*>scout<\/a>\s*has Admin in every repository, and 5 more have a role there\./,
    );
    assert.doesNotMatch(mine, /in every repository/);
    const orgMade = await post("/orgs/acceptance/settings/agents", {
      action: "create",
      login: "triage",
      name: "",
    });
    // Made, it goes to its page to be told what to do. No token is made for it.
    assert.equal(orgMade.status, 303);
    assert.match(
      orgMade.headers.get("location") ?? "",
      /^\/agents\/acceptance\/triage\?tab=sessions&start=1&made=/,
    );
    const orgRevoked = await post("/orgs/acceptance/settings/agents", {
      action: "revoke",
      login: "acceptance/scout",
    });
    assert.equal(orgRevoked.status, 303);
    assert.match(orgRevoked.headers.get("location") ?? "", /done=/);
    // A post naming another owner's agent acts on none of the viewer's.
    const crafted = await post("/settings/agents", {
      action: "revoke",
      login: "acceptance/builder-1",
    });
    assert.equal(crafted.status, 303);
    assert.match(crafted.headers.get("location") ?? "", /failed=/);
    const made = await post("/settings/agents", {
      action: "create",
      login: "deployer",
      name: "",
    });
    assert.equal(made.status, 303);
    assert.match(
      made.headers.get("location") ?? "",
      /^\/agents\/ada\/deployer\?tab=sessions&start=1&made=/,
    );
    // Made for a computer just added, its start form has that computer chosen.
    assert.match(
      await get("/settings/agents?new=1&on=r2"),
      /<input type="hidden" name="on" value="r2"/,
    );
    const madeFor = await post("/settings/agents", {
      action: "create",
      login: "deployer",
      name: "",
      on: "r2",
    });
    assert.match(
      madeFor.headers.get("location") ?? "",
      /&made=1&nowhere=1&on=r2$/,
    );
    // Its role in each repository named (githost#557): Write unless they chose less, and nothing the form doesn't
    // offer. A refused form keeps it, with the choice open to see.
    assert.match(
      await get("/settings/agents?new=1"),
      /<details class="na-role"(?![^>]* open)[^>]*>\s*<summary[^>]*>Its role in each<[\s\S]*?>Write<[\s\S]*?workflow files and hooks included[\s\S]*?value="write" checked[\s\S]*?value="triage"(?! checked)[\s\S]*?value="read"(?! checked)/,
    );
    const asked = async (more: Record<string, string>) =>
      (
        await post("/settings/agents", {
          action: "create",
          login: "says-role",
          name: "",
          repo: "acceptance/atlas",
          ...more,
        })
      ).text();
    assert.match(await asked({ gives: "write" }), /asked for write in \[\d+\]/);
    const less = await asked({ gives: "read" });
    assert.match(less, /asked for read in \[\d+\]/);
    assert.match(
      less,
      /<details class="na-role"[^>]* open[^>]*>[\s\S]*?>Read<[\s\S]*?value="read" checked/,
    );
    for (const gives of ["admin", ""]) {
      const refused = await asked({ gives });
      assert.match(refused, /Choose its role there: Write, Triage or Read\./);
      assert.doesNotMatch(refused, /asked for/);
    }
    // A name in use is the form's error, as auth refuses it.
    const taken = await post("/settings/agents", {
      action: "create",
      login: "taken",
      name: "",
    });
    assert.equal(taken.status, 200);
    assert.match(await taken.text(), /The agent wasn(&#39;|')t created: /);
    const revoked = await post("/settings/agents", {
      action: "revoke",
      login: "ada/builder-1",
    });
    assert.equal(revoked.status, 303);
    assert.match(
      revoked.headers.get("location") ?? "",
      /done=ada%2Fbuilder-1\+is\+revoked/,
    );
    // Restoring shows its new token once, in this response, never in a URL.
    const restored = await post("/settings/agents", {
      action: "restore",
      login: "ada/old-bot",
    });
    assert.equal(restored.status, 200);
    assert.match(await restored.text(), /ghp_shownonce/);
  });

  void test("agents whose tokens end are carried on together, those to know first unticked; a paused one from its page", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: readonly (readonly string[])[]) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form.map(([k = "", v = ""]) => [k, v])),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const page = pathsAsText(await get("/settings/tokens/ending"));
    // One group for each day they end on: yesterday's, paused, then the rest.
    assert.match(page, /x-sync(?:'|&#39;)s token ended on/);
    assert.match(page, /The tokens of 11 agents end on/);
    const row = (login: string): string => {
      const of = page.split("<li").find((x) => x.includes(login));
      assert.ok(of !== undefined, login);
      return of;
    };
    const box = (login: string): string =>
      /<input type="checkbox"[^>]*>/.exec(row(login))?.[0] ?? "";
    for (const login of ["ada/builder-1", "acceptance/scout", "ada/x-sync"])
      assert.match(box(login), /checked/, login);
    // Made with a token since replaced, and never used: for her to know, and to tick.
    assert.doesNotMatch(box("ada/y-sync"), /checked|disabled/);
    assert.match(
      row("ada/y-sync"),
      /Made with a token or app you(&#39;|')ve since replaced or ended\. Tick it only if you know it/,
    );
    assert.doesNotMatch(box("acceptance/relay"), /checked|disabled/);
    assert.match(
      row("acceptance/relay"),
      /Given its token with another owner(&#39;|')s, since replaced or revoked\. Tick it only if you know it/,
    );
    // Those to think about, and three of the seven that start ticked; the rest folded, still sent.
    const fold = page.slice(page.indexOf("4 more, all ticked"));
    assert.equal(
      (fold.match(/<input type="checkbox"[^>]*checked/g) ?? []).length,
      4,
    );
    assert.ok(page.indexOf("ada/y-sync") < page.indexOf("ada/builder-1"));
    assert.doesNotMatch(box("ada/z-sync"), /checked|disabled/);
    assert.match(row("ada/z-sync"), /Never used\. Tick it only if you know it/);
    // Another organization's: only its owner can, said before she presses.
    assert.match(box("elsewhere/bot"), /disabled/);
    assert.match(row("elsewhere/bot"), /An owner of elsewhere can keep it/);
    const ends = /name="ends" value="(\d+)"/g;
    const last = [...page.matchAll(ends)].at(-1)?.[1] ?? "";
    const done = await post("/settings/tokens/ending", [
      ["ends", last],
      ["agent", "1"],
      ["agent", "2"],
    ]);
    assert.equal(done.status, 303);
    assert.match(
      new URL(done.headers.get("location") ?? "", base).searchParams.get(
        "done",
      ) ?? "",
      /^2 agents go on until \w+ \d+, with the tokens they have\.$/,
    );
    const none = await post("/settings/tokens/ending", [["ends", last]]);
    assert.match(none.headers.get("location") ?? "", /failed=Tick/);

    const paused = await get("/agents/ada/x-sync");
    assert.match(paused, /Paused\.<\/strong>[\s\S]*?Its token ended on/);
    assert.match(paused, /Keep it going until/);
    // Its goal with the brief withheld: who reads the brief is said, never an empty space.
    assert.match(
      paused,
      /class="goal-sentence"[^>]*>Sync keeps up with every push</,
    );
    assert.match(paused, /Only x-sync and those above it can read its brief\./);
    assert.doesNotMatch(paused, /class="goal-body/);
    const on = await post("/agents/ada/x-sync", [["action", "carry"]]);
    assert.match(
      new URL(on.headers.get("location") ?? "", base).searchParams.get(
        "done",
      ) ?? "",
      /^ada\/x-sync goes on until \w+ \d+, with the token it has\.$/,
    );
    // One whose token works isn't paused.
    assert.doesNotMatch(await get("/agents/ada/builder-1"), /Paused\./);
  });

  void test("the tokens page reads and writes auth's tokens, an owned agent's too, and shows a new one once", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = (path: string) =>
      fetch(`${base}${path}`, { headers: { cookie } });
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const mine = await (await get("/settings/tokens")).text();
    assert.match(mine, /laptop/);
    // A fine-grained token's repositories, named through the directory.
    assert.match(mine, /acceptance\/atlas/);
    // An ended token stays listed, marked.
    assert.match(mine, /old-laptop/);
    // Revoked, as old main wrote the state, and when: its expiry no longer means anything.
    assert.match(
      mine,
      /old-laptop<\/span> <span[^>]*>Full access<\/span> <span[^>]*>Revoked</,
    );
    assert.match(
      mine,
      /old-laptop[\s\S]{0,1500}?Revoked<\/dt>[\s\S]{0,500}?Last used<\/dt><dd[^>]*>Never/,
    );
    const oldLaptop = mine.slice(mine.indexOf("old-laptop<"));
    assert.doesNotMatch(
      oldLaptop.slice(0, oldLaptop.indexOf("</li>")),
      /Expires/,
    );
    assert.doesNotMatch(mine, /No expiration/);
    // Every token ends on a date; in its last two weeks the row warns, and says how to replace it.
    assert.match(
      mine,
      /Expires<\/dt>[\s\S]{0,300}?<time[^>]*>in\u00a06\u00a0days<\/time>/,
    );
    assert.match(mine, /generate its replacement first/);
    // An agent's say who made each, since whoever did may hold it still; her own don't.
    assert.match(
      await (await get("/settings/tokens?for=ada/builder-1")).text(),
      /deploy[\s\S]*?Made by<\/dt><dd[^>]*>you<\/dd>/,
    );
    assert.doesNotMatch(mine, /Made by/);
    // The org's agent: ada owns the org, so auth lets her manage its tokens.
    assert.match(
      await (await get("/settings/tokens?for=acceptance/scout")).text(),
      /scout-ci[\s\S]*?Made by<\/dt><dd[^>]*>an account that(?:'|&#39;)s gone<\/dd>/,
    );
    // An agent nobody has: the page isn't found.
    assert.equal(
      (await get("/settings/tokens?for=acceptance/nobody")).status,
      404,
    );
    // A private repository she can't see is refused exactly as a missing one.
    const hidden = await post("/settings/tokens", {
      action: "create",
      name: "peek",
      repositories: "selected",
      repos: "hopper/diary",
      expires: "30",
      "perm-contents": "read",
    });
    assert.match(await hidden.text(), /No repository named hopper\/diary\./);
    // Those she can't open, deleted or no longer hers to read, are counted, and never named.
    assert.match(
      mine,
      /acceptance\/atlas, 2 repositories you can(?:'|&#39;)t open/,
    );
    assert.doesNotMatch(mine, /diary/);
    const made = await post("/settings/tokens", {
      action: "create",
      name: "deploy",
      "perm-contents": "write",
      repositories: "selected",
      repos: "acceptance/atlas",
      expires: "30",
    });
    assert.equal(made.status, 200);
    assert.match(await made.text(), /ghp_tokenonce/);
    // Full access is a choice of its own, a person's only: it says what it can do, and its token is
    // shown once. An agent's tokens don't offer it, whatever the form sends.
    const form = await (await get("/settings/tokens?new=1")).text();
    assert.match(form, /name="access" value="fine-grained" checked/);
    assert.match(form, /name="access" value="full"(?! checked)/);
    assert.match(
      form,
      /Everything you can do, including managing organizations and agents/,
    );
    const full = await post("/settings/tokens", {
      action: "create",
      name: "record",
      access: "full",
      expires: "7",
    });
    assert.equal(full.status, 200);
    assert.match(full.headers.get("cache-control") ?? "", /no-store/);
    assert.match(await full.text(), /It has full access[\s\S]*ghp_fullonce/);
    assert.doesNotMatch(
      await (await get("/settings/tokens?for=ada/builder-1&new=1")).text(),
      /name="access"/,
    );
    const agents = await post("/settings/tokens?for=ada/builder-1", {
      action: "create",
      name: "record",
      access: "full",
      expires: "7",
    });
    assert.match(await agents.text(), /Choose at least one permission/);
    // Another site's form, posted with her cookie, makes nothing.
    const crossed = await fetch(`${base}/settings/tokens`, {
      method: "POST",
      body: new URLSearchParams({
        action: "create",
        name: "stolen",
        access: "full",
        expires: "7",
      }),
      headers: {
        cookie,
        origin: "https://elsewhere.example",
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(crossed.status, 403);
    assert.doesNotMatch(await crossed.text(), /ghp_/);
    // The list tells a full-access token from a fine-grained one.
    assert.match(mine, /Full access<\/span>/);
    // A repository that isn't there is the form's error, before auth is asked.
    const missing = await post("/settings/tokens", {
      action: "create",
      name: "deploy",
      "perm-contents": "read",
      repositories: "selected",
      repos: "acceptance/nowhere",
      expires: "30",
    });
    assert.match(
      await missing.text(),
      /No repository named acceptance\/nowhere/,
    );
    // Each live token can be changed in place, and a fine-grained one renewed; an ended one, neither.
    assert.match(mine, /aria-label="Change ci"/);
    assert.match(mine, /aria-label="Renew ci"/);
    assert.doesNotMatch(mine, /aria-label="Renew laptop"/);
    assert.doesNotMatch(mine, /aria-label="Change old-laptop"/);
    // Change… opens its form filled in, its end only sooner: ci ends in 6 days, so no choice is sooner.
    const changing = await (await get("/settings/tokens?change=t2")).text();
    const changeForm =
      changing.split('id="change-h"')[1]?.split("</section>")[0] ?? "";
    assert.match(changeForm, /value="ci"/);
    assert.match(
      changeForm,
      /id="change-perm-contents"[\s\S]*?<option value="read" selected/,
    );
    assert.doesNotMatch(changeForm, />In 7 days</);
    assert.match(changeForm, />Renew<\/a> gives the token a new value/);
    // Only what changed is sent: permissions here, not its repositories, which the page can't name whole.
    const sent = await post("/settings/tokens", {
      action: "change",
      id: "t2",
      name: "ci",
      "was-name": "ci",
      expires: "keep",
      reach: "1",
      repositories: "selected",
      repos: "acceptance/atlas",
      "was-scope": "selected",
      "was-repos": "acceptance/atlas",
      "perm-contents": "write",
      "was-perm-contents": "read",
    });
    assert.equal(sent.status, 303);
    assert.match(
      new URL(sent.headers.get("location") ?? "", base).searchParams.get(
        "done",
      ) ?? "",
      /^“sent permissions” is changed\. It keeps its value/,
    );
    // A full-access token changes only its name and end.
    const fullForm = await (await get("/settings/tokens?change=t1")).text();
    assert.doesNotMatch(
      fullForm.split('id="change-h"')[1]?.split("</section>")[0] ?? "",
      /Permissions|Repository access/,
    );
    // Renew… asks for the new end, and the new value is shown once.
    const renewAsk = await (
      await get("/settings/tokens?confirm=renew&id=t2")
    ).text();
    assert.match(renewAsk, /Renew “ci”\?/);
    assert.match(renewAsk, /stops working at once/);
    const renewed = await post("/settings/tokens", {
      action: "renew",
      id: "t2",
      expires: "30",
    });
    assert.equal(renewed.status, 200);
    const renewedText = await renewed.text();
    // Named by how the end was asked for: a length, which auth cuts to its giver's end.
    assert.match(renewedText, /Token “renewed in” renewed\./);
    assert.match(renewedText, /ghp_renewedonce/);
    // 30 days asked, five given: it says so.
    assert.match(renewedText, /It ends sooner than you chose, on /);
    // A token that manages an organization's agents, with no end, is read back whole before it's made.
    assert.match(form, /value="never"[^>]*>No expiration</);
    assert.match(
      form,
      /<option value="acceptance"[^>]*>Write, for acceptance</,
    );
    const enroll = {
      action: "create",
      name: "enroll-hosts",
      access: "fine-grained",
      "perm-contents": "write",
      "perm-metadata": "read",
      repositories: "selected",
      repos: "acceptance/atlas",
      org: "acceptance",
      expires: "never",
    };
    const check = await (await post("/settings/tokens", enroll)).text();
    assert.doesNotMatch(check, /ghp_/);
    const shown = (
      check.split('id="check-h"')[1]?.split("</section>")[0] ?? ""
    ).replace(/<[^>]+>/g, " ");
    assert.match(
      shown,
      /acceptance[\s\S]*acceptance\/atlas[\s\S]*Contents: write[\s\S]*Metadata: read[\s\S]*Never\./,
    );
    // Change goes back to the form with everything as it was.
    const back = await (
      await post("/settings/tokens", { ...enroll, action: "edit" })
    ).text();
    assert.match(back, /value="enroll-hosts"/);
    assert.match(back, /value="never" selected/);
    assert.match(back, /<option value="acceptance" selected/);
    assert.match(back, /acceptance\/atlas<\/textarea>/);
    const enrolled = await post("/settings/tokens", {
      ...enroll,
      checked: "1",
    });
    assert.match(await enrolled.text(), /ghp_tokenonce/);
    // An organization she doesn't own, and a full-access token with no end, are the form's errors.
    assert.match(
      await (
        await post("/settings/tokens", { ...enroll, org: "elsewhere" })
      ).text(),
      /own an organization named elsewhere/,
    );
    assert.match(
      await (
        await post("/settings/tokens", {
          ...enroll,
          access: "full",
        })
      ).text(),
      /A full-access token always ends/,
    );
    // The list says which organization's agents it manages. Revoking it counts the agents it made
    // that still work, leaves them by default, and says what else to look at if it leaked.
    assert.match(mine, /Can write<\/dt><dd[^>]*>[^<]*Agents of acceptance/);
    assert.match(mine, /Expires<\/dt><dd[^>]*>Never/);
    const asks = await (
      await get("/settings/tokens?confirm=revoke&id=t3")
    ).text();
    assert.match(
      asks,
      /It made, or gave access to, 1 agent that(?:'|&#39;)s still working/,
    );
    assert.match(asks, /name="agents" value="keep" checked/);
    assert.match(
      asks,
      /your agents, your computers and the people given access[\s\S]*href="\/docs\/using\/access#if-a-token-leaks"/,
    );
    const choose = await post("/settings/tokens", {
      action: "revoke",
      id: "t3",
      agents: "choose",
    });
    assert.match(choose.headers.get("location") ?? "", /agents=t3/);
    const theirs = pathsAsText(
      await (await get("/settings/tokens?agents=t3")).text(),
    );
    const rows = theirs.split('id="agents-h"')[1]?.split("</section>")[0] ?? "";
    assert.match(rows, /acceptance\/scout/);
    assert.match(rows, /type="checkbox"[^>]* disabled/);
    assert.doesNotMatch(rows, / checked/);
    const none = await post("/settings/tokens", {
      action: "revoke-agents",
      id: "t3",
    });
    assert.match(none.headers.get("location") ?? "", /failed=Choose/);
    const gone = await post("/settings/tokens", {
      action: "revoke-agents",
      id: "t3",
      agent: String(2 ** 40 + 2),
    });
    assert.match(
      gone.headers.get("location") ?? "",
      /done=1\+agent\+is\+revoked/,
    );
    const revoked = await post("/settings/tokens", {
      action: "revoke",
      id: "t2",
    });
    assert.equal(revoked.status, 303);
    assert.match(
      revoked.headers.get("location") ?? "",
      /done=The\+token\+is\+revoked/,
    );
  });

  void test("Blocked users, a person's and an organization's: whom it blocks, blocking by login, and why one is refused (githost#363)", async () => {
    const cookie = `githost_session=${SESSION}`;
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const went = (r: Response): string => {
      assert.equal(r.status, 303);
      return decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    };
    for (const here of [
      "/settings/blocked_users",
      "/orgs/acceptance/settings/blocked_users",
    ]) {
      const page = await get(here);
      // In the side navigation, and the list: hopper, with Unblock.
      assert.match(page, new RegExp(`href="${here}" aria-current="page"`));
      assert.match(page, /href="\/hopper"/);
      assert.match(page, /Unblock<span class="sr-only"> hopper</);
      // What a block does, said before anyone blocks.
      assert.match(page, /can still read what they could/);
      assert.match(
        page,
        /Roles their agents hold do nothing while the block lasts/,
      );
      assert.match(
        went(
          await post(here, { action: "unblock", id: "103", login: "hopper" }),
        ),
        /done=Unblocked hopper\./,
      );
      assert.match(
        went(await post(here, { action: "block", login: "@ada/builder-1" })),
        /done=Blocked ada\/builder-1\./,
      );
      // Refused: answered in place, with why and what was typed still in the form.
      const refused = async (login: string): Promise<string> => {
        const r = await post(here, { action: "block", login });
        assert.equal(r.status, 422);
        const text = await r.text();
        assert.match(text, /Not done\./);
        assert.match(
          text,
          new RegExp(`<input id="bl-login"[^>]*value="${login}"`),
        );
        return text;
      };
      assert.match(
        await refused("acceptance"),
        /acceptance is an organization: block the people in it\./,
      );
      assert.match(
        await refused("nobody-here"),
        /There(?:'|&#39;)s nobody called nobody-here\./,
      );
      // A link from a comment or a profile fills the login in; somebody blocked already is said to be.
      assert.match(
        await get(`${here}?login=grace`),
        /<input id="bl-login"[^>]*value="grace"/,
      );
      const again = await get(`${here}?login=Hopper`);
      assert.match(again, /hopper is blocked already\./);
      assert.doesNotMatch(again, /<input id="bl-login"[^>]*value="Hopper"/);
    }
    // Someone with a standing there: by name, with a way to where it's taken away.
    const member = await (
      await post("/orgs/acceptance/settings/blocked_users", {
        action: "block",
        login: "grace",
      })
    ).text();
    assert.match(member, /grace is a member of acceptance\. Remove them first/);
    assert.match(member, /<a href="\/orgs\/acceptance\/people">/);
    assert.match(
      await get("/orgs/acceptance/settings/blocked_users"),
      /A member of acceptance, or someone with a role on one of its repositories, has to lose that first/,
    );
    // From a person's profile; never about the viewer, nor their own agent (test/block-from.test.ts).
    const issue = await get("/acceptance/atlas/issues/5");
    assert.doesNotMatch(issue, />Block ada/);
    assert.match(
      await get("/grace"),
      /href="\/settings\/blocked_users\?login=grace#bl-new-h"[^>]*>Block grace…</,
    );
    assert.doesNotMatch(await get("/ada"), />Block ada…</);
  });

  void test("an org's People, Teams and Member privileges read and change its Tenant: base permissions, members, invitations, teams", async () => {
    const cookie = `githost_session=${SESSION}`;
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const done = async (r: Response, re: RegExp) => {
      assert.equal(r.status, 303);
      assert.match(
        decodeURIComponent(
          (r.headers.get("location") ?? "").replaceAll("+", " "),
        ),
        re,
      );
    };
    // Member privileges: the base permissions the Tenant has, beside the org's other settings.
    const privileges = await get("/orgs/acceptance/settings/member-privileges");
    assert.match(privileges, /<option value="read" selected/);
    assert.match(
      privileges,
      /href="\/orgs\/acceptance\/settings\/member-privileges" aria-current="page"/,
    );
    assert.match(privileges, /href="\/orgs\/acceptance\/settings\/audit-log"/);
    // Agents get nothing from it, and the page leads to where an agent's access is changed.
    const agentsNote =
      /An agent has only what it's given itself, and never more than the person it acts for\.\s*<a href="\/docs\/using\/access#change-what-an-agent-can-reach"/;
    assert.match(privileges, /Agents get nothing from it, even as members/);
    assert.match(privileges, agentsNote);
    // Codespaces: who may use them on its private repositories, and who's chosen. ada, its owner, isn't, so
    // the page says she can't either and offers to add her; the list stays, not counted, under another choice.
    const C = "/orgs/acceptance/settings/codespaces";
    const chosen = await get(C);
    assert.match(chosen, /value="selected_members" checked/);
    assert.match(chosen, /href="\/grace"/);
    assert.match(chosen, /You aren(?:'|&#39;)t on the list/);
    await done(await post(C, { action: "add", login: "@ada" }), /ada may use/);
    assert.doesNotMatch(await get(C), /You aren(?:'|&#39;)t on the list/);
    await done(
      await post(C, { action: "add", login: "hopper" }),
      /That didn't work: Everyone chosen has to be/,
    );
    await done(
      await post(C, { action: "remove", id: "101" }),
      /They're off the list/,
    );
    await done(
      await post(C, { action: "who", who: "all_members" }),
      /Members may use codespaces/,
    );
    const kept = await get(C);
    assert.match(kept, /value="all_members" checked/);
    assert.match(kept, /1 person would be on it again/);
    assert.match(kept, /This list doesn(?:'|&#39;)t count now/);
    assert.doesNotMatch(kept, /value="remove"/);
    await done(
      await post(C, { action: "who", who: "everybody" }),
      /Choose who may use codespaces/,
    );
    await done(
      await post(C, { action: "who", who: "selected_members" }),
      /Only the people chosen/,
    );
    // With nobody on the list, the choice asks for the first person and saves nothing without (githost#1128).
    await done(
      await post(C, { action: "remove", id: "102" }),
      /They're off the list/,
    );
    await done(
      await post(C, { action: "who", who: "all_members" }),
      /Members may use codespaces/,
    );
    for (const [first, why] of [
      ["", /Name somebody, or nobody could use them/],
      ["hopper", /Everyone chosen has to be/],
    ] as const) {
      const r = await post(C, {
        action: "who",
        who: "selected_members",
        first,
      });
      assert.equal(r.status, 422);
      const page = await r.text();
      assert.match(page, why);
      assert.match(page, /Nothing is saved yet/);
      assert.match(page, /value="selected_members" checked/);
      assert.doesNotMatch(page, /Done\./);
      assert.match(await get(C), /value="all_members" checked/);
    }
    await done(
      await post(C, {
        action: "who",
        who: "selected_members",
        first: "@ada",
      }),
      /ada is on the list, and only people on it may use codespaces/,
    );
    // The codespaces on them: whose, where, and what an owner would look for. Stop asks first, and only what's up has it.
    assert.match(
      kept,
      /Access ended[\s\S]*?3(?:\s|&nbsp;|\u00a0)days ago[\s\S]*?It doesn(?:'|&#39;)t open for grace and its agents stop\. Given access again before [\s\S]*?, they(?:'|&#39;)ll find it as they left it/,
    );
    assert.match(
      kept,
      /Never pushed: 2 commits, and changes that aren(?:'|&#39;)t committed/,
    );
    assert.match(kept, /Nobody has looked for work that was never pushed/);
    assert.match(kept, /Given <code[^>]*>NPM_TOKEN<\/code>/);
    // Its size and last use, which tell an owner which to stop.
    assert.match(kept, /½-core<\/span>\s*<span[^>]*>Last used/);
    assert.match(
      kept,
      /1-core<\/span>\s*<span[^>]*>Last used[\s\S]*?2[01](?:\s|&nbsp;|\u00a0)days ago/,
    );
    assert.match(kept, /\?stop=1#stop-codespace/);
    assert.doesNotMatch(kept, /stop=3[23]/);
    assert.match(await get(`${C}?stop=1`), /Stop ada(?:'|&#39;)s codespace\?/);
    await done(
      await post(C, { action: "stop", id: "1", of: "101", who: "ada" }),
      /ada's codespace is stopping/,
    );
    await done(
      await post(C, { action: "stop", id: "1", of: "102", who: "ada" }),
      /That didn't work/,
    );
    // The audit log: everyone and every team by name, and only what moved, in words. ada reads it,
    // so what she did is what "You" did.
    const log = await get("/orgs/acceptance/settings/audit-log");
    for (const said of [
      "You took team core's Write on acceptance/atlas away",
      "hopper got Read on acceptance/atlas by accepting an invitation",
      "hopper accepted an invitation to acceptance/atlas",
      "feature/*",
      "You added the computer sams-laptop",
      "The computer sams-laptop was removed, from the computer itself",
    ])
      assert.ok(log.replaceAll("&#39;", "'").includes(said), said);
    assert.doesNotMatch(log, /refs\/heads\/feature|account \d+/);
    // One person's acts alone, by their login: whose is said, and the box holds it.
    const hoppers = await get("/orgs/acceptance/settings/audit-log?by=Hopper");
    assert.match(hoppers, /Only what <strong[^>]*>hopper<\/strong> changed in/);
    assert.match(hoppers, /hopper accepted an invitation to acceptance\/atlas/);
    assert.doesNotMatch(hoppers, /took team core/);
    assert.match(hoppers, /href="[^"]*\?by=Hopper&(?:amp;|#38;)?what=role"/);
    assert.match(hoppers, /href="[^"]*hopper\?tab=activity"/);
    // Asked for from one key's history, the way to everything they changed is there, their name not typed again (#1072).
    const ofKey = await get(
      "/orgs/acceptance/settings/audit-log?by=hopper&key=r12.3",
    );
    assert.match(
      ofKey,
      /href="\?by=hopper&(?:amp;|#38;)id=\d+"[^>]*>Show all hopper changed</,
    );
    assert.doesNotMatch(hoppers, /Show all hopper changed/);
    // Two agents had one name: whose changes these are is said, with the way to the other's.
    const twice = "/orgs/acceptance/settings/audit-log?by=acceptance/twice";
    const second = await get(twice);
    assert.match(second, /Another agent had this name, and was retired/);
    assert.match(
      second,
      /\?by=acceptance%2Ftwice&(?:amp;|#38;)id=1099511627850"/,
    );
    assert.match(second, /tab=activity/);
    const first = await get(twice + "&id=1099511627850");
    assert.match(
      first,
      /\?by=acceptance%2Ftwice&(?:amp;|#38;)id=1099511627851"/,
    );
    // The agent's page is the second's, so the first's pushes aren't there.
    assert.doesNotMatch(first, /tab=activity/);
    const nobodys = await get(
      "/orgs/acceptance/settings/audit-log?by=no-such-person",
    );
    assert.match(nobodys, /Nothing to show for no-such-person\./);
    assert.doesNotMatch(nobodys, /took team core/);
    await done(
      await post("/orgs/acceptance/settings/member-privileges", {
        role: "write",
      }),
      /Members now get Write/,
    );
    // Lowering it asks first, and changes nothing until it's confirmed (githost#1063): to nothing at all, the question
    // names who has nothing else; to less, it says who keeps more.
    const MP = "/orgs/acceptance/settings/member-privileges";
    await done(await post(MP, { role: "none" }), /confirm=base&role=none#base/);
    const lower = await get(`${MP}?confirm=base&role=none`);
    assert.match(
      lower,
      /Lower what every member gets from Read to No access\?/,
    );
    assert.match(
      lower,
      /Lose every repository that isn(?:'|&#39;)t public:<\/strong> grace and 2 more\./,
    );
    assert.match(
      lower,
      /<li[^>]*>hopper loses 2: atlas and tides\. hopper keeps charts\.<\/li>/,
    );
    assert.match(
      lower,
      /Agents:<\/strong>\s*none of theirs loses a repository\./,
    );
    assert.match(lower, /name="action" value="base-none"/);
    // The mock's base stays Read, and what isn't lower than it isn't asked about.
    assert.doesNotMatch(
      await get(`${MP}?confirm=base&role=write`),
      /Lower what every member gets/,
    );
    // An old question's button never gives more than what's there now.
    await done(
      await post(MP, { action: "base-write" }),
      /failed=Somebody has changed it since you were asked: it's Read now/,
    );
    await done(
      await post(MP, { action: "base-none" }),
      /Members now have no access by default/,
    );
    // Agents people bring (githost#648): on, with how many are there; turning it off asks first, saying how many
    // agents it ends, whose, and what stays; turning it back on doesn't ask.
    assert.match(
      privileges,
      /People who can write to a private or internal repository can bring their own agent there/,
    );
    assert.match(privileges, /3 agents are there now\./);
    assert.match(
      privileges,
      /href="\/orgs\/acceptance\/settings\/member-privileges\?confirm=writers-no#writers-no"/,
    );
    const turningOff = (
      await get(
        "/orgs/acceptance/settings/member-privileges?confirm=writers-no",
      )
    ).replaceAll("&#39;", "'");
    assert.match(
      turningOff,
      /Stop people bringing their own agents to acceptance's private and internal repositories\?/,
    );
    assert.match(
      turningOff,
      /1 person has brought 3 agents to its private and internal repositories\. Turning this off removes their roles there now/,
    );
    // Few enough to name: each agent, and who brought it.
    assert.match(
      turningOff,
      /Removed:<\/strong> the roles of ada\/builder-1, ada\/ledger-bot and ada\/x-sync \(brought by ada\)/,
    );
    assert.match(turningOff, /roles an administrator gave agents/);
    assert.match(turningOff, /Stop it, and remove 3 agents' roles/);
    await done(
      await post("/orgs/acceptance/settings/member-privileges", {
        action: "writers-no",
      }),
      /People can't bring their own agents to acceptance's private or internal repositories now\. Those already brought have lost their roles there\./,
    );
    await done(
      await post("/orgs/acceptance/settings/member-privileges", {
        action: "writers-yes",
      }),
      /can bring their own agents there again/,
    );
    // People: its members, hopper's invitation; ada is the only owner, so she isn't offered a way to step down.
    const people = await get("/orgs/acceptance/people");
    assert.match(people, /acceptance\/scout/);
    assert.match(people, /hopper/);
    assert.match(people, /The only owner/);
    // Owners are people: grace (a member) is offered Make owner, the agent scout isn't.
    assert.match(people, /Make owner<span class="sr-only"[^>]*>: grace</);
    assert.doesNotMatch(
      people,
      /Make owner<span class="sr-only"[^>]*>: acceptance\/scout</,
    );
    const P = "/orgs/acceptance/people";
    // Taking anyone off says what goes: their roles, the agents' below them, and the repositories a person may keep.
    const removing = async (login: string) =>
      get(`${P}?${new URLSearchParams({ confirm: "remove-member", login })}`);
    assert.match(
      await removing("grace"),
      /They lose every role they have here, and so does the agent they made\. acceptance(?:'|&#39;)s agents that grace made will stop until an owner takes the agents over\. That owner gets the agents(?:'|&#39;) files, and can ask the agents what grace told them\.[\s\S]*name="keep"[^>]*> Keep the 3 repositories they were given directly: acceptance\/atlas, acceptance\/site and 1 more/,
    );
    assert.match(
      await removing("acceptance/scout"),
      /Remove acceptance\/scout from acceptance\?[\s\S]*It loses every role it has here, and so do the 3 agents it made\. You can give roles back by hand\./,
    );
    // And the saved keys they gave, by repository, each to untick; what's unticked goes before they do (githost#422).
    const use = `7.2.${String(2 ** 40 + 1)}`;
    const keys = await removing("grace");
    assert.match(
      keys,
      new RegExp(`name="stays" value="${use}"[\\s\\S]*?Used by ada/builder-1`),
    );
    assert.match(keys, /href="\/acceptance\/atlas\/settings\/keys\/2"/);
    const refusedTake = await post(P, {
      action: "remove-member",
      login: "grace",
      shown: "7.9.5",
    });
    assert.doesNotMatch(
      refusedTake.headers.get("location") ?? "",
      /no(?:\+| |%20)longer/,
    );
    await done(
      await post(P, { action: "member", login: "grace", role: "owner" }),
      /grace is an owner/,
    );
    await done(
      await post(P, { action: "member", login: "hopper", role: "member" }),
      /hopper is invited/,
    );
    const gone = await post(P, { action: "remove-member", login: "grace" });
    await done(
      gone,
      /grace is no longer a member.*grace, and any agents grace owns, have lost every role they had here\. acceptance's agents that grace made will stop until an owner takes the agents over\./,
    );
    // The owner who removed her is the one who can take those over, so the page leads to them.
    const led = await fetch(`${base}${gone.headers.get("location") ?? ""}`, {
      headers: {
        cookie: [
          cookie,
          ...gone.headers.getSetCookie().map((c) => c.split(";")[0] ?? ""),
        ].join("; "),
      },
    });
    assert.match(
      await led.text(),
      /takes the agents over\.\s*<a [^>]*href="\/agents\/stopped\?org=acceptance"[^>]*>See the stopped agents<\/a>/,
    );
    await done(
      await post(P, { action: "cancel-invite", id: "7", login: "hopper" }),
      /invitation is canceled/,
    );
    // Someone the directory doesn't know is refused in words.
    await done(
      await post(P, { action: "member", login: "nobody", role: "member" }),
      /there's no user or agent nobody/,
    );
    // An agent joins at once, and is never an owner: the Tenant's words say so.
    await done(
      await post(P, {
        action: "member",
        login: "ada/builder-1",
        role: "member",
      }),
      /builder-1 is a member of acceptance/,
    );
    await done(
      await post(P, {
        action: "member",
        login: "ada/builder-1",
        role: "owner",
      }),
      /Only a person can own an organization/,
    );
    // Teams: each leads to its page; an owner makes one there and lands on it.
    const teams = await get("/orgs/acceptance/teams");
    assert.match(teams, /href="\/orgs\/acceptance\/teams\/core"/);
    const made = await post("/orgs/acceptance/teams", { name: "Triage" });
    assert.equal(made.status, 303);
    assert.match(
      made.headers.get("location") ?? "",
      /^\/orgs\/acceptance\/teams\/triage\?done=/,
    );
    // By its id, as somebody put on it is told, to its page: for a member, and nobody else learns there's one.
    const byId = (id: string, headers: Record<string, string>) =>
      fetch(`${base}/orgs/acceptance/teams/id/${id}`, {
        headers,
        redirect: "manual",
      });
    const signedIn = { cookie: `githost_session=${SESSION}` };
    const byTeamId = await byId("1", signedIn);
    assert.equal(byTeamId.status, 302);
    assert.equal(
      byTeamId.headers.get("location"),
      "/orgs/acceptance/teams/core",
    );
    assert.equal((await byId("99", signedIn)).status, 404);
    assert.equal((await byId("core", signedIn)).status, 404);
    // Signed out, a team there is and one there isn't answer alike: sign in first.
    for (const id of ["1", "99"]) {
      const out = await byId(id, {});
      assert.equal(out.status, 303);
      assert.match(out.headers.get("location") ?? "", /^\/signin\?next=/);
      assert.doesNotMatch(out.headers.get("location") ?? "", /core/);
    }
    // A team's page: its members, and an owner's ways to change it.
    const core = await get("/orgs/acceptance/teams/core");
    assert.match(core, /Core/);
    assert.match(core, /Add to team/);
    assert.match(core, /gets no access from it/);
    assert.match(core, /agents on it don't/);
    assert.match(core, agentsNote);
    // Its repositories, each with the team's role there.
    assert.match(core, /acceptance\/atlas<\/a>/);
    assert.match(core, /Write/);
    const T = "/orgs/acceptance/teams/core";
    await done(
      await post(T, { action: "team-member", login: "grace" }),
      /grace joined Core/,
    );
    // Each member's role on the team, and the way to change it.
    assert.match(core, />Maintainer</);
    assert.match(core, /Make member/);
    assert.match(core, /Make maintainer/);
    await done(
      await post(T, {
        action: "team-role",
        login: "grace",
        role: "maintainer",
      }),
      /grace now maintains Core/,
    );
    const renamed = await post(T, { action: "rename-team", name: "Core Team" });
    assert.equal(renamed.status, 303);
    assert.match(
      renamed.headers.get("location") ?? "",
      /^\/orgs\/acceptance\/teams\/core-team\?done=/,
    );
    await done(
      await post(T, { action: "team-repo", repo: "atlas", permission: "push" }),
      /Core now has Write on acceptance\/atlas/,
    );
    // An owner takes a repository from the team on its page, after saying so.
    assert.match(core, /aria-label="Remove atlas from Core"/);
    const asking = await get(`${T}?confirm=remove-team-repo&repo=atlas`);
    assert.match(asking, /Remove acceptance\/atlas from Core\?/);
    assert.match(asking, /loses the Write role the team gave them there/);
    await done(
      await post(T, { action: "remove-team-repo", repo: "atlas" }),
      /Core no longer has acceptance\/atlas/,
    );
    const deleted = await post(T, { action: "delete-team" });
    assert.equal(deleted.status, 303);
    assert.match(
      decodeURIComponent(deleted.headers.get("location") ?? "").replaceAll(
        "+",
        " ",
      ),
      /^\/orgs\/acceptance\/teams\?done=Team Core deleted/,
    );
    // A team the org doesn't have is no page.
    assert.equal(
      (
        await fetch(`${base}/orgs/acceptance/teams/nope`, {
          headers: { cookie },
        })
      ).status,
      404,
    );
  });

  void test("billing reads auth's plan and subscription, and sends the browser to Stripe", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    // ada's own: Free, past 80% of CI minutes, Team to buy; Settings lists Billing.
    const mine = await get("/settings/billing");
    assert.match(mine, /Free plan/);
    assert.match(mine, /85%/);
    assert.match(mine, /Team/);
    assert.match(mine, /href="\/settings\/billing"/);
    // The month's machines: a workflow by its name, linked to its runs, beside the agents; one whose repository
    // is gone by its file; and what the limit doesn't hold said at the limit (githost#919).
    assert.match(
      mine,
      /href="\/ada\/notes\/actions\?workflow=publish\.yml"[^>]*>Publish the notes<\/a>[\s\S]*?publish\.yml in ada\/notes · 312 jobs, 41 hours/,
    );
    assert.match(mine, /in a repository that(?:'|&#39;)s gone · 1 job, 4 min/);
    assert.match(mine, /a month can pass its limit by what those jobs use/);
    const checkout = await post("/settings/billing", {
      action: "billing-checkout",
      plan: "team",
    });
    assert.equal(checkout.status, 303);
    assert.equal(
      checkout.headers.get("location"),
      "https://checkout.stripe.test/c/1",
    );
    // No subscription yet: the portal refuses in words.
    const portal = await post("/settings/billing", {
      action: "billing-portal",
    });
    assert.match(
      decodeURIComponent(
        (portal.headers.get("location") ?? "").replaceAll("+", " "),
      ),
      /failed=That didn't work: no billing account yet/,
    );
    // Others' private forks of what's private there go too.
    assert.match(
      await get("/orgs/acceptance/settings?confirm=delete"),
      /<strong>Goes with it:<\/strong> other people's private forks of its private repositories\./,
    );
    // What its agents hadn't pushed isn't lost at once: it's in their folders, which go with the rest (githost#555).
    const goes = await get("/orgs/acceptance/settings?confirm=delete");
    assert.match(
      goes,
      /Its 1 working agent stops now, and what it hasn(?:'|&#39;)t pushed is only in its folder, where it ran\./,
    );
    assert.match(
      goes,
      /messages and transcripts, and their folders on githost(?:'|&#39;)s machines;/,
    );
    // And each of its computers, which a restore doesn't add back.
    assert.match(
      await get("/orgs/acceptance/settings?confirm=delete"),
      /<strong>Disconnected now:<\/strong> [\s\S]*?adds it again\./,
    );
    // Before it's deleted, its owner reads what becomes of what it pays for (githost#862).
    assert.match(
      await get("/orgs/acceptance/settings?confirm=delete"),
      /<strong>What it pays for:<\/strong> The Team plan isn(?:'|&#39;)t renewed, so you don(?:'|&#39;)t pay for another period\. If you restore the organization before (?:December 31, 2026|January 1, 2027), it has the plan until then\./,
    );
    // The org's: Team, subscribed, on its own Billing and plans page; a checkout says so in words.
    const org = await get("/orgs/acceptance/settings/billing");
    assert.match(org, /Team plan/);
    // Its description is its Account's bio: set in General by its owners, shown on its page.
    assert.match(
      await get("/orgs/acceptance/settings"),
      /id="org-description"[^>]*value="Where the acceptance tests live\."/,
    );
    assert.match(
      await get("/acceptance"),
      /<p class="profile-bio"[^>]*>Where the acceptance tests live\.<\/p>/,
    );
    const described = await post("/orgs/acceptance/settings", {
      description: "Tests.",
    });
    assert.equal(described.status, 303);
    assert.match(described.headers.get("location") ?? "", /done=/);
    // Another owner changed it since this form opened: both, and nothing saved until one is chosen.
    // It may be chosen empty, as it may be saved empty.
    const clashed = await post("/orgs/acceptance/settings", {
      description: "Tests.",
      description_was: "What it was before.",
    });
    const clashedPage = await clashed.text();
    assert.equal(clashed.status, 409);
    assert.match(clashedPage, /Edit organization description/);
    assert.match(
      clashedPage,
      /id="conflict-description"(?![^>]*required)[^>]*value="Tests\."/,
    );
    assert.match(
      clashedPage,
      /name="description_was" value="Where the acceptance tests live\."/,
    );
    // The same for what an agent is for: whoever is above it may change it, and so may the agent.
    const bio = await post("/agents/ada/ledger-bot", {
      action: "bio",
      bio: "Counts the pennies.",
      bio_was: "What it was before.",
    });
    const bioPage = await bio.text();
    assert.equal(bio.status, 409);
    assert.match(
      bioPage,
      /The description of ledger-bot changed while you were editing it\./,
    );
    assert.match(bioPage, /id="conflict-bio"[^>]*value="Counts the pennies\."/);
    assert.match(bioPage, /name="bio_was" value="Keeps the books balanced\."/);
    assert.equal(
      (
        await post("/agents/ada/ledger-bot", {
          action: "bio",
          bio: "Counts the pennies.",
          bio_was: "Keeps the books balanced.",
        })
      ).status,
      303,
    );
    // auth's period end is Stripe's, in seconds.
    // In the reader's zone (America/Chicago here, Miniflare's guess): Jan 1, 2027 00:00 UTC is the
    // evening before.
    assert.match(org, /It renews on <time[^>]*>December 31, 2026<\/time>/);
    // General is about the org, not its plan.
    assert.doesNotMatch(await get("/orgs/acceptance/settings"), /Team plan/);
    const orgCheckout = await post("/orgs/acceptance/settings/billing", {
      action: "billing-checkout",
      plan: "team",
    });
    assert.equal(orgCheckout.status, 303);
    assert.match(
      decodeURIComponent(
        (orgCheckout.headers.get("location") ?? "").replaceAll("+", " "),
      ),
      /failed=That didn't work: already subscribed/,
    );
    // The portal is where its plan changes.
    const orgPortal = await post("/orgs/acceptance/settings/billing", {
      action: "billing-portal",
    });
    assert.equal(
      orgPortal.headers.get("location"),
      "https://billing.stripe.test/p/1",
    );
  });

  void test("a new repository is RepoService's create: owners, a name taken, a name held", async () => {
    const cookie = `githost_session=${SESSION}`;
    const page = await (
      await fetch(`${base}/new`, { headers: { cookie } })
    ).text();
    // ada and the org she owns.
    assert.match(page, /<option value="ada"/);
    assert.match(page, /<option value="acceptance"/);
    const post = (form: Record<string, string>) =>
      fetch(`${base}/new`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const made = await post({
      owner: "acceptance",
      name: "rover",
      visibility: "private",
    });
    assert.equal(made.status, 303);
    assert.equal(made.headers.get("location"), "/acceptance/rover");
    const taken = await (
      await post({ owner: "acceptance", name: "atlas", visibility: "private" })
    ).text();
    assert.match(
      taken,
      /acceptance\/atlas can(&#39;|')t be created: name already exists/,
    );
    const held = await (
      await post({ owner: "ada", name: "old", visibility: "public" })
    ).text();
    assert.match(
      held,
      /ada\/old was deleted, and its name is kept for 90 days[^<]*<a href="\/settings\/repositories"[^>]*>See deleted repositories<\/a>/,
    );
    // An owner she can't create for is refused before any call.
    const other = await (
      await post({ owner: "grace", name: "x", visibility: "private" })
    ).text();
    assert.match(other, /only for yourself or an organization you own/);
  });

  void test("a repository's People are its Tenant's, named from the directory, grouped by role", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/people`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    // Admin and Write, each by login; an agent for its owner; a direct grant's ref limit.
    assert.match(page, /Admin[\s\S]*ada[\s\S]*Write/);
    assert.match(page, /grace/);
    // ada's own agent, to ada, is its name alone (lib/format.ts ownerObvious).
    assert.match(page, />builder-1</);
    assert.doesNotMatch(
      page,
      />builder-1<[\s\S]{0,200}?\bfor\b[\s\S]{0,200}?>ada</,
    );
    assert.match(page, /acceptance\/scout|scout/);
    assert.match(page, /limited to/);
    assert.match(page, /via team/);
    // One that has retired is listed while its last session saves its work, and says so.
    assert.match(
      page,
      /data-login="ada\/old-scribe"[\s\S]*?retired, and keeps this role until its work is saved/,
    );
    // One that's revoked keeps its row, and says it can do nothing with it.
    assert.match(
      page,
      /data-login="ada\/old-bot"(?:(?!<\/li>)[\s\S])*?revoked, and can do nothing unless it's restored/,
    );
    // Each role its own group, in GitHub's order; the row doesn't repeat it at its side.
    const heads = [...page.matchAll(/id="people-(\w+)"/g)].map((m) => m[1]);
    assert.deepEqual(
      heads.filter((h) => h !== "none"),
      ["admin", "write", "read"],
    );
    assert.doesNotMatch(page, /pp-role/);
    // An agent's row says it's one, as the issue timeline does; a person's doesn't.
    const rowOf = (login: string) =>
      new RegExp(`data-login="${login}"[\\s\\S]*?</li>`).exec(page)?.[0] ?? "";
    assert.match(
      rowOf("acceptance/triage"),
      /class="[^"]*kind-label[^"]*"[^>]*>agent</,
    );
    assert.doesNotMatch(rowOf("ada"), /kind-label/);
    // An org's agent whose grant holds it below the role it was added with says both, and which won.
    const triage =
      /data-login="acceptance\/triage"[\s\S]*?<\/li>/.exec(page)?.[0] ?? "";
    assert.match(
      triage.replace(/<[^>]+>/g, "").replace(/\s+/g, " "),
      /added directly\s*team core's Maintain doesn't reach agents/,
    );
    assert.ok(
      page.indexOf('id="people-read"') <
        page.indexOf('data-login="acceptance/triage"'),
    );
    // A second source names its role as the headings spell it.
    assert.match(page, /also Read as a member of acceptance/);
    // ada is an owner of acceptance: admin through the org, said as an owner.
    assert.match(page, /as an owner of acceptance/);
    // empty-repo, which ada reads only because it's public: the Tenant refuses the list (403), and
    // the page shows its owner.
    const cut = await (
      await fetch(`${base}/acceptance/empty-repo/people`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(
      cut,
      /Everyone else here is visible only to users and agents with access\./,
    );
  });

  void test("everything you and an agent have written to each other, oldest first, reached from its box", async () => {
    const get = async (path: string) =>
      (
        await fetch(`${base}${path}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    assert.match(
      await get("/agents/ada/builder-1"),
      /href="\/agents\/ada\/builder-1\/messages#write"[^>]*>All your messages with builder-1</,
    );
    const page = await get("/agents/ada/builder-1/messages");
    assert.match(page, /<h1 [^>]*>Your messages with builder-1<\/h1>/);
    const at = [
      "Start on the parser when you can.",
      "The parser fix is up for review",
      "Thanks, I&#39;ll review it this afternoon.",
    ].map((w) => page.replaceAll("I'll", "I&#39;ll").indexOf(w));
    assert.ok(at.every((x) => x > 0));
    assert.deepEqual(
      at,
      at.toSorted((x, y) => x - y),
    );
    assert.match(page, /Not read yet/);
    assert.doesNotMatch(page, /Older messages/);
    assert.match(page, /id="write-text"/);
  });

  void test("opened to answer one question, an agent's page quotes it above the box, which answers it alone (githost#955)", async () => {
    const box = async (query: string): Promise<string> => {
      const page = await (
        await fetch(`${base}/agents/ada/builder-1${query}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
      return page.slice(
        page.indexOf('id="write"'),
        page.indexOf("</form>", page.indexOf('id="write"')),
      );
    };
    const one = await box("?answer=b0a5ced1");
    assert.match(
      one,
      /builder-1 asked you:<\/b> <q[^>]*>Should distances be in meters or feet\?<\/q>[\s\S]*?href="\/agents\/ada\/builder-1#write"[^>]*>Write about something else</,
    );
    assert.match(one, /name="answers" value="b0a5ced1"/);
    assert.doesNotMatch(one, /name="shown"/);
    // Answered already, unknown, or none: the box is for anything, and covers all that the page shows.
    for (const query of ["?answer=b0a5ced2", "?answer=nope", ""]) {
      const plain = await box(query);
      assert.match(plain, /name="shown"/);
      assert.doesNotMatch(plain, /name="answers"|asked you:/);
    }
  });

  void test("a goal says whether the agent has read it, and leads to the ones it had before", async () => {
    const get = async (path: string) =>
      (
        await fetch(`${base}${path}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    const page = await get("/agents/ada/builder-1");
    assert.match(page, /builder-1 read this goal <time/);
    assert.match(
      page,
      /href="\/agents\/ada\/builder-1\/goals"[^>]*>The goals it had before</,
    );
    const had = await get("/agents/ada/builder-1/goals");
    assert.match(had, /<h1 [^>]*>What builder-1 has been asked to do<\/h1>/);
    assert.deepEqual(
      [...had.matchAll(/<h2 class="gh-words"[^>]*>([^<]+)</g)].map((m) =>
        m[1]?.replaceAll("&#39;", "'"),
      ),
      [
        "Atlas's index loads in under a second",
        "Atlas's search answers while you type",
        "Atlas prints one region to a page",
      ],
    );
    assert.match(had, /Its goal now/);
    assert.match(had, /Another goal took its place/);
    assert.match(had, /You called it done <time/);
    assert.match(had, /You said not yet <time/);
    assert.doesNotMatch(had, /Older goals/);
  });

  void test("a session's page reads the agent's Account: the session, the ones it renewed, its runner, its tail", async () => {
    const get = (path: string) =>
      fetch(`${base}${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const live = await (await get("/agents/ada/builder-1/sessions/s2")).text();
    // The goal as its title, the runner by name, renewed from s1, what it reported, and the
    // island tailing it through web's own routes.
    assert.match(live, /<h1 class="ss-title"[^>]*><a [^>]*>[^<]*atlas#3/);
    // Under the agent's own header and tabs, as the rest of its pages.
    assert.match(live, /<h2 class="ah-name"[^>]*>builder-1/);
    assert.match(live, /id="ah-state"/);
    assert.match(live, /href="\/settings\/runners\/r1"[^>]*>laptop</);
    assert.match(
      live,
      /Renewed from<\/dt><dd[^>]*><a href="\/agents\/ada\/builder-1\/sessions\/s1"/,
    );
    assert.match(live, /Reported use/);
    // The pull request it opened is at the top, in the part an open page writes again, and said once there.
    const pulls = /data-live-part="session-pulls"[\s\S]*?<details/.exec(
      live,
    )?.[0];
    assert.match(pulls ?? "", />Its pull request<\/h2>/);
    assert.match(pulls ?? "", /href="\/acceptance\/atlas\/pull\/4"/);
    assert.doesNotMatch(live, /Latest, it opened/);
    assert.match(live, /data-keeps-up="ada\/builder-1"/);
    assert.match(
      live,
      /\/-\/read\/transcript\?agent=ada%2Fbuilder-1&amp;session=s2/,
    );
    // Under the live log, words to it: a comment on its goal, posting back here, saying who reads it.
    assert.match(
      live,
      /role="tab"[^>]*>Comment on #3 <small[^>]*>\((anyone can read it|not private)\)<\/small></,
    );
    assert.match(
      live.replace(/<[^>]+>/g, ""),
      /Only you and builder-1 can read this\./,
    );
    assert.match(
      live,
      /<form method="post" action="\/agents\/ada\/builder-1\/sessions\/s2"/,
    );
    assert.match(live, /Anyone who can see [\w-]+\/atlas can read this\./);
    // One that couldn't start: named by what it was started with, over, and its computer's words whole (#630).
    const failed = await (
      await get("/agents/ada/builder-1/sessions/s13")
    ).text();
    assert.match(failed, /<h1[^>]*><q[^>]*>Say hello, then wait\.<\/q>/);
    assert.match(failed, /accept the trust prompt, then start it again\./);
    // Those words lead the page, before its details, and nothing says that it ran.
    assert.ok(
      failed.indexOf("accept the trust prompt") <
        failed.indexOf('class="ss-details"'),
    );
    assert.match(failed, /Asked for <time/);
    assert.match(
      failed,
      /It didn(?:'|&#39;)t start, so there(?:'|&#39;)s no conversation\./,
    );
    assert.doesNotMatch(
      failed,
      /Still going|Nothing here yet|has ended|no goal/i,
    );
    // Another conversation somebody started on their own computer renewed nothing.
    const another = await (
      await get("/agents/ada/builder-1/sessions/s12")
    ).text();
    assert.match(
      another,
      /Came after<\/dt><dd[^>]*><a href="\/agents\/ada\/builder-1\/sessions\/s8"/,
    );
    assert.doesNotMatch(another, /Renewed|no goal|Still going/);
    // Its computer's plugin is too old to send the rest: said over what came, with the way to update it (#752).
    assert.match(another, /Before the update\./);
    assert.match(
      another,
      /The rest of this conversation isn(&#39;|')t here\.[\s\S]*The githost plugin on <strong[^>]*>Ada(&#39;|')s laptop<\/strong> is too old to send it\.[\s\S]*claude plugin marketplace update githost\nclaude plugin update githost@githost</,
    );
    const ended = await (await get("/agents/ada/builder-1/sessions/s1")).text();
    assert.doesNotMatch(ended, /id="write-h"/);
    // One that's over neither asks for itself nor lists what another session opened.
    assert.doesNotMatch(ended, /data-keeps-up=/);
    assert.doesNotMatch(ended, />Its pull request/);
    assert.match(
      ended,
      /Renewed as<\/dt><dd[^>]*><a href="\/agents\/ada\/builder-1\/sessions\/s2"/,
    );
    // Where its work went: the ended branch and its commit, linked; and why another wasn't kept.
    assert.match(ended, />Its work<\/h2>/);
    assert.match(
      ended,
      /href="\/acceptance\/atlas\/tree\?ref=ended%2Fada%2Fbuilder-1%2F20261209T090000Z"/,
    );
    assert.match(
      ended,
      /href="\/acceptance\/atlas\/commit\/0123456789abcdef0123456789abcdef01234567"[^>]*>0123456</,
    );
    assert.match(ended, /couldn(&#39;|')t be saved to githost/);
    assert.match(ended, /githost refused the push/);
    // What it ran on, beside what it was set to: in sight where they differ, on its page and in the list.
    const other = await (await get("/agents/ada/builder-1/sessions/s3")).text();
    assert.match(other, /ss-differs[^>]*>Ran at medium effort, not hihg</);
    assert.match(
      other,
      /Model<\/dt><dd[^>]*>Opus 5\.5, medium effort \(set to Opus 5\.5, hihg effort\)</,
    );
    // Deleting the transcript is folded under Details, away from the box somebody writes in.
    assert.match(
      other,
      /<details[^>]*ss-details(?:(?!<\/details>)[^])*Delete this transcript…/,
    );
    assert.equal(other.split("Delete this transcript…").length, 2);
    assert.doesNotMatch(live, /<span[^>]*ss-differs/);
    const list = await (await get("/agents/ada/builder-1?tab=sessions")).text();
    assert.equal(list.split("Ran at medium effort, not hihg").length, 2);
    assert.equal((await get("/agents/ada/builder-1/sessions/s9")).status, 404);
    // Waiting on someone reads as attention, never danger: asleep, not getting messages, out of budget.
    for (const [path, word] of [
      ["/agents/ada/builder-1/sessions/s3", "Nothing for it to do now"],
      ["/agents/ada/builder-1/sessions/s4", "Not getting messages"],
      ["/agents/acceptance/scout/sessions/s5", "Out of budget"],
    ] as const) {
      const waiting = await (await get(path)).text();
      assert.match(waiting, new RegExp(word));
      // Not getting messages, a restart is the way out (#888), and it says what that keeps.
      if (path.endsWith("/s4"))
        assert.match(
          waiting,
          /Its githost plugin is usually missing or has stopped\. Restarting ends this session and starts another that goes on with the same conversation\.[\s\S]*Restart it from its page/,
        );
      // s3's page was cut mid-line: its whole first line shows, and the cut one waits for the tail.
      if (path.endsWith("/s3")) {
        // Asleep reads as resting, with what wakes it.
        assert.match(
          waiting,
          /Nothing for it to do now\. A comment, a message or an assignment wakes it\./,
        );
      }
    }
    // Asleep with something against it, it says what, and what starts it again; never "nothing to do".
    const refused = await (
      await get("/agents/ada/builder-1/sessions/s6")
    ).text();
    assert.match(
      refused,
      /Claude refused its last turn\. A comment, a message or an assignment starts it again\./,
    );
    assert.doesNotMatch(refused, /[Nn]othing for it to do now/);
    const limited = await (
      await get("/agents/ada/builder-1/sessions/s7")
    ).text();
    assert.match(
      limited,
      /Out of Claude usage\. It goes on by itself where it left off, <time/,
    );
    // On a computer that's off nothing wakes it until githost-runner runs there again.
    // s11 was at work as ada stopped it there, so it says that was her doing.
    for (const [id, says] of [
      [
        "s10",
        /It reads what('|&#39;)s sent to it once githost-runner runs on studio again\./,
      ],
      [
        "s11",
        /You stopped githost-runner on studio\. It carries on when you run it again\./,
      ],
    ] as const) {
      const off = await (
        await get(`/agents/ada/builder-1/sessions/${id}`)
      ).text();
      assert.match(off, says);
      assert.doesNotMatch(
        off,
        /Nothing for it to do now|A comment, a message or an assignment/,
      );
    }
    // On a person's own machine nothing here wakes it, so the page doesn't offer to.
    const there = await (await get("/agents/ada/builder-1/sessions/s8")).text();
    assert.match(
      there,
      /githost can(&#39;|')t hear from Claude Code on its machine, and can(&#39;|')t start it there\./,
    );
    assert.doesNotMatch(there, /value="wake"/);
    // Nothing of its conversation has come, and the page names the computer it's on, with ada's way to choose.
    assert.match(
      there,
      /Its conversation is kept on Ada(&#39;|')s laptop, and none of it has been sent\./,
    );
    assert.match(
      there,
      /<a[^>]*href="\/settings\/runners\/computers\/laptop-0001#transcripts"[^>]*>Choose whether it comes to githost<\/a>/,
    );
    // Nothing has come, so there's nothing to delete.
    assert.doesNotMatch(there, /Delete this transcript/);
    // Just funded and resumed (the Fund form's redirect says when), scout reads Starting, in its
    // header and its session's row, never Out of budget beside a Wake; an old one doesn't.
    const stateOf = (html: string): string =>
      html.split('class="ah-state"')[1]?.split("</span></span>")[0] ?? "";
    const funded = await (
      await get(
        `/agents/acceptance/scout?tab=sessions&funded=${String(Date.now())}`,
      )
    ).text();
    assert.match(stateOf(funded), />Starting</);
    assert.doesNotMatch(funded, />Out of budget</);
    assert.doesNotMatch(funded, /value="wake"/);
    const stale = await (
      await get(
        `/agents/acceptance/scout?funded=${String(Date.now() - 10 * 60_000)}`,
      )
    ).text();
    assert.match(stateOf(stale), />Out of budget</);
    // Out of budget has its card, as Stopped has, with the one act; the box says what's written waits.
    assert.match(stale, /id="spent-h"[^>]*>Out of budget<\/h2>/);
    assert.match(stale, /href="[^"]*fund=1#fund"[^>]*>Fund…/);
    assert.match(stale, /scout reads it once it(?:'|&#39;)s funded\./);
    // The tail: a chunk of the transcript, and the session's state with the agent's acts.
    const chunk = (await (
      await get("/-/read/transcript?agent=ada/builder-1&session=s2&from=0")
    ).json()) as { final: boolean; end: number };
    assert.deepEqual(chunk, {
      from: 0,
      rows: [],
      answers: [],
      sentLater: [],
      line: 1,
      next: null,
      before: null,
      final: false,
      end: 0,
    });
    // A picture in it: its bytes, as nothing that can run. One not kept, or deleted with its conversation, is a
    // 404, and a name that isn't one is refused.
    const picture = (id: string, method = "GET") =>
      fetch(
        `${base}/-/read/picture?agent=ada/builder-1&session=s2&picture=${id}`,
        { method, headers: { cookie: `githost_session=${SESSION}` } },
      );
    const kept = await picture("a".repeat(64));
    assert.equal(await kept.text(), "a picture");
    assert.equal(kept.headers.get("content-type"), "image/png");
    assert.equal(kept.headers.get("x-content-type-options"), "nosniff");
    assert.match(kept.headers.get("content-security-policy") ?? "", /^sandbox/);
    assert.match(kept.headers.get("cache-control") ?? "", /^private/);
    assert.deepEqual(
      await Promise.all(
        ["b".repeat(64), "d".repeat(64), "../x"].map(
          async (id) => (await picture(id, "HEAD")).status,
        ),
      ),
      [404, 404, 400],
    );
    // A page cut mid-line comes back to its last newline; the next chunk starts the cut line.
    assert.deepEqual(
      await (
        await get("/-/read/transcript?agent=ada/builder-1&session=s3&from=0")
      ).json(),
      {
        from: 0,
        rows: [],
        answers: [],
        sentLater: [],
        line: 2,
        next: 47,
        before: null,
        final: false,
        end: 47,
      },
    );
    // A long one: from its start, the way on and the way to its latest words; there, the way back.
    const fromStart = await (
      await get("/agents/ada/builder-1/sessions/s3")
    ).text();
    assert.match(
      fromStart,
      /href="\/agents\/ada\/builder-1\/sessions\/s3\?offset=47[^"]*">More of the conversation</,
    );
    assert.match(
      fromStart,
      /href="\/agents\/ada\/builder-1\/sessions\/s3\?latest=1">Its latest words</,
    );
    assert.doesNotMatch(fromStart, />From the start of the conversation</);
    const newest = await (
      await get("/agents/ada/builder-1/sessions/s3?latest=1")
    ).text();
    // Its words are drawn, with a goal in a repository or without one.
    assert.match(newest, /<p>The <strong>newest<\/strong> words\.<\/p>/);
    assert.match(
      newest,
      /href="\/agents\/ada\/builder-1\/sessions\/s3">From the start of the conversation</,
    );
    // What came just before it is one step back, not a walk from the start (githost#801).
    assert.match(
      newest,
      /href="\/agents\/ada\/builder-1\/sessions\/s3\?before=5000000#tx-end">\s*What came before this\s*</,
    );
    assert.doesNotMatch(fromStart, /What came before this/);
    const earlier = await (
      await get("/agents/ada/builder-1/sessions/s3?before=5000000")
    ).text();
    assert.match(earlier, /Earlier words\./);
    // It says when it's from, and goes on both ways: further back, and to the part they came from.
    assert.match(earlier, /Dec 17[^·]*·/);
    assert.match(
      earlier,
      /href="\/agents\/ada\/builder-1\/sessions\/s3\?before=4000000#tx-end">\s*What came before this\s*</,
    );
    assert.match(
      earlier,
      /href="\/agents\/ada\/builder-1\/sessions\/s3\?offset=5000000[^"]*">What comes next</,
    );
    assert.doesNotMatch(earlier, />More of the conversation</);
    // The end its link names is in the page as it's served, so the browser goes there by itself.
    assert.match(earlier, /<p[^>]*id="tx-end"/);
    // Opened at a moment (githost#801): marked between what came before it and what came at it or after,
    // with what the moment is, in the page as it's served. A word githost didn't write isn't said.
    const moment = Date.parse("2026-12-17T17:50:00.000Z");
    const opened = async (of: string): Promise<string> =>
      (
        await get(`/agents/ada/builder-1/sessions/s3?at=${moment}&of=${of}`)
      ).text();
    assert.match(
      await opened("status"),
      /Just before\.[^]*<li id="tx-here"[^>]*><span>About here builder-1 said its status, Dec 17[^<]*<[^]*Just after\./,
    );
    assert.match(await opened("constructor"), /id="tx-here"[^>]*><span>Dec 17/);
    assert.match(
      await opened("left"),
      /href="\/agents\/ada\/builder-1\/sessions\/s3\?before=3000000#tx-end">\s*What came before this\s*</,
    );
    const tick = (await (
      await get("/-/read/session?agent=ada/builder-1&session=s2")
    ).json()) as {
      state: string;
      resting: boolean;
      events: { repo: string }[];
    };
    assert.equal(tick.state, "running");
    assert.equal(tick.resting, false);
    // Its acts from its home, kept where the viewer still reads them: atlas's.
    assert.ok(tick.events.length > 0);
    assert.ok(tick.events.every((e) => e.repo === "acceptance/atlas"));
    assert.equal(
      (await get("/-/read/transcript?agent=ada/builder-1&session=s9&from=0"))
        .status,
      404,
    );
  });

  void test("a comment box reads how an agent it mentions stands, signed in by the page's cookie", async () => {
    const read = (agent: string, repo = "acceptance/atlas", cookie = true) =>
      fetch(`${base}/-/read/reach?${new URLSearchParams({ agent, repo })}`, {
        headers: cookie ? { cookie: `githost_session=${SESSION}` } : {},
      });
    const r = await read("ada/builder-1");
    assert.equal(r.status, 200);
    const got = (await r.json()) as Record<string, unknown>;
    assert.equal(got.login, "ada/builder-1");
    assert.equal(got.state, "working");
    assert.equal(got.owner, "ada");
    assert.equal(got.manage, true);
    // A bare name is the repository owner's agent: acceptance has none of that name.
    assert.equal((await read("builder-1")).status, 404);
    // A repository that isn't there has no answer, a bare name is no repository, a stranger no read.
    assert.equal((await read("ada/builder-1", "acceptance/none")).status, 404);
    assert.equal((await read("ada/builder-1", "atlas")).status, 400);
    assert.equal(
      (await read("ada/builder-1", "acceptance/atlas", false)).status,
      401,
    );
  });

  void test("Agents reads what each agent last said, newest first, with what stopped by itself; for an administrator everyone", async () => {
    const getAs = async (path: string, session: string) =>
      (
        await fetch(`${base}${path}`, {
          headers: { cookie: `githost_session=${session}` },
        })
      ).text();
    const rowOf = (html: string, href: string) => {
      const at = html.indexOf(`href="${href}"`);
      assert.ok(at >= 0, href);
      return html.slice(at, html.indexOf("</li>", at));
    };
    const res = await fetch(`${base}/agents`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    // However many agents (lib/account/spoke.ts), and what a row asked her in a comment, 2
    // (lib/account/asked-in.ts), and what's asked of her in her Inbox, 3 (lib/home/ready.ts).
    assert.ok(Number(res.headers.get("x-githost-web-subrequests")) <= 23);
    const mine = await res.text();
    // One waiting for her answer first, under its own heading, and not again under its day (githost#653);
    // then what each agent last said, newest first.
    assert.match(
      mine,
      /<h2 id="day-asking"[^>]*>Waiting for you<\/h2>[\s\S]*?id="a-new-hand"[\s\S]*?class="sr-asks"[\s\S]*?Waiting for you</,
    );
    // One whose question only her Inbox has waits there too, with where it asked (githost#157).
    const waiting = mine.slice(
      mine.indexOf('id="day-asking"'),
      mine.indexOf('id="day-0"'),
    );
    assert.match(
      waiting,
      /id="a-builder-1"[\s\S]*?class="sr-on"[^>]*>working<[\s\S]*?Asked you on <a href="\/acceptance\/atlas\/pull\/4#[a-z_-]+\d+"[^>]*>Stream large files<\/a>\.[\s\S]*?>Answer there</,
    );
    // What it asked leads its row, with Answer, where her own words would be; never "hasn't said anything".
    const asking = rowOf(mine, "/agents/ada/new-hand");
    assert.match(
      asking,
      /Wrote to you<\/a>[\s\S]*?<q[^>]*>I can(?:'|&#39;)t push to acceptance\/atlas: I have no role there\. Could you give me one that can write\?<\/q>/,
    );
    assert.match(asking, /class="sr-act"[^>]*>Answer/);
    // Its box says which question it answers, so that one is read and a newer one isn't (githost#730);
    // the box of one that asked nothing in a message doesn't.
    const boxOf = async (agent: string): Promise<string> =>
      rowOf(
        await getAs(`/agents?write=${encodeURIComponent(agent)}`, SESSION),
        `/agents/${agent}`,
      );
    assert.match(
      await boxOf("ada/new-hand"),
      /name="answers" value="a5ced00000000001"/,
    );
    // Just answered, before the list has heard of it (githost#388): it says so, and never asks her again. One sent before
    // it asked answers nothing.
    const sentAt = async (at: number): Promise<string> =>
      rowOf(
        await getAs(
          `/agents?${new URLSearchParams({ sent: "ada/new-hand", sent_at: String(at) })}`,
          SESSION,
        ),
        "/agents/ada/new-hand",
      );
    const justSent = await sentAt(Date.now());
    assert.match(
      justSent,
      /You<\/b> <time[^>]*>[^<]*<\/time>\.[\s\S]*?Not read yet\./,
    );
    assert.doesNotMatch(justSent, /Waiting for you|Wrote to you|>Answer/);
    assert.match(
      await sentAt(Date.parse("2020-01-01")),
      /Wrote to you<\/a>[\s\S]*?class="sr-act"[^>]*>Answer/,
    );
    const plain = await boxOf("ada/builder-1");
    assert.match(plain, /data-write-box/);
    assert.doesNotMatch(plain, /name="answers"/);
    assert.doesNotMatch(asking, /hasn(?:'|&#39;)t said anything/);
    // One that asked in a comment, as agents mostly do: where, linked, with Answer there; the longest waiting first.
    const inComment = rowOf(mine, "/agents/ada/scribe");
    assert.match(
      inComment,
      /Asked you on <a href="\/acceptance\/atlas\/issues\/3"[^>]*>acceptance\/atlas#3<\/a>/,
    );
    // Its question is quoted, though she has read it (githost#666).
    assert.match(
      inComment,
      /<q[^>]*>Which format should the export use\?<\/q>/,
    );
    assert.match(
      inComment,
      /href="\/acceptance\/atlas\/issues\/3"[^>]*>Answer there/,
    );
    // It asked in a message too: each question has its words above its own button (githost#944).
    assert.match(
      inComment,
      /Wrote to you<\/a>[\s\S]*?<q[^>]*>How many boats tie up there at once\?<\/q>[\s\S]*?>Answer<span[\s\S]*?Asked you on [\s\S]*?<q[^>]*>Which format should the export use\?<\/q>[\s\S]*?>Answer there</,
    );
    assert.equal(inComment.split(">Answer there<").length, 2);
    assert.ok(mine.indexOf('id="a-scribe"') < mine.indexOf('id="a-new-hand"'));
    assert.equal(mine.split('id="a-new-hand"').length, 2);
    // builder-1 says its goal is met and she may answer it: it waits on her too, so it's under Waiting
    // for you with those asking (githost#681). It's working, so it comes after those that have stopped
    // until they're answered (githost#157).
    assert.ok(
      mine.indexOf('id="day-asking"') < mine.indexOf('id="a-builder-1"'),
    );
    const order = ["new-hand", "builder-1", "ledger-bot", "quiet"].map((n) =>
      mine.indexOf(`id="a-${n}"`),
    );
    assert.ok(
      order.every((n, i) => n > 0 && (i === 0 || n > order[i - 1]!)),
      `out of order: ${order.join(",")}`,
    );
    const part = (name: string): string => {
      const at = mine.indexOf(`id="a-${name}"`);
      const end = mine.indexOf('id="a-', at + 5);
      return mine.slice(at, end === -1 ? undefined : end);
    };
    // One she has answered says so (githost#666), and that it should have begun by now (githost#1089).
    assert.match(
      part("builder-1")
        .replace(/<[^>]+>/g, "")
        .replaceAll("&#39;", "'"),
      /You wrote back\s+\d+\s+\w+\s+ago, and builder-1 hasn't gone on yet\./,
    );
    assert.match(part("builder-1"), /Large files stream now\./);
    assert.match(
      part("builder-1"),
      /href="\/acceptance\/atlas\/issues\/3"[^>]*>acceptance\/atlas#3</,
    );
    // ledger-bot stopped by itself: the top names it, and its row says why, who has said something
    // about it since, and where to fund it.
    // Her two out of budget are one line, and what would fund one (builder-1, working) isn't named
    // as stopped.
    assert.match(
      mine.slice(0, order[0]),
      /Ran out of budget: <a[^>]*href="#a-ledger-bot"[^>]*>ledger-bot<\/a> and <a[^>]*>1 more<\/a>\./,
    );
    assert.doesNotMatch(mine.slice(0, order[0]), /builder-1/);
    assert.match(
      part("ledger-bot"),
      /<strong[^>]*>Out of budget, <time[^>]*>[^<]*<\/time>\.<\/strong>/,
    );
    assert.match(
      part("ledger-bot"),
      /builder-1<[\s\S]*I asked for more budget for ledger-bot\./,
    );
    assert.match(part("ledger-bot"), /Add to its budget…/);
    // A refused key: a new one wakes it, so the row says where that goes and never offers a restart (githost#470).
    assert.match(
      part("tide-reader"),
      /: Claude refused its key or sign-in(?:, <time[^>]*>[^<]*<\/time>)?\.<\/strong> Save a new one, and tide-reader goes on\.[\s\S]*href="\/settings\/codespaces"[^>]*>Save a new key or sign-in/,
    );
    assert.doesNotMatch(part("tide-reader"), /Restart…|Start it again…/);
    // Each goal is a line under the words. builder-1 says its goal, which ada set, is done: the
    // question is open, with her two answers. ledger-bot's, set by builder-1, is shut, with her last
    // answer inside, and nothing for her to answer.
    assert.match(
      part("builder-1"),
      /<details class="gl gl-asks[^"]*"[^>]*open/,
    );
    assert.match(
      part("builder-1"),
      /Says it&#39;s done: Atlas&#39;s index loads|Says it's done: Atlas's index loads/,
    );
    // Each answer asks its reason, which the agent reads and the goal keeps.
    assert.match(
      part("builder-1"),
      /Done…[\s\S]*name="verdict" value="done"[\s\S]*Anything to tell builder-1\? \(optional\)[\s\S]*name="reason"[\s\S]*Not yet…[\s\S]*name="verdict" value="not_yet"/,
    );
    assert.match(
      part("builder-1"),
      /<input type="hidden" name="agent" value="1099511627777"/,
    );
    // The goal as she saw it, so an answer never settles one set since.
    assert.match(part("builder-1"), /name="version" value="3"/);
    assert.doesNotMatch(
      part("builder-1"),
      /hasn&#39;t answered yet|hasn't answered yet/,
    );
    assert.match(part("ledger-bot"), /<details class="gl"[^>]*>/);
    assert.doesNotMatch(
      part("ledger-bot"),
      /<details class="gl[^"]*"[^>]*open/,
    );
    assert.match(part("ledger-bot"), /Two refunds are still missing\./);
    assert.doesNotMatch(part("ledger-bot"), /name="verdict"/);
    // Ada merged what shows scribe's goal done: it says what she did, and quotes her on nothing (githost#1038).
    assert.match(
      part("scribe"),
      /You merged <a href="\/acceptance\/atlas\/pull\/12"[^>]*>acceptance\/atlas#12<\/a> <time/,
    );
    assert.doesNotMatch(part("scribe"), /You said so|Merged acceptance/);
    assert.doesNotMatch(part("quiet"), /class="gl/);
    // "Done" goes to auth with its reason and back to the row, opened; an answer with no reason asks
    // for one, where it's not yet; an answer auth refuses says so on the row.
    const answer = (fields: Record<string, string>) =>
      fetch(`${base}/agents`, {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams({ action: "goal-call", ...fields }),
        headers: { cookie: `githost_session=${SESSION}`, origin: base },
      });
    const done = await answer({
      agent: String(2 ** 40 + 1),
      login: "ada/builder-1",
      verdict: "done",
      reason: "It loads in 0.4 s on the big index.",
    });
    assert.equal(done.status, 303);
    const wentTo = done.headers.get("location") ?? "";
    assert.match(
      wentTo,
      /^\/agents\?answered=ada%2Fbuilder-1&verdict=done&answered_at=\d+#a-builder-1$/,
    );
    // The list here never hears of it, as for a moment after a real one: the row counts it, and doesn't ask again
    // (githost#1142). A link that says it went long ago isn't believed.
    const rowAt = async (path: string) =>
      /<article[^>]*id="a-builder-1"[\s\S]*?<\/article>|<li[^>]*id="a-builder-1"[\s\S]*?(?=id="a-)/.exec(
        await getAs(path, SESSION),
      )?.[0] ?? "";
    const counted = await rowAt(wentTo);
    assert.match(counted, /Its goal is done[\s\S]*You said so/);
    assert.doesNotMatch(counted, /It says its goal is done/);
    assert.match(
      await rowAt(wentTo.replace(/answered_at=\d+/, "answered_at=300")),
      /It says its goal is done/,
    );
    const bareDone = await answer({
      agent: String(2 ** 40 + 1),
      login: "ada/builder-1",
      verdict: "done",
    });
    // Whoever presses Done has looked, and needn't say what shows it (githost#1142).
    assert.equal(bareDone.status, 303);
    const bare = await answer({
      agent: String(2 ** 40 + 1),
      login: "ada/builder-1",
      verdict: "not_yet",
      reason: " ",
    });
    assert.equal(bare.status, 200);
    assert.match(
      await bare.text(),
      /<details class="gf-open" open[\s\S]*Say what&#39;s missing|<details class="gf-open" open[\s\S]*Say what's missing/,
    );
    const refused = await answer({
      agent: String(2 ** 40 + 5),
      login: "ada/ledger-bot",
      verdict: "done",
      reason: "Balanced.",
    });
    assert.equal(refused.status, 200);
    assert.match(await refused.text(), /That answer didn(&#39;|')t go through/);
    // Her own agents' goals change in place, whether or not a session is live: ledger-bot is
    // stopped, so it starts on a goal set now when it's next started. A change keeps its brief.
    assert.match(
      part("ledger-bot"),
      /<summary class="btn btn-sm"[^>]*>Change goal…<\/summary>/,
    );
    assert.match(
      part("ledger-bot"),
      /name="action" value="goal-set"[\s\S]*name="keep" value="1"/,
    );
    assert.match(
      part("ledger-bot"),
      /ledger-bot starts on this when it(&#39;|')s next started\./,
    );
    assert.match(part("builder-1"), /name="verdict"/);
    const changed = await answer({
      action: "goal-set",
      agent: String(2 ** 40 + 5),
      login: "ada/ledger-bot",
      sentence: "The March and April ledgers balance",
      keep: "1",
    });
    assert.equal(changed.status, 303);
    assert.equal(
      changed.headers.get("location"),
      "/agents?answered=ada%2Fledger-bot#a-ledger-bot",
    );
    // The form sends what it showed: a goal somebody changed since is shown beside the words typed,
    // and nothing is set until a change is sent from what it is now.
    assert.match(
      part("ledger-bot"),
      /name="sentence_was" value="The March ledger balances"/,
    );
    const stale = await answer({
      action: "goal-set",
      agent: String(2 ** 40 + 5),
      login: "ada/ledger-bot",
      sentence: "The March and April ledgers balance",
      sentence_was: "The February ledger balances",
      keep: "1",
    });
    assert.equal(stale.status, 200);
    const stalePage = await stale.text();
    assert.match(
      stalePage,
      /Not saved\.<\/strong> builder-1 changed this goal while you were editing it\. Your words are still in the form/,
    );
    assert.match(
      stalePage,
      /<textarea[^>]*name="sentence"[^>]*>The March and April ledgers balance</,
    );
    assert.match(
      stalePage,
      /As it is now<\/p><div class="gf-now-text"[^>]*>The March ledger balances</,
    );
    const fresh = await answer({
      action: "goal-set",
      agent: String(2 ** 40 + 5),
      login: "ada/ledger-bot",
      sentence: "The March and April ledgers balance",
      sentence_was: "The March ledger balances",
      keep: "1",
    });
    assert.equal(fresh.status, 303);
    // A page that edits the brief (an agent's own) sends the brief written, not the one it had: the
    // mock takes ledger-bot's own brief or none, and refuses any other.
    const briefSent = (body: string) =>
      answer({
        action: "goal-set",
        agent: String(2 ** 40 + 5),
        login: "ada/ledger-bot",
        sentence: "The March ledger balances",
        keep: "1",
        brief: "1",
        body,
      });
    assert.equal((await briefSent("")).status, 303);
    assert.equal((await briefSent("A brief the mock refuses.")).status, 200);
    // No words is the form again, open, saying so; a goal it may not set says it didn't go through.
    const blank = await (
      await answer({
        action: "goal-set",
        agent: String(2 ** 40 + 5),
        login: "ada/ledger-bot",
        sentence: "  ",
        keep: "1",
      })
    ).text();
    assert.match(
      blank,
      /<details class="gf-open gf-set" open[\s\S]*Say what it(&#39;|')s for, in a sentence\./,
    );
    const theirs = await (
      await answer({
        action: "goal-set",
        agent: String(2 ** 40 + 5),
        login: "ada/ledger-bot",
        sentence: "Refused, as the test asks",
        keep: "1",
      })
    ).text();
    assert.match(
      theirs,
      /That didn(&#39;|')t go through: it may not be yours to set now\./,
    );
    // A stop ada chose is said to her as hers ("you"), and nothing went wrong.
    assert.match(
      part("quiet"),
      /Stopped by you[\s\S]*the ledger moved to books/,
    );
    assert.doesNotMatch(
      part("quiet"),
      /Stopped <time|Restart…|Start it again…/,
    );
    // No list of what's ready for her.
    assert.doesNotMatch(mine, /Ready for you|Needs you/);
    // Signed out, both pages send you to sign in and back.
    for (const path of ["/agents", "/agents/tree"]) {
      const out = await fetch(`${base}${path}`, { redirect: "manual" });
      assert.equal(out.status, 303, path);
      assert.equal(
        out.headers.get("location"),
        `/signin?next=${encodeURIComponent(path)}`,
      );
    }
    // Her agent builder-1 opens it too, with no org switcher.
    const agent = await getAs("/agents", AGENT_SESSION);
    assert.match(agent, />Agents<\/h1>/);
    assert.doesNotMatch(agent, /Whose agents/);
    // Which aren't running, for it: read from itself down (the mock has none below builder-1), so
    // none of ada's others, and never the refusal its owner's whole tree would be.
    const itsStopped = await getAs("/agents/stopped", AGENT_SESSION);
    assert.match(itsStopped, /No agent has stopped/);
    assert.doesNotMatch(itsStopped, /Only those who answer|ledger-bot|helper/);
    // The one she just restarted says it's starting, with nothing to press, while its old row is still listed;
    // two minutes on, the row speaks for itself again.
    const stoppedRow = (page: string): string =>
      rowOf(page, "/agents/ada/ledger-bot");
    const restarted = (at: number) =>
      getAs(`/agents/stopped?done=x&again=ada%2Fledger-bot&at=${at}`, SESSION);
    const justNow = stoppedRow(await restarted(Date.now()));
    assert.match(justNow, />Starting</);
    assert.doesNotMatch(justNow, /Restart ledger-bot/);
    const later = stoppedRow(await restarted(Date.now() - 3 * 60_000));
    assert.doesNotMatch(later, />Starting</);
    assert.match(later, /Restart ledger-bot/);
    // An organization she isn't in is nobody's: 404. (Her own, acceptance, is the one the API hides:
    // ACCEPTANCE_ORG.)
    const org = await fetch(`${base}/agents?org=nobody-here`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(org.status, 404);
    assert.match(mine, /Whose agents[\s\S]*href="\/agents\?org=acceptance"/);
    // A site administrator's "Everyone here": every agent in the directory by owner/name and every
    // person by login, with how many repositories each person owns.
    const own = await getAs("/agents", SESSION);
    assert.match(own, /href="\/agents\?everyone=1"[\s\S]{0,200}?Everyone here/);
    // Stopped with its goal not done (githost#834): with those waiting for ada where the goal is hers, with a way to
    // write to it; said on its row alone where it's its lead's.
    const lamp = own.slice(own.indexOf('data-agent="ada/lamp-keeper"'));
    assert.ok(own.indexOf('id="day-asking"') < own.indexOf(lamp));
    // After those that can't go on without her answer, however long it has been stopped.
    assert.ok(own.indexOf('data-agent="ada/scribe"') < own.indexOf(lamp));
    assert.ok(own.indexOf('data-agent="ada/builder-1"') < own.indexOf(lamp));
    assert.match(
      lamp.slice(0, lamp.indexOf("</li>")),
      /It stopped <time[\s\S]*? with its goal still open, and goes on when you write to it\.[\s\S]*?data-write-open="ada\/lamp-keeper"/,
    );
    const bell = own.slice(own.indexOf('data-agent="ada/bell-ringer"'));
    assert.match(
      bell.slice(0, bell.indexOf("</li>")),
      /class="sr-chosen"[^>]*>It stopped <time[^>]*>[^<]*<\/time> with its goal still open\.[\s\S]*? set the goal, and was told that it stopped\./,
    );
    const admin = await getAs("/agents?everyone=1", SESSION);
    const everyone = admin.slice(admin.indexOf('id="people-h"'));
    const agentsList = admin.slice(0, admin.indexOf('id="people-h"'));
    assert.match(
      agentsList,
      /href="\/agents\/acceptance\/scout"[\s\S]*?href="\/agents\/ada\/builder-1"/,
    );
    // A revoked agent says so, from the directory's copy of its owner's list.
    assert.match(
      rowOf(agentsList, "/agents/ada/old-bot"),
      />Revoked<[\s\S]*?No token works until it(?:'|&#39;)s restored/,
    );
    const builder = rowOf(agentsList, "/agents/ada/builder-1");
    assert.doesNotMatch(builder, /No token works/);
    // Her own says how it stands in the words her Agents list has for it (githost#981); somebody else's says nothing.
    const said = (row: string) =>
      /class="state label-[^"]*"[^>]*>[\s\S]*?<\/span>/.exec(row)?.[0];
    assert.notEqual(said(builder), undefined);
    assert.equal(
      said(rowOf(agentsList, "/agents/acceptance/scout")),
      undefined,
    );
    // How many repositories each reaches, as its home last counted (the directory's copy):
    // none until counted.
    assert.match(builder, /In 2 repositories/);
    assert.doesNotMatch(
      agentsList.slice(0, agentsList.indexOf('href="/agents/ada/builder-1"')),
      /In \d+ repositor/,
    );
    // A page at a time by owner/name; a key that isn't one reads from the start.
    const after = await getAs(
      "/agents?everyone=1&aafter=acceptance/scout",
      SESSION,
    );
    assert.doesNotMatch(after, /href="\/agents\/acceptance\/scout"/);
    assert.match(after, /href="\/agents\/ada\/builder-1"/);
    assert.match(
      await getAs(
        "/agents?everyone=1&aafter=" + encodeURIComponent("<x>"),
        SESSION,
      ),
      /href="\/agents\/acceptance\/scout"/,
    );
    assert.match(
      everyone,
      />ada<[\s\S]*?>grace<[\s\S]*?In 1 repository[\s\S]*?>hopper<[\s\S]*?Administrator/,
    );
  });

  void test("Repositories lists the viewer's from repo's merged reads, with recent activity", async () => {
    const page = await (
      await fetch(`${base}/repos`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(page, /1 repository<\/span>|1 repository/);
    assert.match(
      page,
      /href="\/acceptance\/atlas"[^>]*>acceptance\/atlas<\/a>/,
    );
    assert.match(page, /Your role: <\/span>admin/);
    assert.match(page, /Pushed <time/);
    // From repo's facts: who pushed last, and the open pull requests; no ref names or ref counts,
    // which in a repository agents work in are plumbing.
    assert.match(
      page,
      /Pushed <time[^>]*>[^<]*<\/time> by <span class="who"[\s\S]{0,8000}?>ada</,
    );
    assert.doesNotMatch(page, /latest to |3 refs/);
    assert.match(page, /2 open pull requests/);
    assert.match(page, /Recent activity/);
    // Sources the reads left out are said beside the rows, not dropped.
    const cut = await (
      await fetch(`${base}/repos?after=c1.some`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(
      cut,
      /Repositories under 2 more accounts aren.{1,6}t included here\./,
    );
    // A later page read by cursor: back to the newer page, never Previous and Next.
    assert.match(cut, /rel="prev"[^>]*>[\s\S]{0,2000}?Newer/);
    assert.doesNotMatch(cut, />Previous</);
    // A later page with nothing left says so, not "No repositories yet", and no hint alone.
    const end = await (
      await fetch(`${base}/repos?after=c1.more`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(end, /No more repositories\./);
    assert.doesNotMatch(end, /No repositories yet/);
    assert.doesNotMatch(end, /more accounts aren/);
    // A 403 the page doesn't catch is a refusal page, not "Something went wrong" with "Forbidden".
    const refused = await fetch(`${base}/repos?after=c1.refused`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(refused.status, 403);
    const said = await refused.text();
    assert.match(said, /Not yours to see/);
    assert.doesNotMatch(said, /Something went wrong|Forbidden/);
    // Nor is a 404: the page says nothing's there, and so does its status.
    const gone = await fetch(`${base}/repos?after=c1.gone`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(gone.status, 404);
    assert.match(await gone.text(), /<title>Not found/);
  });

  void test("notification settings read and change the viewer's Inbox: devices, mutes, watches", async () => {
    const cookie = `githost_session=${SESSION}`;
    const page = await (
      await fetch(`${base}/settings/notifications`, { headers: { cookie } })
    ).text();
    // The device with its quiet hours; the three mutes, a subject's as people say it; the count
    // of watches from one page; and push off on this instance.
    assert.match(page, /Pixel 8/);
    assert.match(page, /Quiet hours<\/dt><dd[^>]*>22:00–07:00/);
    assert.match(page, /Flaky checkout test/);
    assert.match(page, /Issue #12 in/);
    assert.match(page, /Pull request #3 in/);
    assert.match(page, /The whole repository/);
    assert.match(page, /3 watches/);
    assert.match(page, /aren't set up on this instance/);
    const post = (form: Record<string, string>) =>
      fetch(`${base}/settings/notifications`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const done = async (r: Response, re: RegExp) => {
      assert.equal(r.status, 303);
      assert.match(
        decodeURIComponent(
          (r.headers.get("location") ?? "").replaceAll("+", " "),
        ),
        re,
      );
    };
    await done(
      await post({
        action: "save",
        id: "d1",
        name: "Work phone",
        quiet: "on",
        quiet_was: "on",
        start: "21:00",
        end: "06:30",
        zone: "Europe/Berlin",
      }),
      /done=Saved Work phone/,
    );
    await done(
      await post({
        action: "save",
        id: "d1",
        name: "Work phone",
        quiet: "on",
        quiet_was: "on",
        start: "9pm",
        end: "06:30",
        zone: "Europe/Berlin",
      }),
      /failed=That didn't work: quiet_hours.start must be a time/,
    );
    await done(
      await post({ action: "test", id: "d1", name: "Pixel 8" }),
      /done=Sent a test to Pixel 8/,
    );
    await done(
      await post({ action: "remove", id: "d1", name: "Pixel 8" }),
      /done=Removed Pixel 8/,
    );
    await done(
      await post({
        action: "unmute",
        kind: "subject",
        target: "7|PullRequest|3",
        name: "“Add a cache”",
      }),
      /done=Unmuted “Add a cache”/,
    );
    // Push is off here: subscribing is refused in words.
    await done(
      await post({ action: "subscribe", subscription: "{}" }),
      /failed=That didn't work: push notifications aren't set up/,
    );
  });

  void test("a repository's General settings read and change its Repo object: about, visibility, delete", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const where = (r: Response) =>
      decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    // A new name takes the page with it; a refused one comes back as typed, with why.
    assert.match(
      await get("/ada/notes/settings"),
      /id="repo-name"[^>]*value="notes"/,
    );
    const rename = (name: string) =>
      post("/ada/notes/settings", { action: "rename", name });
    /** The page a post's redirect opens, in the browser that sent it. */
    const landed = async (r: Response) =>
      (
        await fetch(new URL(r.headers.get("location") ?? "", base), {
          headers: {
            cookie: `${cookie}; ${(r.headers.get("set-cookie") ?? "").split(";")[0] ?? ""}`,
          },
        })
      ).text();
    assert.match(
      where(await rename("field-notes")),
      /^\/ada\/field-notes\/settings\?done=ada\/notes is now ada\/field-notes\. The old name leads here\./,
    );
    assert.equal(where(await rename("notes")), "/ada/notes/settings");
    const taken = await (await rename("old-notes")).text();
    assert.match(
      taken,
      /ada already has a repository named old-notes, or had one deleted/,
    );
    assert.match(taken, /id="repo-name"[^>]*value="old-notes"/);
    // No answer came: it may be renamed, so it never says it wasn't (githost#858).
    const lost = await rename("lost-notes");
    assert.match(
      where(lost),
      /^\/ada\/notes\/settings\?unsure=githost didn't answer, so ada\/notes may be ada\/lost-notes now\./,
    );
    assert.match(
      await landed(lost),
      /Not sure yet\.[\s\S]*may be ada\/lost-notes now/,
    );
    assert.match(await (await rename("my notes")).text(), /letters, digits/);
    assert.match(
      await (await rename("notes.wiki")).text(),
      /can.{1,6}t end in \.git or \.wiki/,
    );
    // atlas is the acceptance org's: editable, never deleted or made public here.
    const atlas = await get("/acceptance/atlas/settings");
    assert.match(atlas, /value="A CSV toolkit written by agents\."/);
    assert.match(atlas, /<option value="main"/);
    assert.match(atlas, /Acceptance repositories can.{1,6}t be deleted/);
    assert.doesNotMatch(atlas, /Change visibility/);
    assert.match(
      where(
        await post("/acceptance/atlas/settings", {
          action: "about",
          description: "CSV, by agents.",
          topics: "",
          default_branch: "main",
        }),
      ),
      /done=Saved\./,
    );
    // A form without topics saves the rest and leaves the topics as they are.
    assert.match(
      where(
        await post("/acceptance/atlas/settings", {
          action: "about",
          description: "CSV, by agents.",
          default_branch: "main",
        }),
      ),
      /done=Saved\./,
    );
    // A form without a field it sets changes nothing: read as empty, it would clear it.
    assert.match(
      where(await post("/acceptance/atlas/settings", { action: "about" })),
      /failed=That form had no description or default branch, so nothing changed\./,
    );
    // Pull requests: how they merge, as atlas's settings say; at least one way stays allowed.
    assert.match(atlas, /<h2 id="pulls-h"[^>]*>Pull requests<\/h2>/);
    assert.match(atlas, /name="squash" checked/);
    // What each box showed goes with the form (BoxWas.astro).
    const boxes = Object.fromEntries(
      [...atlas.matchAll(/name="(\w+_was)" value="(on|off)"/g)].map((m) => [
        m[1] ?? "",
        m[2] ?? "",
      ]),
    );
    assert.equal(boxes.squash_was, "on");
    assert.equal(boxes.auto_merge_was, "off");
    assert.doesNotMatch(atlas, /name="auto_merge" checked/);
    assert.match(
      where(
        await post("/acceptance/atlas/settings", {
          action: "merging",
          squash: "on",
          auto_merge: "on",
          ...boxes,
        }),
      ),
      /done=Saved\./,
    );
    // A form that came without its boxes doesn't read as every one of them off.
    assert.match(
      where(
        await post("/acceptance/atlas/settings", {
          action: "merging",
          squash: "on",
        }),
      ),
      /failed=That form had no merge commit box/,
    );
    assert.match(
      where(await post("/acceptance/atlas/settings", { action: "wiki" })),
      /failed=That form had no wiki box, so nothing changed\./,
    );
    assert.match(
      where(
        await post("/acceptance/atlas/settings", {
          action: "merging",
          auto_merge: "on",
          ...boxes,
        }),
      ),
      /failed=Pull requests need at least one way to merge: nothing was changed\./,
    );
    // A branch atlas doesn't have is refused before the edit.
    assert.match(
      where(
        await post("/acceptance/atlas/settings", {
          action: "about",
          description: "",
          topics: "",
          default_branch: "nope",
        }),
      ),
      /failed=nope isn't a branch of acceptance\/atlas: push it first\./,
    );
    // Its protected branches, from the Repo object's view: main, the default.
    const branches = await get("/acceptance/atlas/settings/branches");
    assert.match(branches, /2 rules, 1 off/);
    // What the rule asks for, in a line, from the rule itself.
    assert.match(branches, /A pull request with 1 approval and 1 check/);
    assert.match(branches, />main<\/a><span[^>]*> default<\/span>/);
    // A pattern longer than a rule takes comes back in its box: as an address, it would open an error.
    const long = await fetch(`${base}/acceptance/atlas/settings/branches`, {
      method: "POST",
      body: new URLSearchParams({ pattern: "x".repeat(246) }),
      headers: {
        cookie: `githost_session=${SESSION}`,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
    });
    assert.equal(long.status, 422);
    assert.match(await long.text(), /value="x{246}"[^>]*aria-invalid="true"/);
    // ada's own notes: visibility and delete, behind their confirmations.
    const notes = await get("/ada/notes/settings");
    assert.match(notes, /Change visibility/);
    assert.match(
      notes,
      /For 90 days it can be restored from Settings › Repositories\./,
    );
    const asked = await get("/ada/notes/settings?confirm=delete");
    assert.match(
      asked,
      /It can be restored until \w+ \d+, \d{4}, from Settings › Repositories\./,
    );
    assert.match(asked, /Goes with it:<\/strong> any private forks of it\./);
    assert.match(
      where(
        await post("/ada/notes/settings", {
          action: "visibility",
          public: "true",
          verify: "ada/notes",
        }),
      ),
      /done=ada\/notes is now public\./,
    );
    // Another name comes back to the same question, holding what was typed, with why beside it.
    const slip = await post("/ada/notes/settings", {
      action: "delete",
      verify: "ada/note",
    });
    assert.match(where(slip), /confirm=delete&typed=ada\/note#/);
    assert.match(
      await landed(slip),
      /value="ada\/note" aria-invalid="true"[\s\S]*That isn.t its name\.[\s\S]*Nothing was deleted\./,
    );
    const gone = await post("/ada/notes/settings", {
      action: "delete",
      verify: "ada/notes",
    });
    // The page it lands on says so, and where it's restored.
    assert.match(
      await landed(gone),
      /ada\/notes is deleted\. For 90 days it can be restored from/,
    );
    assert.match(
      where(gone),
      /^\/repos\?done=ada\/notes is deleted\. For 90 days it can be restored from Settings › Repositories, its name stays taken, and it counts toward storage until it's gone for good\./,
    );
  });

  void test("leaving a repository, and an organization: asked first, with what goes, and refused in words (githost#827)", async () => {
    if (server === undefined) throw new Error("the workers aren't up");
    const ns = await server.getDurableObjectNamespace(
      "TenantDomain",
      "githost-web",
    );
    const put = async (path: string, body: unknown) => {
      const r = await ns
        .get(ns.idFromName("t1"))
        .fetch(`https://tenant${path}`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
      assert.equal(r.status, 204);
    };
    const yours = (sources: readonly object[]) => put("/__yours", sources);
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await (await fetch(`${base}${path}`, { headers: { cookie } })).text())
        .replaceAll("&#39;", "'")
        .replaceAll("&amp;", "&");
    const words = (html: string) =>
      html.replace(/<[^>]*>/g, "").replace(/\s+/g, " ");
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: { cookie, origin: base },
        redirect: "manual",
      });
    const where = (r: Response) =>
      decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    const P = "/acceptance/atlas/people";
    try {
      // Given directly, with nothing else: they may leave, and lose it all.
      await yours([{ kind: "direct", role: "write" }]);
      const own = await get(P);
      assert.match(words(own), /You have Write, given to you directly\./);
      assert.match(own, /href="[^"]*\/people\?confirm=leave#leave"/);
      const asks = words(await get(`${P}?confirm=leave`));
      assert.match(asks, /Leave acceptance\/atlas\?/);
      assert.match(asks, /Your agents lose their roles here too\./);
      // A team's role is left once their own is gone, and the question says which.
      await yours([
        { kind: "direct", role: "write" },
        { kind: "team", team: "core", role: "read" },
      ]);
      assert.match(
        words(await get(`${P}?confirm=leave`)),
        /You'd still have Read through the core team\.\s*Keys you saved/,
      );
      // Only a team's or the organization's: it's said, and there's nothing here to leave.
      await yours([{ kind: "org", role: "read" }]);
      const through = await get(`${P}?confirm=leave`);
      assert.match(words(through), /You have Read as a member of acceptance\./);
      // Where every member has Admin, a member still isn't an owner.
      await yours([{ kind: "org", role: "admin" }]);
      assert.match(
        words(await get(P)),
        /You have Admin as a member of acceptance\./,
      );
      assert.doesNotMatch(through, /confirm=leave#leave|id="leave"/);
      // One sentence: the row lays out its children in a column, so its link would be a line of its own.
      assert.match(
        through,
        /class="set-row-main"[^>]*><p[^>]*>You have Read[^<]*To give it up, <a [^>]*>leave acceptance<\/a>\.<\/p>/,
      );
    } finally {
      await yours([{ kind: "org", owns: true, role: "admin" }]);
    }
    assert.equal(
      where(await post(P, { action: "leave" })),
      "/settings/repositories?left=acceptance/atlas",
    );
    await failRead("t1", "DELETE", "/reach/access/7/101", 403);
    try {
      assert.match(
        where(await post(P, { action: "leave" })),
        /people\?failed=/,
      );
    } finally {
      await failRead("t1", "DELETE", "/reach/access/7/101", null);
    }
    assert.match(
      words(await get("/settings/repositories?left=acceptance/atlas")),
      /You left\. You no longer have a role of your own on acceptance\/atlas\.[\s\S]*Shared with you/,
    );
    // An organization's only owner is told why they can't leave it, and isn't asked.
    const only = await get("/orgs/acceptance/people?confirm=leave");
    assert.match(
      words(only),
      /You're the only owner of acceptance\. To leave it, make somebody else an owner first\./,
    );
    assert.doesNotMatch(only, /id="leave"/);
    // With another owner she may, and she has codespaces on its repositories, so the question says they close.
    await put("/__grace-owns", true);
    try {
      const leaving = words(await get("/orgs/acceptance/people?confirm=leave"));
      assert.match(leaving, /Leave acceptance\?/);
      assert.match(leaving, /Your codespaces on its private and internal/);
      assert.match(
        leaving,
        /acceptance's agents that you made will stop until an owner takes the agents over\. That owner gets the agents' files, and can ask the agents what you told them\./,
      );
    } finally {
      await put("/__grace-owns", false);
    }
  });

  void test("deleted repositories are listed to their owner and restored on the Repo object", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const where = (r: Response) =>
      decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    // ada's own: old-notes, with Restore… behind its confirmation.
    const mine = await get("/settings/repositories");
    assert.match(mine, /ada\/old-notes/);
    // What others shared with her comes first; how long deleted ones are kept is said with them.
    assert.match(
      mine,
      /id="shared-h"[\s\S]*id="deleted-h"[\s\S]*restorable for 90 days/,
    );
    assert.match(mine, /Restorable until<\/dt><dd[^>]*><time/);
    assert.doesNotMatch(mine, /acceptance\/retired/);
    // It says who gets access back before anybody presses, by role.
    const question = await get("/settings/repositories?confirm=restore&id=11");
    assert.match(question, /Restore ada\/old-notes\?/);
    const said = question.replace(/<[^>]*>/g, "").replace(/&#39;/g, "'");
    assert.match(said, /These get their access back:/);
    assert.match(said, /Write: grace and [^.]*scout[^.]*\./);
    assert.match(said, /Read: hopper and 1 more\./);
    assert.match(said, /Everyone: it's public, so anyone can read it\./);
    assert.match(said, /Invited: one person or agent, whose invitation/);
    assert.match(
      said,
      /Agents: the 2 with a role on all of ada's repositories\./,
    );
    const orgs = (
      await get("/orgs/acceptance/settings/repositories?confirm=restore&id=12")
    ).replace(/<[^>]*>/g, "");
    assert.match(orgs, /Maintain: the Core team\./);
    assert.match(orgs, /Read: every member of acceptance\./);
    assert.doesNotMatch(orgs, /anyone can read it/);
    const back = await post("/settings/repositories", {
      action: "restore",
      id: "11",
    });
    assert.equal(where(back), "/settings/repositories?restored=ada/old-notes");
    // The flash links to the repository.
    assert.match(
      await get("/settings/repositories?restored=ada/old-notes"),
      /<a href="\/ada\/old-notes">ada\/old-notes<\/a> is back as it was/,
    );
    // The org's, for its owners; a delete still settling says so, as attention: it's expected.
    const org = await get("/orgs/acceptance/settings/repositories");
    assert.match(org, /acceptance\/retired/);
    const settling = where(
      await post("/orgs/acceptance/settings/repositories", {
        action: "restore",
        id: "12",
      }),
    );
    assert.match(settling, /settling=1/);
    assert.match(
      await get(settling.replace(/^https?:\/\/[^/]+/, "")),
      /flash-attention[\s\S]*It.s still being deleted\. Try again in a minute\./,
    );
    assert.match(
      await get("/orgs/acceptance/settings"),
      /href="\/orgs\/acceptance\/settings\/repositories"/,
    );
    // Delete for good: offered beside Restore…, behind a confirmation that asks for the name typed.
    assert.match(mine, /Delete for good…/);
    const asking = await get("/settings/repositories?confirm=purge&id=11");
    assert.match(asking, /Delete ada\/old-notes for good\?/);
    assert.match(asking, /Its storage stops counting/);
    assert.match(
      asking,
      /To confirm, type <strong class="mono"[^>]*>ada\/old-notes<\/strong>/,
    );
    const purge = (verify: string) =>
      post("/settings/repositories", {
        action: "purge",
        id: "11",
        name: "old-notes",
        verify,
      });
    const typo = where(await purge("ada/old-note"));
    assert.equal(
      typo,
      "/settings/repositories?confirm=purge&id=11&typed=ada/old-note#purge",
    );
    assert.match(
      await get(
        "/settings/repositories?confirm=purge&id=11&typed=ada%2Fold-note",
      ),
      /value="ada\/old-note" aria-invalid="true" aria-describedby="purge-verify-wrong"[\s\S]*id="purge-verify-wrong"[^>]*>That isn.t its name\./,
    );
    const gone = await purge("ada/old-notes");
    assert.equal(where(gone), "/settings/repositories?purged=ada/old-notes");
    // It says so, and leaves it out, though the directory lists it until its delete settles.
    const after = await (
      await fetch(`${base}/settings/repositories?purged=ada%2Fold-notes`, {
        headers: {
          cookie: `githost_session=${SESSION}; ${(gone.headers.get("set-cookie") ?? "").split(";")[0] ?? ""}`,
        },
      })
    ).text();
    assert.match(
      after,
      /Deleted for good\.[\s\S]*ada\/old-notes is gone\. Its storage no longer counts/,
    );
    assert.doesNotMatch(after, /confirm=purge&(amp;|#38;)?id=11/);
    // A link anyone could write hides nothing.
    const link = await get("/settings/repositories?purged=ada%2Fold-notes");
    assert.doesNotMatch(link, /Deleted for good\./);
    assert.match(link, /confirm=purge&(amp;|#38;)?id=11/);
    // An organization's administrator who isn't its owner is told who may.
    assert.match(
      where(
        await post("/orgs/acceptance/settings/repositories", {
          action: "purge",
          id: "12",
          name: "retired",
          verify: "acceptance/retired",
        }),
      ),
      /failed=Only acceptance's owners can delete its repositories for good\./,
    );
  });

  void test("an org's issue types are listed to its owners, and each form is one Tenant write", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const where = (r: Response) =>
      decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    const page = await get("/orgs/acceptance/settings/issue-types");
    assert.match(page, /<h1[^>]*>Issue types<\/h1>/);
    assert.match(page, /Task[\s\S]*A specific piece of work/);
    assert.match(page, /Bug<\/span>\s*<span[^>]*>Disabled<\/span>/);
    // Each row's buttons name their type to a screen reader.
    assert.match(page, />Enable<span class="sr-only"[^>]*> Bug<\/span>/);
    assert.match(page, /Add type/);
    assert.match(
      await get("/orgs/acceptance/settings"),
      /href="\/orgs\/acceptance\/settings\/issue-types"/,
    );
    const made = where(
      await post("/orgs/acceptance/settings/issue-types", {
        action: "create",
        name: "Feature",
        description: "",
        color: "blue",
      }),
    );
    assert.match(made, /done=Feature added\./);
    const refused = where(
      await post("/orgs/acceptance/settings/issue-types", {
        action: "create",
        name: "Task",
        color: "",
      }),
    );
    assert.match(refused, /failed=an issue type named Task exists/);
    assert.match(
      where(
        await post("/orgs/acceptance/settings/issue-types", {
          action: "enable",
          id: "2",
          name: "Bug",
          description: "",
          color: "red",
        }),
      ),
      /done=Bug enabled\./,
    );
    assert.match(
      where(
        await post("/orgs/acceptance/settings/issue-types", {
          action: "delete",
          id: "1",
          name: "Task",
        }),
      ),
      /done=Task deleted\./,
    );
  });

  void test("a branch rule reads and writes the Repo object's protection, keeping the rest of the rule", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: [string, string][]) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const where = (r: Response) =>
      decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    const main = await get("/acceptance/atlas/settings/branches/main");
    // Its own rule: test required, from githost's runner; build offered as a workflow job, lint
    // (someone's report) isn't.
    assert.match(main, /What a change must meet to land/);
    assert.match(main, /name="check" value="test"/);
    assert.match(main, /<option value="runner" selected/);
    assert.match(main, /<option value="build"/);
    assert.doesNotMatch(main, /<option value="lint"/);
    // Adding build keeps the rule's reviews and bypass team (the stand-in refuses a rule that
    // loses them) and starts build as githost's.
    assert.match(
      where(
        await post("/acceptance/atlas/settings/branches/main", [
          ["check", "test"],
          ["source:test", "runner"],
          ["context", "build"],
          // As the page sends it: the up-to-date box as it was drawn, left alone.
          ["strict_was", "off"],
          ["action", "add"],
        ]),
      ),
      /done=build is required, and githost runs it/,
    );
    // A branch no rule covers: a new rule.
    const fresh = await get("/acceptance/atlas/settings/branches/release/*");
    assert.match(fresh, /Not protected yet/);
    assert.match(
      where(
        await post("/acceptance/atlas/settings/branches/release/*", [
          ["strict_was", "off"],
          ["action", "save"],
        ]),
      ),
      /done=release\/\* is protected\./,
    );
    // A job of a workflow file's that has made no check here is githost's to run all the same.
    assert.match(fresh, /<option value="docs"/);
    assert.match(
      where(
        await post("/acceptance/atlas/settings/branches/release/*", [
          ["strict_was", "off"],
          ["action", "add"],
          ["context", "docs"],
        ]),
      ),
      /done=docs is required, and githost runs it/,
    );
    // Made by naming a check, it says what else it asks for, which nobody chose.
    assert.match(
      where(
        await post("/acceptance/atlas/settings/branches/release/*", [
          ["strict_was", "off"],
          ["action", "add"],
          ["context", "build"],
        ]),
      ),
      /done=build is required.*This new rule also asks for a pull request with 1 approval, .*choose no approval needed below\./,
    );
    // New branches under the rule: refused only when its box is ticked, and the page says what leaving it off costs.
    assert.match(fresh, /name="blockCreations"(?![^>]*\bchecked\b)[^>]*>/);
    assert.match(fresh, /commits nobody has reviewed/);
    assert.match(
      where(
        await post("/acceptance/atlas/settings/branches/release/*", [
          ["action", "lands"],
          ["lands", "1"],
          ["dismissStale_was", "on"],
          ["dismissStale", "on"],
          ["lastPush_was", "off"],
          ["codeOwners_was", "off"],
          ["conversations_was", "off"],
          ["blockCreations_was", "off"],
          ["blockCreations", "on"],
          ["refuseForce_was", "on"],
          ["refuseForce", "on"],
          ["refuseDelete_was", "on"],
          ["refuseDelete", "on"],
          ["linearHistory_was", "off"],
          ["lock_was", "off"],
        ]),
      ),
      /done=release\/\* is protected\./,
    );
    // A pattern that covers main too: main's rule holds it as well, and the page says so. What it leaves out is one a line.
    const broad = await get("/acceptance/atlas/settings/branches/**");
    assert.match(broad, /Another rule counts here too\./);
    assert.match(
      broad,
      /The rule for main covers some of the same branches, and a change to those has to meet both\./,
    );
    assert.doesNotMatch(main, /counts? here too/);
    assert.match(broad, /<textarea id="except"/);
    assert.doesNotMatch(main, /<textarea id="except"/);
    assert.match(
      where(
        await post("/acceptance/atlas/settings/branches/**", [
          ["except", "wip/*\r\nmain\r\n"],
          ["action", "except"],
        ]),
      ),
      /done=\*\* is protected\./,
    );
    // A form that lost its boxes would read as turning them all off: it changes nothing, and says so.
    const lost = await post("/acceptance/atlas/settings/branches/release/*", [
      ["action", "lands"],
      ["lands", "1"],
      ["lock", "on"],
    ]);
    assert.equal(lost.headers.get("location"), null);
    assert.match(await lost.text(), /came without all its boxes/);
    // Deleting is offered for a rule of its own, and asks first with what anyone who can write could then do.
    assert.doesNotMatch(fresh, /Delete this rule/);
    assert.match(
      await get("/acceptance/atlas/settings/branches/main?confirm=delete"),
      /Delete the rule for main\?[\s\S]*Anyone who can write here, agents included, can then [^.]*\. Pull requests set to merge/,
    );
    // Turning it off asks first, and says how many branches it covers; one that's off says so first, with the way back.
    const said = (html: string) =>
      html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
    assert.match(main, /href="[^"]*\?confirm=off#off"/);
    assert.match(
      said(await get("/acceptance/atlas/settings/branches/main?confirm=off")),
      /Turn off the rule for main\?.*Anyone who can write here, agents included, can then [^.]*\. Pull requests set to merge when they(?:'|&#39;)re ready stop waiting for what this rule asks\. Some may merge at once, and turning the rule on again undoes none of that\. The rule is kept as it is/,
    );
    assert.match(
      where(
        await post("/acceptance/atlas/settings/branches/main", [
          ["action", "off"],
        ]),
      ),
      /done=This rule is off\./,
    );
    const off = await get("/acceptance/atlas/settings/branches/spell/*");
    assert.match(off, /name="action" value="on"/);
    assert.doesNotMatch(off, /confirm=off/);
    assert.match(
      said(off),
      /This rule is off\. Turned off by \S+ .*Nothing in it holds spell\/\* until it(?:'|&#39;)s turned on\./,
    );
    // A repository still on an older release takes the write and leaves the rule on: it isn't said to be off.
    assert.match(
      where(
        await post("/acceptance/atlas/settings/branches/spell/*", [
          ["action", "off"],
        ]),
      ),
      /failed=The rule for spell\/\* is still on: githost is being updated\./,
    );
    // Auto-merge that could never land says it's off and why, whatever refused it, and names nobody.
    const samples = said(await get("/-/ui"));
    assert.match(
      samples,
      /Auto-merge was turned off ?protected: merge commits are not allowed on main/,
    );
    assert.doesNotMatch(samples, /refused by a push hook/);
    assert.match(samples, /There(?:'|&#39;)s no way to merge it here:/);
    // Who opened it and works alone is told what to change; on every other box, nothing of it.
    assert.equal(
      samples.split("so your own approval can").length - 1,
      2,
      "in one box, drawn in light and in dark",
    );
    assert.match(samples, /set the rule to need no approval/);
    // Turning on a rule somebody deleted meanwhile protects nothing, and says so.
    assert.match(
      where(
        await post("/acceptance/atlas/settings/branches/gone", [
          ["action", "on"],
        ]),
      ),
      /failed=The rule for gone was deleted, so it can't be turned on\. Nothing protects gone now\./,
    );
    // Its page for whoever can read here says the same.
    assert.match(
      said(await get("/acceptance/atlas/rules")),
      /spell\/\* ?Off.*This rule is off: until it(?:'|&#39;)s turned on, none of this is asked\./,
    );
    const list = said(await get("/acceptance/atlas/settings/branches"));
    assert.match(list, /2 rules, 1 off/);
    assert.match(
      list,
      /spell\/\* ?Off ?.*Off, so it holds nobody\. When it(?:'|&#39;)s on:/,
    );
  });

  void test("a repository's Access settings read and change its owner's Tenant: grants, invitations, teams", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (form: Record<string, string>) =>
      fetch(`${base}/acceptance/atlas/settings/access`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const where = (r: Response) =>
      decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    const page = await get("/acceptance/atlas/settings/access");
    // scout's direct grant, limited to feature branches; builder-1's and hopper's invitations;
    // the core team; the org's other team offered.
    assert.match(page, /acceptance\/scout/);
    assert.match(page, /Limited to <span[^>]*>branches under feature\/</);
    // Who can push to main isn't everyone who can write: scout can't, and those who can are a press away.
    assert.match(
      page.replace(/<[^>]+>/g, "").replace(/\s+/g, " "),
      /\d+ can push to main\. 1 other can write, but only to other branches\. See who\./,
    );
    const pushers = await get("/acceptance/atlas/settings/access?main=1");
    assert.match(pushers, /\d+ can push to <code[^>]*>main</);
    assert.doesNotMatch(pushers, /class="set-name"[^>]*>acceptance\/scout</);
    // The folders and files it may change, too, and Change starts from them: saving the form sends
    // the grant whole, so a limit it didn't show would be lifted.
    assert.match(
      page,
      /, changing only <code[^>]*>docs\/<\/code>, <code[^>]*>AGENTS\.md<\/code>/,
    );
    assert.match(
      await get("/acceptance/atlas/settings/access?edit=acceptance/scout"),
      /name="paths"[^>]*>docs\/\nAGENTS\.md<\/textarea>/,
    );
    // An agent says who made it and for whom it acts. That person has no access here, so neither does
    // it: that leads, in place of the role it was given.
    assert.match(
      page,
      /label-attention[^>]*>no access<\/span><\/p>\s*<p[^>]*>Made by <a href="[^"]*scout"[^>]*>acceptance\/scout<\/a> for <a href="\/hopper"[^>]*>hopper<\/a>, and given Write\. acceptance\/lookout can(?:'|&#39;)t open this repository until hopper has a role here too\. <a href="[^"]*add=1&(?:amp;|#38;)?login=hopper"[^>]*>Add hopper<\/a>/,
    );
    // Sent here for one agent: its login is in the form, or its access is there to change if it has some.
    assert.match(
      await get("/acceptance/atlas/settings/access?add=1&login=ada%2Fscribe"),
      /<h2 id="grant-h"[^>]*>Add users or agents<\/h2>[\s\S]*id="grant-login"[^>]*value="ada\/scribe"/,
    );
    assert.match(
      await get(
        "/acceptance/atlas/settings/access?add=1&login=acceptance%2Fscout",
      ),
      /<h2 id="grant-h"[^>]*>Change acceptance\/scout(?:'|&#39;)s access<\/h2>/,
    );
    // Another owner's agent with nothing here yet is invited, and its person accepts for it.
    const invitedAgent = await post({
      action: "add",
      login: "ada/builder-1",
      permission: "triage",
      patterns: "",
      paths: "",
    });
    assert.equal(invitedAgent.status, 303);
    assert.match(
      decodeURIComponent(
        (invitedAgent.headers.get("location") ?? "").replaceAll("+", " "),
      ),
      /done=ada\/builder-1 is invited as Triage\. ada accepts for it\./,
    );
    // One its person brought, writing here: who, and that it's held to them; changing it makes it an
    // administrator's, and removing it holds.
    assert.match(
      page,
      /ada\/ledger-bot<\/a>[\s\S]*?Brought here by <a[^>]*>ada<\/a>, who can write here\. It(?:'|&#39;)s held to what they may do here\. Its reviews count as ada(?:'|&#39;)s, so neither(?:'|&#39;)s approval counts on the other(?:'|&#39;)s work\./,
    );
    assert.match(
      await get("/acceptance/atlas/settings/access?edit=ada%2Fledger-bot"),
      /ada brought it here\. Once you save a role, it(?:'|&#39;)s an administrator(?:'|&#39;)s to change/,
    );
    assert.match(
      await get(
        "/acceptance/atlas/settings/access?confirm=remove&login=ada%2Fledger-bot",
      ),
      /It stays off: ada can(?:'|&#39;)t bring it back, and only an administrator can give it a role here again\./,
    );
    // Another is shut out, to let back in.
    assert.match(page, /aria-label="Remove acceptance\/lookout's access"/);
    // The visible words lead the name (WCAG 2.5.3); whose is said to screen readers after them.
    assert.match(
      page,
      /Let back in…<span class="sr-only"[^>]*> acceptance\/courier<\/span>/,
    );
    const shutting = await get(
      "/acceptance/atlas/settings/access?confirm=remove&login=acceptance%2Flookout",
    );
    assert.match(shutting, /any agent it made lose access here at once/);
    // The keys it gave and saved, a page at a time: what's unticked goes, and the question asks about the rest.
    const use = `7.2.${String(2 ** 40 + 1)}`;
    assert.match(shutting, new RegExp(`name="stays" value="${use}"`));
    assert.match(shutting, /name="keys_next" value="2\.5"/);
    const next = where(
      await post({
        action: "keys-next",
        login: "acceptance/lookout",
        shown: use,
        keys_next: "2.5",
      }),
    );
    assert.match(next, /confirm=remove&login=acceptance\/lookout&keys=2\.5/);
    const rest = await get(
      "/acceptance/atlas/settings/access?confirm=remove&login=acceptance%2Flookout&keys=2.5",
    );
    assert.match(rest, /name="stays" value="7\.3\.workflows"/);
    assert.doesNotMatch(rest, /name="keys_next"/);
    assert.match(
      where(
        await post({
          action: "remove",
          login: "acceptance/lookout",
        }),
      ),
      /done=acceptance\/lookout can't work here anymore\./,
    );
    assert.match(
      await get("/acceptance/atlas/settings/access?edit=acceptance%2Fcourier"),
      /Let acceptance\/courier back in<\/h2>/,
    );
    // Once somebody's own role is taken away, the page says whether anything else still lets them in, as it is now
    // (githost#1071): grace gets in through core, and hopper no way at all.
    const answerTo = async (form: Record<string, string>): Promise<string> => {
      const r = await post(form);
      const stamped = /githost_flash=[^;]*/.exec(
        r.headers.get("set-cookie") ?? "",
      )?.[0];
      const shown = await fetch(
        new URL(r.headers.get("location") ?? "", base),
        { headers: { cookie: `${cookie}; ${stamped ?? ""}` } },
      );
      return (await shown.text())
        .replaceAll(/<[^>]+>/g, "")
        .replaceAll("&#39;", "'")
        .replaceAll(/\s+/g, " ");
    };
    assert.match(
      await answerTo({ action: "remove", login: "grace" }),
      /grace still has Write here\. The role grace was given here is gone\. What's left comes from the core team and acceptance's base permissions\./,
    );
    assert.match(
      await answerTo({ action: "remove", login: "hopper" }),
      /Done\. hopper (can't open this repository|has no role here) anymore\./,
    );
    assert.match(
      await answerTo({ action: "remove-team", team: "core" }),
      /Everyone in acceptance still has Read here\. The team's role here is gone\./,
    );
    // Everyone who can reach it, by role, whatever way they came by it: grace by her team, with nothing to press here.
    assert.match(
      page,
      /class="sheet-group-h"[^>]*>Write<[\s\S]*grace<\/a>[\s\S]*?Through the <a[^>]*>core<\/a> team/,
    );
    assert.doesNotMatch(page, /aria-label="Remove grace's access"/);
    // The heading says what they can do; a row says only what's narrower than that.
    const teamsFrom = page.indexOf('id="teams-h"');
    assert.ok(teamsFrom > 0);
    assert.doesNotMatch(page.slice(0, teamsFrom), /pushes to any branch/);
    assert.match(page.slice(0, teamsFrom), />\s*Limited to </);
    // One of them, by name, and nobody else.
    const found = await get(
      "/acceptance/atlas/settings/access?find=acceptance%2Fscout",
    );
    assert.match(found, /aria-label="Change acceptance\/scout's access"/);
    assert.doesNotMatch(found, /grace<\/a>/);
    assert.match(
      await get("/acceptance/atlas/settings/access?find=zzz"),
      /Nobody with “zzz” in their login can reach this repository\./,
    );
    assert.match(page, /2 waiting to accept/);
    assert.match(page, /hopper/);
    // builder-1 is ada's, who has no role here: it can do nothing until they have, and here's how to give one.
    assert.match(
      page,
      /ada\/builder-1 can(?:'|&#39;)t open this repository until ada has a role here too\. <a href="[^"]*add=1&(?:amp;|#38;)?login=ada"[^>]*>Add ada<\/a>/,
    );
    // The stand-in's invitations are dated past their expiry: said as attention, not "Expires".
    assert.match(page, /label-attention[^>]*>Expired</);
    assert.match(page, /Expired<\/dt><dd[^>]*><time/);
    assert.doesNotMatch(page, /Expires<\/dt>/);
    assert.match(page, /set-name"[^>]*>Core<\/span> <span[^>]*>team/);
    assert.match(page, /Write<\/span> · pushes to any branch/);
    assert.match(page, /<option value="reviewers"[^>]*>Reviewers/);
    assert.doesNotMatch(page, /<option value="core"/);
    // An agent is granted at once; a person is invited, with their limits.
    assert.match(
      where(
        await post({
          action: "add",
          login: "ada/builder-1",
          permission: "push",
          patterns: "",
          paths: "",
        }),
      ),
      /done=ada\/builder-1 can now reach the repository as Write\./,
    );
    assert.match(
      where(
        await post({
          action: "add",
          login: "hopper",
          permission: "push",
          patterns: "refs/heads/hopper/*",
          paths: "",
        }),
      ),
      /done=hopper is invited as Write, to this repository and nothing else of acceptance's\. They can reach it once they accept\. Their pushes are limited from then, while nothing else lets them write here\./,
    );
    // Under Invited, however far down that is, and on the answer to inviting somebody: where they accept, to send them.
    assert.match(
      await get("/acceptance/atlas/settings/access"),
      /id="accept-url"[^>]*value="[^"]*\/atlas\/invitations"/,
    );
    // Somebody already in the organization gets it at once, as over the API (githost#1064), so it opens on the least.
    const adding = await get("/acceptance/atlas/settings/access?add=1");
    assert.match(adding, /name="permission" value="pull" checked/);
    assert.match(
      adding,
      /A member of acceptance, or an agent of acceptance(?:'|&#39;)s or yours, gets the role at once/,
    );
    assert.match(
      where(
        await post({
          action: "add",
          login: "grace",
          permission: "push",
          patterns: "",
          paths: "",
        }),
      ),
      /done=grace can now reach the repository as Write\./,
    );
    // An organization's own agent is given a role as anyone else is.
    const lookout = {
      action: "add",
      login: "acceptance/lookout",
      patterns: "",
      paths: "",
    };
    assert.match(
      where(await post({ ...lookout, permission: "pull" })),
      /done=acceptance\/lookout can now reach the repository as Read\./,
    );
    // A role sent without its limits isn't taken as having none.
    assert.match(
      where(
        await post({
          action: "change",
          login: "acceptance/scout",
          permission: "push",
        }),
      ),
      /failed=That form had no branches or folders, so nothing changed\./,
    );
    assert.match(
      where(await post({ action: "remove", login: "acceptance/scout" })),
      /done=acceptance\/scout can't work here anymore\./,
    );
    assert.match(
      where(await post({ action: "cancel-invite", id: "11", login: "hopper" })),
      /done=hopper's invitation is canceled\./,
    );
    assert.match(
      where(
        await post({
          action: "add-team",
          team: "reviewers",
          permission: "pull",
        }),
      ),
      /done=The reviewers team now has Read\./,
    );
    assert.match(
      where(await post({ action: "remove-team", team: "core" })),
      /goneteam=core&done=The core team no longer has a role here\./,
    );
  });

  void test("a repository's invitation page answers the viewer's agents' invitations on its owner's Tenant", async () => {
    const cookie = `githost_session=${SESSION}`;
    const page = await (
      await fetch(`${base}/acceptance/atlas/invitations`, {
        headers: { cookie },
      })
    ).text();
    // builder-1's, which ada answers; hopper's isn't hers, and org invitations aren't this page's.
    assert.match(page, /Invitation to atlas/);
    assert.match(
      page,
      /invited <strong[^>]*>builder-1<\/strong> to write to <strong[^>]*>atlas/,
    );
    assert.match(page, /You can accept for <strong[^>]*>builder-1/);
    assert.match(
      page,
      /Once it is, builder-1 can do no more here than you can\./,
    );
    assert.match(page, /value="accept"/);
    assert.doesNotMatch(page, /hopper/);
    assert.doesNotMatch(page, /scout/);
    const post = (action: string, id: string) =>
      fetch(`${base}/acceptance/atlas/invitations`, {
        method: "POST",
        body: new URLSearchParams({ action, id, invitee: "ada/builder-1" }),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const where = (r: Response) =>
      decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    const accepted = await post("accept", "10");
    assert.equal(accepted.status, 303);
    assert.match(
      where(accepted),
      /^\/acceptance\/atlas\?done=builder-1 is now a collaborator on atlas\./,
    );
    const declined = await post("decline", "10");
    assert.match(
      where(declined),
      /^\/notifications\?done=Declined builder-1's invitation to atlas\./,
    );
    const expired = await post("accept", "12");
    assert.match(
      where(expired),
      /withdrawn, has expired, or was already answered/,
    );
    // A repository the directory doesn't name: nothing to answer.
    const none = await fetch(`${base}/acceptance/nothing/invitations`, {
      headers: { cookie },
    });
    assert.equal(none.status, 404);
    assert.match(await none.text(), /No invitation here/);
  });

  void test("an org's invitation page answers the viewer's own agents' invitations on its Tenant", async () => {
    const cookie = `githost_session=${SESSION}`;
    const page = await (
      await fetch(`${base}/orgs/acceptance/invitation`, { headers: { cookie } })
    ).text();
    // builder-1 is ada's; scout's invitation and hopper's aren't hers to answer.
    assert.match(page, /invited <strong[^>]*>builder-1<\/strong> to join/);
    assert.match(page, /grace/);
    // An agent doesn't join by invitation: its person is told so first, and offered only Decline.
    assert.match(page, /class="flash flash-attention/);
    assert.match(page, /builder-1 can't join acceptance by invitation/);
    assert.doesNotMatch(page, /value="accept"/);
    assert.doesNotMatch(page, /scout/);
    assert.doesNotMatch(page, /hopper/);
    const post = (action: string, id: string) =>
      fetch(`${base}/orgs/acceptance/invitation`, {
        method: "POST",
        body: new URLSearchParams({ action, id, invitee: "ada/builder-1" }),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const where = (r: Response) =>
      decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    // An invitation waiting shows on the viewer's organizations, with who sent it and a way to answer.
    const orgs = await (
      await fetch(`${base}/orgs`, { headers: { cookie } })
    ).text();
    assert.match(orgs, /grace<\/a> invited you as an owner/);
    assert.match(orgs, /href="\/orgs\/acceptance\/invitation"/);
    // Accepting her own leads to the organization's page, which says she's in.
    const joined = await fetch(`${base}/orgs/acceptance/invitation`, {
      method: "POST",
      body: new URLSearchParams({ action: "accept", id: "21", invitee: "ada" }),
      headers: {
        cookie,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    const joinedStamp = /githost_flash=([^;]*)/.exec(
      joined.headers.get("set-cookie") ?? "",
    )?.[1];
    const opened = await (
      await fetch(new URL(joined.headers.get("location") ?? "", base), {
        headers: { cookie: `${cookie}; githost_flash=${joinedStamp}` },
      })
    ).text();
    assert.ok(
      /You.{1,6}re now a member of acceptance\./.test(opened),
      "the organization's page says she joined",
    );
    const accepted = await post("accept", "8");
    assert.equal(accepted.status, 303);
    assert.match(
      where(accepted),
      /builder-1 can't join acceptance: an agent isn't invited to an organization\. An owner of acceptance who owns it adds it/,
    );
    // The stop reads as attention, not danger.
    const stop = await (
      await fetch(new URL(accepted.headers.get("location") ?? "", base), {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(stop, /class="flash flash-attention/);
    const declined = await post("decline", "8");
    assert.equal(declined.status, 303);
    assert.match(
      where(declined),
      /^\/notifications\?done=Declined builder-1's invitation to acceptance/,
    );
    // One the Tenant no longer has.
    const gone = await post("accept", "70");
    assert.match(
      where(gone),
      /withdrawn, has expired, or was already answered/,
    );
  });

  void test("a repository's secrets pages name its organization's that come there, and which of its own is used instead", async () => {
    const page = async (path: string) => {
      const res = await fetch(base + path, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
      assert.equal(res.status, 200, path);
      return (await res.text()).replaceAll("&#39;", "'");
    };
    const jobs = await page("/acceptance/atlas/settings/secrets/actions");
    assert.match(jobs, /Organization secrets/);
    assert.match(jobs, /Set by acceptance\. Jobs in this repository/);
    assert.match(jobs, /PAGERDUTY_INTEGRATION_KEY_FOR_ESCALATIONS/);
    assert.match(
      jobs,
      /Not used here: this repository has its own NPM_TOKEN\./,
    );
    assert.match(jobs, /1 not used here/);
    // An owner of the organization is given the way to change them.
    assert.match(
      jobs,
      /href="\/orgs\/acceptance\/settings\/secrets\/actions"[^>]*>Manage acceptance's secrets</,
    );
    // What deleting the repository's own leaves its jobs with.
    assert.match(
      await page(
        "/acceptance/atlas/settings/secrets/actions?confirm=delete&name=NPM_TOKEN",
      ),
      /Jobs that start from now on get acceptance's NPM_TOKEN instead/,
    );
    // Before and after a delete: what's still running with it, where to stop that, and what ends every copy (#902).
    for (const query of [
      "?confirm=delete&name=NPM_TOKEN",
      "?did=deleted&secret=NPM_TOKEN",
    ]) {
      const left = await page(
        `/acceptance/atlas/settings/secrets/actions${query}`,
      );
      assert.match(
        left,
        /A job already running with it keeps it until it ends\./,
        query,
      );
      assert.match(left, /href="\/acceptance\/atlas\/actions"[^>]*>Actions</);
      assert.match(
        left,
        /If its value leaked, end it at its service(?: too)?\./,
      );
    }
    const gone = await page(
      "/acceptance/atlas/settings/secrets/codespaces?did=deleted&secret=GONE_TOKEN",
    );
    // The agents that may still have it are named, by the repository each machine was started for, asked or done.
    const named = (html: string): string[] =>
      [...html.matchAll(/<(?:p|li) class="copies"[^>]*>.*?<\/(?:p|li)>/gs)].map(
        ([line]) => line.replaceAll(/<[^>]+>/g, "").replaceAll(/\s+/g, " "),
      );
    const asked = await page(
      "/acceptance/atlas/settings/secrets/codespaces?confirm=delete&name=NPM_TOKEN",
    );
    for (const lines of [named(gone), named(asked)]) {
      const said = lines.join("\n");
      assert.match(
        said,
        /started for this repository, so they probably have it: acceptance\/keeper, acceptance\/going-down, acceptance\/made-since, acceptance\/just-ended \(session over\)\.\n/,
      );
      assert.match(
        said,
        /not started for any one repository, so they could have it: acceptance\/wanderer\.\n/,
      );
      // Not up, or started for another repository.
      assert.doesNotMatch(
        said,
        /night-watch|in-line|resting|elsewhere|long-failed/,
      );
    }
    // Whoever was on when it was deleted and is off by now is still named, to be asked about files (#1072): as it's
    // deleted, and for the day after. Not one that was off before, or that was started for another repository.
    for (const query of ["?did=deleted&secret=LEAKED_TOKEN", ""]) {
      const lines = named(
        await page(`/acceptance/atlas/settings/secrets/codespaces${query}`),
      ).join("\n");
      assert.match(
        lines,
        /Those named above, and those off since: acceptance\/(?:dozed-off, acceptance\/went-off|went-off, acceptance\/dozed-off)\.\nThere may be more that went off since\. See all of acceptance's agents\.\n/,
        query,
      );
      assert.doesNotMatch(lines, /night-watch|resting|off-elsewhere/, query);
    }
    // Who else could have it, what takes it from one, and what a copy there may outlive: once it's deleted. The question
    // only says that there's more to come, so its button isn't pushed off a phone's screen.
    const after = named(gone).join("\n");
    assert.match(
      after,
      /Not named here, but could have it: agents of other owners who can write here, agents that have just been retired, and any agent working in one of those codespaces, if it works on acceptance\/atlas\. Agents that are asleep wake without it\./,
    );
    // One in a codespace has its goal's repository's, wherever the codespace is.
    assert.match(
      after,
      /Stop the codespaces already running\. Find them in acceptance's settings\./,
    );
    // What finishes it comes first, and the rest is an order to go in until then (#1072).
    assert.match(
      after,
      /end it at its service\. Once it's ended there, no copy of it works, .*and you're finished\..*\nEnded it there\? Then you can skip the rest\..* in this order:\nEnd the agents.*\nThen ask each agent about files\..*\nStop the codespaces/s,
    );
    assert.match(
      after,
      /Open each one and press Renew, End session or Stop\. A renewed agent goes on with its work without it\.\n.*A renewed agent's machine stays on,.* and the agent isn't named here anymore when you open this page again\./s,
    );
    // A real agent's file was there again after each of the three (seen on githost.ai, #902).
    assert.match(
      after,
      /A file it saved it in comes back each time the agent starts, even after Renew, End session or Stop\. Write to the agent, which starts it again if it isn't running\. If somebody stopped it, press Start it again on its page first\.\n.*If the file was in a repository, the value may be on a branch there too: what to do\./s,
    );
    const before = named(asked).join("\n");
    assert.match(
      before,
      /Others could have it too\. Once it's deleted, this page says which, and how to take it from an agent\./,
    );
    assert.doesNotMatch(
      before,
      /Not named here|A renewed agent|in this order|comes back/,
    );
    assert.match(gone, /href="\/agents\/acceptance\/keeper"/);
    // Their sessions are ended in one press, asked first, each with a box: not the one whose session is over.
    const gonePath =
      "/acceptance/atlas/settings/secrets/codespaces?did=deleted&secret=GONE_TOKEN";
    assert.match(
      gone,
      /confirm=end-sessions#end-sessions"[^>]*>(?:\s|<[^>]+>)*End all 4 sessions…/,
    );
    const ask = await page(`${gonePath}&confirm=end-sessions`);
    assert.match(ask, /End the sessions of 4 agents\?/);
    assert.match(ask, /Untick any you've renewed/);
    // Not by writing to it: an owner's message doesn't start an agent that answers to somebody else.
    assert.match(
      ask,
      /start one again from its page, or assign it an issue, and it goes on without the secret, unless it saved the secret in a file\./,
    );
    assert.deepEqual(
      [...ask.matchAll(/>([^<>]+)<\/span> \(could have it\)/g)].map(
        (m) => m[1],
      ),
      ["acceptance/wanderer"],
    );
    assert.deepEqual(
      [...ask.matchAll(/name="agent" value="([^"]+)" checked/g)].map(
        (m) => m[1],
      ),
      ["keeper", "going-down", "made-since", "wanderer"].map(
        (x) => `acceptance/${x}`,
      ),
    );
    const end = await fetch(base + gonePath, {
      method: "POST",
      body: new URLSearchParams([
        ["action", "end-sessions"],
        ["agent", "ada/builder-1"],
        ["agent", "acceptance/no-such-agent"],
        // The call to this one breaks off, and the others are said all the same.
        ["agent", "ada/tern"],
      ]),
      headers: {
        cookie: `githost_session=${SESSION}`,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(end.status, 303);
    const to = end.headers.get("location") ?? "";
    assert.equal(
      to,
      `${gonePath}&ended=1&not=acceptance%2Fno-such-agent&not=ada%2Ftern`,
    );
    const answer = await page(to);
    assert.match(answer, /1 session is ending, or already over\./);
    assert.match(
      answer,
      /2 sessions weren't ended:(?:\s|<[^>]+>)*acceptance\/no-such-agent</,
    );
    // At an organization, most of those named may never have had it, so no one press ends them all.
    assert.doesNotMatch(
      await page(
        "/orgs/acceptance/settings/secrets/codespaces?did=deleted&secret=GONE_TOKEN",
      ),
      /End all \d+ sessions/,
    );
    // When each one's value was saved, and by whom: that tells a replacement from the one that leaked, and a change of who
    // gets it isn't one (#1072). Where it isn't known, the page says so.
    const text = (html: string): string =>
      html
        .replaceAll(/<(?:style|script)[^>]*>.*?<\/(?:style|script)>/gs, "")
        .replaceAll(/<[^>]+>/g, " ")
        .replaceAll(/\s+/g, " ");
    assert.match(
      text(gone),
      /DEPLOY_TOKEN Value saved [^·]{0,40} by ada\/builder-1 .*NPM_TOKEN Updated [^·]{0,40} ; its value may be older \( history \)/,
    );
    // And where to look, in the row and in the question, for that one alone.
    const log = (html: string): string[] =>
      [...html.matchAll(/href="([^"]*audit-log\?secret=[^"]*)"/g)].map((m) =>
        decodeURIComponent(m[1] ?? "").replace(/=r\d+/, "=r<id>"),
      );
    const history =
      "/orgs/acceptance/settings/audit-log?secret=r<id>/codespaces/NPM_TOKEN";
    assert.deepEqual(log(gone), [history]);
    assert.deepEqual(log(jobs), []);
    // A person's own secret and their own repository's are in their own log.
    const ownLog = (html: string): string[] =>
      [...html.matchAll(/href="([^"]*security-log\?secret=[^"]*)"/g)].map((m) =>
        decodeURIComponent(m[1] ?? "").replace(/=([ar])\d+/, "=$1<id>"),
      );
    assert.deepEqual(ownLog(await page("/settings/codespaces")), [
      "/settings/security-log?secret=a<id>/codespaces/NPM_TOKEN",
    ]);
    assert.deepEqual(
      ownLog(await page("/ada/notes/settings/secrets/codespaces")),
      ["/settings/security-log?secret=r<id>/codespaces/NPM_TOKEN"],
    );
    const unsure = await page(
      "/acceptance/atlas/settings/secrets/codespaces?confirm=delete&name=NPM_TOKEN",
    );
    assert.deepEqual(log(unsure), [history, history]);
    // One line of the question's list, which a line outside its slot takes the list's own looks from.
    assert.match(
      unsure,
      /class="confirm-facts"[^>]*>(?:(?!<\/ul>).)*Can't tell whether(?:(?!<\/ul>).)*end it at its service too/s,
    );
    assert.match(
      text(unsure),
      /Can't tell whether this is the value that leaked\? See its history \. If that doesn't say, make a new key at its service, save it here with Update, then end the old one\./,
    );
    // An Actions secret's date is its value's. Where who isn't known, nothing is said of that.
    assert.match(
      text(jobs),
      /DEPLOY_TOKEN Value saved [^·]{0,40} by ada\/builder-1 .*NPM_TOKEN Value saved (?:(?! by )[^·]){0,40}/,
    );
    // Not a green message that sounds finished, while a copy may be left (#1071).
    assert.match(
      gone,
      /class="flash flash-attention"[^>]*>(?:(?!<strong>).)*<strong>Secret GONE_TOKEN deleted, but 5 agents may still have it\.</s,
    );
    // Opened afresh, the page still says what was deleted in the last day, and who may have it: nobody made since.
    const later = await page("/acceptance/atlas/settings/secrets/codespaces");
    assert.match(later, /Deleted in the last day:(?:\s|<[^>]+>)*LEAKED_TOKEN</);
    assert.doesNotMatch(later, /OLD_TOKEN|HELD_TOKEN/);
    // Back leads to the question about one that's gone by then: it says the same, never nothing (#1072).
    assert.match(
      await page(
        "/acceptance/atlas/settings/secrets/codespaces?confirm=delete&name=LEAKED_TOKEN",
      ),
      /Deleted in the last day:(?:\s|<[^>]+>)*LEAKED_TOKEN</,
    );
    assert.match(
      named(later).join("\n"),
      /probably have it: acceptance\/keeper, acceptance\/going-down, acceptance\/just-ended \(session over\)\.\n/,
    );
    // Another repository had none.
    assert.doesNotMatch(
      await page("/acceptance/empty-repo/settings/secrets/codespaces"),
      /Deleted in the last day/,
    );
    // At the organization, which repository each works in is the reader's to weigh.
    assert.match(
      named(
        await page(
          "/orgs/acceptance/settings/secrets/codespaces?did=deleted&secret=GONE_TOKEN",
        ),
      ).join("\n"),
      /could have it: acceptance\/keeper, acceptance\/going-down, acceptance\/wanderer, acceptance\/elsewhere, acceptance\/made-since, acceptance\/just-ended \(session over\)\./,
    );
    assert.match(
      gone,
      /href="\/orgs\/acceptance\/settings\/codespaces#spaces-h"/,
    );
    // A Claude credential may have been held back, and stopped at once: nothing is said of running copies.
    assert.doesNotMatch(
      await page(
        "/acceptance/atlas/settings/secrets/codespaces?did=deleted&secret=ANTHROPIC_API_KEY",
      ),
      /already running with it/,
    );
    const machines = await page(
      "/acceptance/atlas/settings/secrets/codespaces",
    );
    assert.match(machines, /SENTRY_AUTH_TOKEN/);
    assert.match(
      machines,
      /For agents only\. People's codespaces don't get it\./,
    );
    // None is said, and a failed read is never taken for none.
    const none = await page(
      "/acceptance/empty-repo/settings/secrets/codespaces",
    );
    assert.match(none, /No organization secrets come here\./);
    const unread = await page(
      "/acceptance/empty-repo/settings/secrets/actions",
    );
    assert.match(
      unread,
      /Couldn't read which of acceptance's secrets come here just now/,
    );
    assert.doesNotMatch(unread, /No organization secrets come here/);
    assert.match(unread, /DEPLOY_TOKEN/);
    // Nor in what a delete says it leaves.
    for (const query of [
      "?confirm=delete&name=NPM_TOKEN",
      "?did=deleted&secret=NPM_TOKEN",
    ])
      assert.match(
        await page(`/acceptance/empty-repo/settings/secrets/actions${query}`),
        /don't get it, unless acceptance has one of the same name that comes here/,
        query,
      );
    // Not knowing whether the viewer owns the organization costs only the link, never the page.
    const which = ["t1", "POST", "/reach/members/which"] as const;
    await failRead(...which, 503);
    try {
      const unsure = await page("/acceptance/atlas/settings/secrets/actions");
      assert.match(unsure, /DEPLOY_TOKEN/);
      assert.match(unsure, /PAGERDUTY_INTEGRATION_KEY_FOR_ESCALATIONS/);
      assert.match(unsure, /Only acceptance's owners can change them\./);
      assert.doesNotMatch(unsure, /Manage acceptance's secrets/);
    } finally {
      await failRead(...which, null);
    }
    // A person's repository has no organization to name.
    assert.doesNotMatch(
      await page("/ada/notes/settings/secrets/actions"),
      /Organization secrets/,
    );
  });

  void test("a new secret never takes a name that's set, and a link asking for one opens its form", async () => {
    const cookie = `githost_session=${SESSION}`;
    const save = (path: string, name: string, more = {}) =>
      fetch(base + path, {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          action: "save",
          sealing: "1",
          name,
          encrypted_value: "sealed",
          key_id: "1",
          visibility: "all",
          ...more,
        }),
      });
    for (const [list, form, edit] of [
      [
        "/settings/codespaces",
        "/settings/codespaces/secrets/new",
        "/settings/codespaces/secrets/NPM_TOKEN/edit",
      ],
      ...["/orgs/acceptance", "/acceptance/atlas"].flatMap((at) =>
        ["actions", "codespaces"].map((kind) => {
          const page = `${at}/settings/secrets/${kind}`;
          return [page, `${page}/new`, `${page}/NPM_TOKEN`] as const;
        }),
      ),
    ] as const) {
      const taken = await save(form, "npm_token");
      assert.equal(taken.status, 409, form);
      const html = await taken.text();
      assert.match(html, /NPM_TOKEN is already set here\./, form);
      assert.ok(html.includes(`href="${edit}?already=1"`), form);
      const free = await save(form, "OTHER_TOKEN");
      assert.equal(free.status, 303, form);
      assert.ok(
        (free.headers.get("location") ?? "").startsWith(`${list}?`),
        form,
      );
      const asked = await fetch(
        `${base}${form}?name=NPM_TOKEN&thread=acceptance/atlas%233`,
        { redirect: "manual", headers: { cookie } },
      );
      assert.equal(asked.status, 303, form);
      assert.equal(
        asked.headers.get("location"),
        `${edit}?already=1&thread=acceptance%2Fatlas%233`,
      );
    }
    // A link asking for held back, where the form doesn't offer it, still leaves a form that saves.
    const login = await save(
      "/settings/codespaces/secrets/new",
      "REMOTE_CONTROL_CREDENTIALS_JSON",
      { asks_held: "1", agents: "selected" },
    );
    assert.equal(login.status, 303);
    // A Claude key with nothing else to decide asks only for the key, and says who can use it. A link that asks for more,
    // or the name typed on the whole form, gets the whole form.
    const formAt = async (query: string) =>
      (
        await fetch(`${base}/settings/codespaces/secrets/new${query}`, {
          headers: { cookie },
        })
      ).text();
    const usual = "?name=ANTHROPIC_API_KEY&held=1&hosts=api.anthropic.com";
    const only = await formAt(usual);
    assert.match(only, /<h1[^>]*>\s*Add an Anthropic API key/);
    assert.match(
      only,
      /All your agents can use this key\. None of them sees it/,
    );
    assert.match(only, /<summary[^>]*>Change who can use it</);
    assert.doesNotMatch(only, /<label for="secret-name"/);
    for (const query of [
      "",
      `${usual}&hosts=api.example.com`,
      `${usual}&repo=acceptance/atlas`,
      `${usual}&thread=acceptance/atlas%233`,
    ]) {
      const whole = await formAt(query);
      assert.match(whole, /<h1[^>]*>\s*New Codespaces secret/, query);
      assert.match(whole, /<label for="secret-name"/, query);
      assert.doesNotMatch(whole, /Change who can use it/, query);
    }
    // A Claude key Anthropic refuses says so beside the value, in Anthropic's words, and leaves the form.
    const refused = await save(
      "/settings/codespaces/secrets/new",
      "ANTHROPIC_API_KEY",
    );
    assert.equal(refused.status, 422);
    assert.match(
      await refused.text(),
      /id="secret-value-why"[^>]*>Anthropic refused this key: invalid x-api-key\. Nothing was saved\. Paste the key again, whole, or make a new one\.</,
    );
  });

  void test("a secret's form names only repositories its person reads, and saves for no other", async () => {
    const cookie = `githost_session=${SESSION}`;
    const at = "/settings/codespaces/secrets";
    // One for no repository says nobody gets it: on its row, and as it's saved.
    const saved = await (
      await fetch(`${base}/settings/codespaces?did=added&secret=NPM_TOKEN`, {
        headers: { cookie },
      })
    ).text();
    assert.match(
      saved,
      /No repository is chosen, so nobody gets it yet\. <a href="\/settings\/codespaces\/secrets\/NPM_TOKEN\/edit"[^>]*>Choose repositories<\/a>/,
    );
    assert.equal(saved.split("No repository is chosen").length - 1, 2);
    const form = await (
      await fetch(`${base}${at}/DEPLOY_TOKEN/edit`, { headers: { cookie } })
    ).text();
    assert.match(form, /acceptance\/atlas/);
    assert.doesNotMatch(form, /diary/);
    assert.doesNotMatch(form, /name="repo" value="9"/);
    assert.match(form, /And 1 more, past the first 100 or in a repository/);
    const save = (path: string, more: Record<string, string>) =>
      fetch(`${base}${at}${path}`, {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          action: "save",
          sealing: "1",
          encrypted_value: "sealed",
          key_id: "1",
          agents: "all",
          ...more,
        }),
      });
    // hopper's private diary (9) and an id nothing has are refused in the same words.
    const refused = async (id: string) => {
      const r = await save("/new", { name: "OTHER_TOKEN", repo: id });
      const html = await r.text();
      assert.equal(r.status, 422);
      assert.doesNotMatch(html, /diary/);
      const said = new RegExp(`[^<>]*\\b${id} isn[^<>]*`).exec(html)?.[0];
      assert.ok(said !== undefined, html.slice(0, 500));
      return said.replace(id, "ID");
    };
    assert.equal(await refused("9"), await refused("424242"));
    const read = await save("/new", { name: "OTHER_TOKEN", repo: "7" });
    assert.equal(read.status, 303);
    // One chosen that they can't open any more doesn't stop another change.
    const kept = await save("/DEPLOY_TOKEN/edit", { repos_kept: "1" });
    assert.equal(kept.status, 303);
  });

  void test("Ask for something new: what's missing is said with everything kept, and a press that loses its hold leaves the steps to the one that has it", async () => {
    const id = "ab".repeat(16);
    const press = (over: Record<string, string>) =>
      fetch(`${base}/new/program`, {
        method: "POST",
        redirect: "manual",
        headers: { cookie: `githost_session=${SESSION}`, origin: base },
        body: new URLSearchParams({
          id,
          version: "",
          shown: "",
          action: "start",
          kind: "new",
          owner: "ada",
          name: "valley-birds",
          visibility: "private",
          words: "A field guide to the birds of our valley.",
          lead: "birds-lead",
          amount: "20",
          where: "r1",
          ...over,
        }),
      });
    for (const [over, why] of [
      [{ words: "" }, /Say what you want made/],
      [{ name: "" }, /value="field-guide-birds-valley"/],
      [{ name: "two words" }, /letters, digits/],
      [{ lead: "-no" }, /single hyphens/],
      [{ amount: "none" }, /number of dollars above zero/],
      [
        { where: "githost" },
        /your lead can(?:'|&#39;)t run on githost yet\. What it needs first is below/,
      ],
      [{ kind: "have", have: "" }, /as owner\/name/],
    ] as const) {
      const r = await press(over);
      const html = await r.text();
      assert.equal(r.status, 422, JSON.stringify(over));
      assert.match(html, why);
      if (!("words" in over)) assert.match(html, /birds of our valley/);
    }
    // Its repository was made, and writing that down is refused. Going on would commit to it, which the
    // stand-in refuses with a 422 page: this goes to the start's own page.
    const lost = await press({});
    assert.equal(lost.status, 303);
    // `done` has the browser let go of the words it kept, so the next program's form opens empty.
    assert.equal(lost.headers.get("location"), `/new/program/${id}?done=`);
  });

  void test("a start being made, or stopped, says how far it got and finishes on its own page (program#191)", async () => {
    const cookie = `githost_session=${SESSION}`;
    const at = (n: number) => `/new/program/${String(n).repeat(32)}`;
    const read = async (n: number) =>
      (await fetch(base + at(n), { headers: { cookie } })).text();
    const send = (n: number, name?: string) =>
      fetch(base + at(n), {
        method: "POST",
        redirect: "manual",
        headers: { cookie, origin: base },
        body: new URLSearchParams({
          action: "start",
          ...(name === undefined ? {} : { name }),
        }),
      });
    // What they asked for is beside it from the first second, so nothing moves when the lead is there.
    for (const n of [1, 2, 3, 4]) {
      const page = await read(n);
      assert.match(page, /What you asked for/);
      assert.match(page, /stops after \$20 of work/);
    }
    // Its repository is a link once there's one to open.
    const making = await read(1);
    assert.match(
      making,
      /ada\/valley-birds, where the work is kept, is being made\./,
    );
    assert.doesNotMatch(making, /href="\/ada\/valley-birds"/);
    const made = await read(2);
    assert.match(made, /where the work is kept, is made\. Your lead is next\./);
    assert.match(made, /href="\/ada\/valley-birds"/);
    assert.match(made, /Your lead will be ada\/lead, which can change only/);
    // Stopped before anything was made: it says that once, and which files.
    const files = await read(3);
    assert.match(files, /The start stopped before anything was made\./);
    assert.match(files, /<code[^>]*>roles\/worker\.md<\/code>/);
    assert.doesNotMatch(files, /name="name"/);
    // A taken name is changed here, and one that can't be a name says why and keeps what was typed.
    const lead = await read(4);
    assert.match(lead, /The start stopped partway\./);
    assert.match(lead, /<input[^>]*name="name"[^>]*value="valley-birds-lead"/);
    assert.doesNotMatch(lead, /Your lead will be/);
    const wrong = await send(4, "two words");
    assert.equal(wrong.status, 422);
    const says = await wrong.text();
    assert.match(says, /letters, digits and single hyphens/);
    assert.match(says, /<input[^>]*name="name"[^>]*value="two words"/);
    const on = await send(4, "bird-lead");
    assert.deepEqual([on.status, on.headers.get("location")], [303, at(4)]);
    // Its files wait in a pull request (program#493): what it waits for, what the merge still needs, and nothing pressed.
    const waits = await read(5);
    assert.match(
      waits,
      /Your program starts when <a[^>]*href="\/ada\/field-guide\/pull\/3"[^>]*>#3<\/a> is merged/,
    );
    assert.match(waits, /Before it can be merged/);
    assert.match(waits, /Conflicts with main\.<\/strong> Rebase onto main\./);
    assert.doesNotMatch(waits, /value="start"/);
    assert.match(waits, /data-live=""|data-live[ >]/);
    // Theirs to merge: it says so.
    assert.match(await read(8), /you can merge it/);
    // Merged: the lead is next, with nothing to do.
    const merged = await read(6);
    assert.match(merged, />#1<\/a> is merged/);
    assert.doesNotMatch(merged, /give-up/);
    // Closed, and reopened since: who closed it, that it's open again, and going on from there.
    const closed = await read(7);
    assert.match(
      closed,
      /Your program hasn(?:'|&#39;)t started\.<[^]*closed by hubot/,
    );
    assert.doesNotMatch(closed, /has its files/);
    assert.match(
      closed,
      /href="\/ada\/field-guide\/pull\/3"[^>]*>#3<\/a> is open again\. Go on/,
    );
    assert.match(closed, /Nothing more happens until you go on/);
    assert.match(closed, /value="start"/);
    // Under way: its lead's helpers, by what each was asked, each opening the lead's session where it started.
    const going = await read(9);
    assert.match(going, />6 helpers at work</);
    assert.match(
      going,
      /<a[^>]*href="\/agents\/acceptance\/builder-1\/sessions\/s2\?at=[^"]*"[^>]*>Try the wikis page<\/a>/,
    );
    assert.match(going, />and 1 more</);
    // What it said it's on since it last wrote here, in its own words (githost#996).
    assert.match(
      going,
      /Large files stream now\.[^]*href="\/acceptance\/atlas\/issues\/3"[^>]*>#3<[^]*Your lead said this/,
    );
    // One that stopped without writing to them: what it said last in its session says why (githost#157).
    const stopped = await (
      await fetch(`${base}/new/program/${"a".repeat(32)}`, {
        headers: { cookie },
      })
    ).text();
    assert.match(stopped, /What your lead said, <time/);
    assert.match(stopped, /the March file has two totals/);
    assert.match(stopped, />See it in its session</);
    assert.match(stopped, /Your lead has stopped\./);
    assert.match(stopped, />What should your lead do next\?</);
    assert.doesNotMatch(stopped, /hasn't started on what you asked/);
    assert.doesNotMatch(going, /What your lead said,/);
    // What's told to the lead is posted once however often it's pressed, and the page then lets go of the words.
    const tell = (body: string, id: string) =>
      fetch(base + at(9), {
        method: "POST",
        redirect: "manual",
        headers: { cookie, origin: base },
        body: new URLSearchParams({ body, sent_id: id }),
      });
    assert.match(going, /<form[^>]*>[^]*name="sent_id"[^]*data-keep="tell:/);
    const once = crypto.randomUUID();
    for (const press of [1, 2]) {
      const told = await tell("Add owls", once);
      assert.deepEqual(
        [press, told.status, told.headers.get("location")],
        [press, 303, `${at(9)}?done=said`],
      );
    }
    const other = await tell("Add herons", once);
    assert.equal(other.status, 422);
    assert.match(await other.text(), /Your lead didn(?:'|&#39;)t get this/);
    // Giving it up is asked for first, and one whose steps are going has nothing to give up.
    assert.match(closed, /\?confirm=give-up/);
    assert.doesNotMatch(await read(2), /give-up/);
    const sure = await (
      await fetch(`${base}${at(5)}?confirm=give-up`, { headers: { cookie } })
    ).text();
    assert.match(sure, /Give up this program\?/);
    const given = await fetch(base + at(5), {
      method: "POST",
      redirect: "manual",
      headers: { cookie, origin: base },
      body: new URLSearchParams({ action: "give-up" }),
    });
    assert.deepEqual(
      [given.status, given.headers.get("location")],
      [303, "/new/program"],
    );
  });

  void test("Watching lists the viewer's Inbox watches by repository, and unwatches one in its repository", async () => {
    const cookie = `githost_session=${SESSION}`;
    const page = await (
      await fetch(`${base}/settings/watching`, { headers: { cookie } })
    ).text();
    // Named through the directory, linked as a folder on its branch and as the whole repository.
    assert.match(page, /acceptance\/atlas/);
    assert.match(page, />src\/</);
    assert.match(page, />Every file</);
    assert.match(page, /Last notified/);
    // A watch whose repository is gone is listed last, unlinked: its Repo can't end it, so
    // there's no Unwatch to press.
    assert.match(page, /Deleted repositories[\s\S]*Its repository was deleted/);
    assert.doesNotMatch(page, /value="w3"/);
    const gone = await fetch(`${base}/settings/watching`, {
      method: "POST",
      body: new URLSearchParams({
        action: "unwatch",
        repo: "acceptance/atlas",
        repoId: "7",
        id: "w1",
      }),
      headers: {
        cookie,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(gone.status, 303);
    assert.match(
      gone.headers.get("location") ?? "",
      /done=Unwatched\+in\+acceptance%2Fatlas/,
    );
  });

  void test("Watch and Unwatch on a page go to the repository, and back to the page", async () => {
    const cookie = `githost_session=${SESSION}`;
    const send = (action: string, glob: string) =>
      fetch(`${base}/acceptance/atlas/watch`, {
        method: "POST",
        body: new URLSearchParams({
          action,
          glob,
          ref: "refs/heads/main",
          base: "main",
          back: "/acceptance/atlas/tree/main/src",
        }),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    for (const [action, glob] of [
      ["watch", "docs/"],
      // The repository's own list has src/** on main: Unwatch finds it there and deletes it.
      ["unwatch", "src/"],
    ] as const) {
      const r = await send(action, glob);
      assert.equal(r.status, 303);
      assert.equal(
        r.headers.get("location"),
        "/acceptance/atlas/tree/main/src",
      );
    }
  });

  void test("the header's Watch says what you hear from a repository, and sets it", async () => {
    const cookie = `githost_session=${SESSION}`;
    const page = await (
      await fetch(`${base}/acceptance/atlas/issues`, { headers: { cookie } })
    ).text();
    // Neither watched nor ignored: the first choice is the one in force.
    assert.match(
      page,
      /name="hears" value="participating"[^>]*aria-current="true"/,
    );
    assert.doesNotMatch(page, /name="hears" value="all"[^>]*aria-current/);
    const set = (hears: string, signedIn = true) =>
      fetch(`${base}/acceptance/atlas/subscription`, {
        method: "POST",
        body: new URLSearchParams({ hears, back: "/acceptance/atlas/issues" }),
        headers: {
          ...(signedIn ? { cookie } : {}),
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    for (const hears of ["all", "ignore", "participating"]) {
      const r = await set(hears);
      assert.equal(r.status, 303, hears);
      assert.equal(r.headers.get("location"), "/acceptance/atlas/issues");
    }
    const odd = await set("everything");
    assert.match(odd.headers.get("location") ?? "", /hears_error=/);
    const out = await set("all", false);
    assert.match(out.headers.get("location") ?? "", /^\/signin\?next=/);
    // Signed out, the button leads to sign in, and nothing is read about the reader.
    const anon = await (await fetch(`${base}/acceptance/atlas/issues`)).text();
    assert.doesNotMatch(anon, /name="hears"/);
    // Settings › Watching lists the repository beside the files, and unwatches it.
    const list = await (
      await fetch(`${base}/settings/watching`, { headers: { cookie } })
    ).text();
    assert.match(list, /value="unwatch-repo"/);
  });

  void test("the profile reads and writes the viewer's own Account on auth", async () => {
    const cookie = `githost_session=${SESSION}`;
    const page = await (
      await fetch(`${base}/settings/profile`, { headers: { cookie } })
    ).text();
    assert.match(page, /Ada Lovelace/);
    assert.match(page, />Administrator</);
    assert.match(page, /Writes the first programs\./);
    const save = (bio: string) =>
      fetch(`${base}/settings/profile`, {
        method: "POST",
        body: new URLSearchParams({ name: "Ada", bio }),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const saved = await save("Counts things.");
    assert.equal(saved.status, 303);
    assert.match(saved.headers.get("location") ?? "", /done=Your\+profile/);
    // auth's refusal of a bio past its bound comes back as the page's flash, not an error page.
    const refused = await save("x".repeat(161));
    assert.equal(refused.status, 303);
    assert.match(refused.headers.get("location") ?? "", /failed=Not\+saved/);
  });

  void test("a browser her full-access token opened offers what one she signed in to does (githost#677)", async () => {
    const page = async (path: string, session: string) =>
      await (
        await fetch(`${base}${path}`, {
          headers: { cookie: `githost_session=${session}` },
        })
      ).text();
    // Each page, and what on it takes a person.
    const presses: readonly (readonly [string, RegExp])[] = [
      ["/settings/agents", /href="\/settings\/agents\?new=1"/],
      ["/settings/agents?new=1", /name="action" value="create"/],
      ["/settings/runners/r1", /value="allow"/],
      ["/agents/ada/builder-1", /Change goal…/],
      ["/agents/ada/builder-1", /href="[^"]*[?]starts/],
      ["/agents/ada/builder-1?tab=sessions", /where=1/],
      ["/agents/ada/builder-1?tab=sessions", />Fund…</],
    ];
    for (const [path, press] of presses)
      for (const session of [SESSION, TOKEN_SESSION])
        assert.match(await page(path, session), press, path);
    // An agent looking at the same page is offered neither its goal nor where it runs.
    const asAgent = await page(
      "/agents/ada/builder-1?tab=sessions",
      AGENT_SESSION,
    );
    assert.doesNotMatch(asAgent, /where=1/);
    assert.doesNotMatch(asAgent, /Change goal…/);
  });

  void test("a sign-in link that couldn't be checked says to open it again, and offers nothing that would fail", async () => {
    const page = await fetch(`${base}/join/link?error=later`);
    assert.equal(page.status, 503);
    const html = await page.text();
    assert.match(html, /Not signed in yet\./);
    assert.match(html, /open it again in a minute/);
    assert.doesNotMatch(html, /name="intent" value="account"/);
  });

  void test("a sign-in method linked from something that leaked says so: paused while there's another, kept or unlinked by its person", async () => {
    const get = async (query = "") =>
      await (
        await fetch(`${base}/settings/sign-in${query}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    const press = async (action: string, subject: string) => {
      const r = await fetch(`${base}/settings/sign-in`, {
        method: "POST",
        body: new URLSearchParams({
          action,
          provider: "github",
          subject,
          named: "mallory@example.com",
        }),
        headers: {
          cookie: `githost_session=${SESSION}`,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
      assert.equal(r.status, 303);
      return new URL(r.headers.get("location")!, base).searchParams.get("done");
    };
    try {
      await press("unlink", "paused");
      const paused = await get();
      assert.match(
        paused,
        /Paused<[\s\S]*?mallory@example\.com[\s\S]*?Nobody can sign in with it while it's paused\.[\s\S]*?confirm=keep[\s\S]*?confirm=unlink/,
      );
      // Only the one in question can be kept.
      assert.doesNotMatch(paused, /confirm=keep[^"]*subject=1001/);
      assert.doesNotMatch(
        await get("?confirm=keep&provider=github&subject=1001"),
        /value="keep"/,
      );
      assert.match(
        await get("?confirm=keep&provider=github&subject=6666"),
        /Keep mallory@example\.com\?[\s\S]*?whoever has it can sign in as you[\s\S]*?name="subject" value="6666"[\s\S]*?value="keep"/,
      );
      assert.equal(
        await press("keep", "6666"),
        "Kept mallory@example.com. You can sign in with it again.",
      );
      assert.doesNotMatch(await get(), /later leaked/);
      // One from an administrator's link says whose leaked: it wasn't hers.
      assert.match(paused, /a token or browser of yours that later leaked/);
      await press("unlink", "byLink");
      const byLink = await get();
      assert.match(
        byLink,
        /what the administrator made that link with later leaked\.[\s\S]*?confirm=keep/,
      );
      assert.doesNotMatch(byLink, /browser of yours/);
      // Alone it still works, so there's nothing to keep, only another to link.
      await press("unlink", "leaked");
      const alone = await get();
      assert.match(alone, /It still works, because you have no other/);
      assert.doesNotMatch(alone, /confirm=keep/);
    } finally {
      await press("unlink", "reset");
    }
  });

  void test("the sign-in settings read auth: linked identities, and the instance's settings for an administrator", async () => {
    const cookie = `githost_session=${SESSION}`;
    const methods = await (
      await fetch(`${base}/settings/sign-in`, { headers: { cookie } })
    ).text();
    assert.match(methods, /ada@example\.com/);
    assert.match(methods, /Your only sign-in method/);
    // A browser her full-access token opened makes one too.
    const byToken = { cookie: `githost_session=${TOKEN_SESSION}` };
    const form = await (
      await fetch(`${base}/settings/tokens?new=1`, { headers: byToken })
    ).text();
    assert.match(form, /id="token-name"/);
    const instance = await (
      await fetch(`${base}/settings/instance/sign-in?claimed=1`, {
        headers: { cookie },
      })
    ).text();
    assert.match(instance, /Instance claimed\./);
    const renamed = await fetch(`${base}/settings/instance/sign-in`, {
      method: "POST",
      body: new URLSearchParams({ action: "name", name: "Acme" }),
      headers: {
        cookie,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(renamed.status, 303);
    assert.match(renamed.headers.get("location") ?? "", /done=Saved/);
    // Renamed by another administrator since the form opened (it showed "Old name", githost is stored):
    // both names, and nothing saved until one is chosen. Left as it showed, nothing is sent.
    const rename = (form: Record<string, string>) =>
      fetch(`${base}/settings/instance/sign-in`, {
        method: "POST",
        body: new URLSearchParams({ action: "name", ...form }),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const both = await rename({ name: "Acme", name_was: "Old name" });
    assert.equal(both.status, 409);
    const bothPage = await both.text();
    assert.match(bothPage, /Not saved\.<\/strong>/);
    assert.match(bothPage, /id="conflict-name"[^>]*value="Acme"/);
    assert.match(bothPage, /name="name_was" value="githost"/);
    assert.match(bothPage, /As it is now<\/span>[\s\S]*?>githost</);
    assert.match(bothPage, /name="action" value="name"/);
    const same = await rename({ name: "githost", name_was: "githost" });
    assert.match(same.headers.get("location") ?? "", /done=Nothing\+changed/);
    const choseMine = await rename({ name: "Acme", name_was: "githost" });
    assert.match(choseMine.headers.get("location") ?? "", /done=Saved/);
    // A sign-in link is shown once, in the response that makes it.
    const links = (form: Record<string, string>) =>
      fetch(`${base}/settings/instance/sign-in`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const link = await links({
      action: "link",
      login: "grace",
      hours: "1",
      step_in_why: "She lost her phone",
    });
    assert.equal(link.status, 200);
    assert.match(link.headers.get("cache-control") ?? "", /no-store/);
    assert.match(await link.text(), /signin\/link\?code=onceonly/);
    // Without why, there's no link: whoever's account it is would be told no reason (githost#766).
    const unsaid = await (
      await links({ action: "link", login: "grace", hours: "1" })
    ).text();
    assert.doesNotMatch(unsaid, /signin\/link\?code=/);
    assert.match(unsaid, /Say why\./);
    assert.match(unsaid, /id="link-login"[^>]*value="grace"/);
    // Refused, the page says why beside the form, with the login as it was typed.
    const nobody = await links({
      action: "link",
      login: "zed",
      hours: "24",
      step_in_why: "She lost her phone",
    });
    assert.equal(nobody.status, 200);
    const refused = await nobody.text();
    assert.match(
      refused,
      /<form[^>]*#links[^>]*class="set-add"[^>]*>\s*<div class="flash[^"]*"[\s\S]*No such/,
    );
    assert.match(refused, /id="link-login"[^>]*value="zed"/);
    const ended = await links({
      action: "unlink",
      login: "grace",
      step_in_why: "She found her phone",
    });
    assert.match(ended.headers.get("location") ?? "", /done=Revoked\+the/);
  });

  void test("a computer's transcripts: the facts, then a choice that doesn't lean", async () => {
    const page = `${base}/settings/runners/computers/laptop-0001`;
    const cookie = `githost_session=${SESSION}`;
    const html = await (await fetch(page, { headers: { cookie } })).text();
    assert.match(
      html,
      /Keep transcripts from Ada(?:&#39;|')s laptop on githost\?/,
    );
    assert.match(html, /Until you choose, they stay on the computer\./);
    // One agent's own answer can have sent some already, so it never says none was.
    assert.match(html, /An agent you.ve chosen for by itself/);
    assert.match(
      html,
      /<strong[^>]*>Another kind of secret, or your name in a file, can still get through\.<\/strong>/,
    );
    // A yes sends from then on, and that's said above the buttons, as a no's meaning is; earlier
    // conversations are a choice of their own beside it, off at first (githost/githost#479).
    const facts = html.slice(0, html.indexOf('value="githost"'));
    assert.match(facts, /What.s said from your yes on/);
    // What it hears either way, and how to answer from a phone only once that would do something (githost/githost#1005).
    assert.match(
      facts,
      /When an agent asks you something in Claude Code there, githost is told that it does, so it can tell you too, and not what\./,
    );
    assert.doesNotMatch(html, /githost-answers/);
    assert.match(facts, /its page says the rest stayed on the computer/);
    // Pictures go with it, and nothing is hidden in one: said above the buttons, and named by the form
    // (githost/githost#764).
    assert.match(facts, /From your yes on, the pictures it looks at too/);
    assert.match(
      facts,
      /Nothing is hidden in a picture: it goes as the agent saw it\./,
    );
    assert.match(facts, /<input type="hidden" name="pictures" value="1"/);
    // And what its subagents do, named the same way (githost/githost#612).
    assert.match(
      facts,
      /what you and Claude write, the pictures it looks at, and what its subagents do\./,
    );
    assert.match(facts, /From your yes on, what its subagents do too/);
    assert.match(facts, /<input type="hidden" name="subagents" value="1"/);
    assert.doesNotMatch(html, /Send [^<]* too/);
    assert.match(
      facts,
      /Nothing more is sent\. What was sent already stays until it.s deleted/,
    );
    assert.match(
      facts,
      /What.s said while your answer is no stays on the computer, unless a later yes also sends earlier conversations\./,
    );
    assert.match(
      facts,
      /<input type="checkbox" id="tr-earlier" name="earlier" value="1"(?! checked)[^>]*>/,
    );
    assert.match(
      facts,
      /<label for="tr-earlier"[^>]*>Also send earlier conversations still on this computer<\/label>/,
    );
    assert.match(
      facts,
      /Only with Keep them on githost\. That includes what was said before you answered, or while your answer was no\. They(?:'|&#39;)re sent after your next message to the agent\./,
    );
    assert.match(
      facts,
      /they read the conversations it starts afresh from then on/,
    );
    assert.match(facts, /delete any of them for good, from its session.s page/);
    assert.doesNotMatch(html, /from now on/);
    // One agent can differ, on its own page.
    assert.match(
      html,
      /choose differently for one agent on its own page, under Its transcripts/,
    );
    // Neither is the primary button.
    assert.doesNotMatch(html, /btn-primary[^>]*value="(githost|machine)"/);
    const kept = await fetch(page, {
      method: "POST",
      body: new URLSearchParams({ answer: "githost" }),
      headers: {
        cookie,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(kept.status, 303);
    assert.match(
      decodeURIComponent(kept.headers.get("location") ?? "").replaceAll(
        "+",
        " ",
      ),
      /done=What your agents say on Ada.s laptop from now on goes to githost\. Earlier conversations stay on it\./,
    );
    const all = await fetch(page, {
      method: "POST",
      body: new URLSearchParams({ answer: "githost", earlier: "1" }),
      headers: {
        cookie,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.match(
      decodeURIComponent(all.headers.get("location") ?? "").replaceAll(
        "+",
        " ",
      ),
      /done=Transcripts from Ada.s laptop go to githost, including the earlier ones still on it/,
    );
    const nobody = await fetch(
      `${base}/settings/runners/computers/someone-elses`,
      {
        headers: { cookie },
        redirect: "manual",
      },
    );
    assert.equal(nobody.status, 404);
  });

  void test("a computer you no longer use is taken off your list, once you've read what stays (githost#830)", async () => {
    const page = `${base}/settings/runners/computers/laptop-0001`;
    const cookie = `githost_session=${SESSION}`;
    const read = async (url: string): Promise<string> =>
      (await fetch(url, { headers: { cookie } })).text();
    const html = await read(page);
    assert.match(html, /confirm=remove#danger"[^>]*>\s*Remove computer…/);
    assert.doesNotMatch(html, /value="remove"/);
    const asked = await read(`${page}?confirm=remove`);
    assert.match(asked, /Remove Ada(?:&#39;|.)s laptop\?/);
    assert.match(asked, /githost asks you again/);
    assert.match(asked, /any yes you gave for one agent alone on it\./);
    assert.match(asked, /Agents there keep their access,/);
    assert.match(asked, /Stays on githost:<\/strong> what was sent already/);
    const remove = (of: string): Promise<Response> =>
      fetch(`${base}/settings/runners/computers/${of}`, {
        method: "POST",
        body: new URLSearchParams({ action: "remove" }),
        headers: { cookie, origin: base },
        redirect: "manual",
      });
    const gone = await remove("laptop-0001");
    assert.equal(gone.status, 303);
    assert.match(
      decodeURIComponent(gone.headers.get("location") ?? ""),
      /^\/settings\/runners\?done=Ada.s\+laptop\+is\+off\+your\+list\./,
    );
    // Pressed twice, or never theirs: the same words, which say nothing of anyone else's.
    const again = await remove("someone-elses");
    assert.equal(again.status, 303);
    assert.match(
      decodeURIComponent(again.headers.get("location") ?? ""),
      /\?done=That\+computer\+isn't\+on\+your\+list\.$/,
    );
  });

  void test("a yes from before the question named pictures sends none, and nor what subagents do, and its page offers to (githost#764, #612)", async () => {
    const cookie = `githost_session=${SESSION}`;
    const html = await (
      await fetch(`${base}/settings/runners/computers/desktop-0001`, {
        headers: { cookie },
      })
    ).text();
    assert.match(
      html,
      /The pictures your agents look at, and what their subagents do, stay on the computer\./,
    );
    assert.match(
      html,
      /Away from [^?]+\?<\/strong>[^]*?<code[^>]*>\/githost-answers on<\/code>/,
    );
    const offers = "Send pictures and subagents(?:&#39;|') work too";
    assert.match(html, new RegExp(`go once you choose <strong[^>]*>${offers}`));
    assert.doesNotMatch(html, /From your yes on, (?:the pictures|what its)/);
    // Its form keeps what the yes says of earlier conversations.
    const form =
      /<form[^>]*class="tr-more"[^>]*>[^]*?<\/form>/.exec(html)?.[0] ?? "";
    assert.match(form, /name="earlier" value="1"/);
    assert.match(form, /name="pictures" value="1"/);
    assert.match(form, /name="subagents" value="1"/);
    assert.match(form, new RegExp(`value="githost"[^>]*>\\s*${offers}`));
    assert.match(
      form,
      /Claude sometimes hands part of a job to helpers it starts, called subagents\. This shows what they did, inside the conversation\./,
    );
    // Where pictures go already, it names only subagents.
    const studio = await (
      await fetch(`${base}/settings/runners/computers/studio-0001`, {
        headers: { cookie },
      })
    ).text();
    assert.match(
      studio,
      /value="githost"[^>]*>\s*Send subagents(?:&#39;|') work too/,
    );
    assert.match(studio, /From your yes on, the pictures/);
    assert.match(studio, /name="only" value="subagents"/);
    const sent = await fetch(`${base}/settings/runners/computers/laptop-0001`, {
      method: "POST",
      body: new URLSearchParams({
        answer: "githost",
        pictures: "1",
        subagents: "1",
        only: "both",
      }),
      headers: {
        cookie,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.match(
      decodeURIComponent(sent.headers.get("location") ?? "").replaceAll(
        "+",
        " ",
      ),
      /done=The pictures your agents look at on Ada.s laptop, and what their subagents do, go to githost too from your next message on\./,
    );
  });

  void test("an agent's own page chooses where its transcripts from your computer go, for it alone", async () => {
    const page = `${base}/agents/ada/builder-1`;
    const cookie = `githost_session=${SESSION}`;
    const post = (body: Record<string, string>) =>
      fetch(page, {
        method: "POST",
        body: new URLSearchParams(body),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const said = (r: Response) =>
      decodeURIComponent(r.headers.get("location") ?? "").replaceAll("+", " ");
    const html = await (await fetch(page, { headers: { cookie } })).text();
    assert.match(html, /id="tr-h"[^>]*>Its transcripts</);
    // It follows the computer, says so, and links the computer's page, which says what's sent.
    assert.match(
      html,
      /From <a href="\/settings\/runners\/computers\/laptop-0001"[^>]*>Ada(&#39;|')s laptop<\/a>: kept on githost, as you chose for that computer\./,
    );
    assert.match(
      html,
      /href="\/agents\/ada\/builder-1\?transcripts=laptop-0001#tr-laptop-0001"/,
    );
    // One removed since: nothing comes from it, and there's nothing to choose.
    assert.match(
      html,
      /From Ada(&#39;|')s old laptop: nothing more is sent, since it(&#39;|')s no longer on your list\./,
    );
    assert.doesNotMatch(html, /transcripts=laptop-0000/);
    // Opened, the three choices, the one it follows checked, and Save the one primary button.
    const open = await (
      await fetch(`${page}?transcripts=laptop-0001`, { headers: { cookie } })
    ).text();
    assert.match(
      open,
      /<input type="radio" name="transcripts" value="follow"[^>]*checked/,
    );
    assert.match(open, /value="githost"/);
    assert.match(open, /Only on Ada(&#39;|')s laptop/);
    // Only on the computer, for builder-1 alone: said, and shown as its own.
    const kept = await post({
      action: "transcripts",
      machine: "laptop-0001",
      transcripts: "machine",
    });
    assert.equal(kept.status, 303);
    assert.match(
      said(kept),
      /done=builder-1.s transcripts from Ada.s laptop now stay on that computer, whatever you choose for it\. What was sent already stays on githost until it.s deleted\./,
    );
    const after = await (await fetch(page, { headers: { cookie } })).text();
    assert.match(after, /kept only on the computer, for builder-1 alone\./);
    assert.match(
      after,
      /Your other agents there follow what you chose for the computer\./,
    );
    // A yes for builder-1 alone, its earlier conversations too: said, and shown as chosen.
    assert.match(
      open,
      /<input type="checkbox" name="earlier" value="1"[^>]*>\s*<span[^>]*>With that, also send its earlier conversations still on Ada(&#39;|')s laptop, including any from while your answer was no\. They(?:'|&#39;)re sent after your next message to it\.<\/span>/,
    );
    const yes = await post({
      action: "transcripts",
      machine: "laptop-0001",
      transcripts: "githost",
      earlier: "1",
    });
    assert.match(
      said(yes),
      /done=What builder-1 says on Ada.s laptop from now on goes to githost, with its earlier conversations still there, whatever you choose for that computer\./,
    );
    assert.match(
      await (await fetch(page, { headers: { cookie } })).text(),
      /kept on githost, earlier ones included, for builder-1 alone, without the pictures it looks at or what its subagents do\./,
    );
    // The page's own form says these go too.
    assert.match(open, /<input type="hidden" name="pictures" value="1"/);
    assert.match(open, /<input type="hidden" name="subagents" value="1"/);
    await post({
      action: "transcripts",
      machine: "laptop-0001",
      transcripts: "githost",
      pictures: "1",
      subagents: "1",
    });
    assert.match(
      await (await fetch(page, { headers: { cookie } })).text(),
      /kept on githost from when you said yes, for builder-1 alone\./,
    );
    // And back to the computer's answer.
    const back = await post({
      action: "transcripts",
      machine: "laptop-0001",
      transcripts: "follow",
    });
    assert.match(said(back), /now follow what you choose for that computer\./);
    // A choice it doesn't know is refused without a call.
    const odd = await post({
      action: "transcripts",
      machine: "laptop-0001",
      transcripts: "maybe",
    });
    assert.match(said(odd), /failed=Choose where its transcripts go\./);
  });

  void test("Billing at a machine limit of $0 names no day it lifts, since it holds as the month turns (githost#919)", async () => {
    if (server === undefined) throw new Error("the workers aren't up");
    const ns = await server.getDurableObjectNamespace(
      "TenantDomain",
      "githost-web",
    );
    const reached = async (limit: number): Promise<string> => {
      await ns
        .get(ns.idFromName("t101"))
        .fetch("https://tenant/__machine-limit", {
          method: "PUT",
          body: String(limit),
        });
      const page = await fetch(`${base}/settings/billing`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
      return (
        /December(?:'|&#39;)s limit is reached\.[\s\S]*?Agents then/
          .exec(await page.text())?.[0]
          .replace(/<[^>]+>/g, "")
          .replace(/\s+/g, " ") ?? ""
      );
    };
    try {
      assert.match(
        await reached(4_000_000),
        /machine until [^.]*2026[^.]*, or until your limit is raised\. Agents/,
      );
      assert.match(
        await reached(0),
        /machine until your limit is raised\. A limit of \$0 holds as the month turns too\. Agents/,
      );
      assert.equal(await reached(20_000_000), "");
    } finally {
      await reached(20_000_000);
    }
  });

  void test("a limit reached this month is said once on each codespace page, with the way to raise it (githost#739)", async () => {
    const limited = await startWorkers({
      workers: [
        { dir: app, text: { SERVICE_KEYS: makeKeys().service.web ?? "" } },
        mockAuth(SIGN_IN, true, false, "minutes"),
        mockRepo(),
      ],
      port: 0,
      persist: join(state, "limited"),
      onLog: () => undefined,
    });
    try {
      const at = (await limited.ready).origin;
      await seedDirectory(limited);
      const ask = (path: string, form?: Record<string, string>) =>
        fetch(at + path, {
          headers: {
            cookie: `githost_session=${SESSION}; tz=America%2FLos_Angeles`,
            origin: at,
          },
          redirect: "manual",
          ...(form === undefined
            ? {}
            : { method: "POST", body: new URLSearchParams(form) }),
        });
      // The month turns at midnight UTC: the afternoon before, for this reader. It's marked up as a time, so the
      // browser writes it again where the server only guessed the zone.
      const lifts =
        /start until <time datetime="2027-01-01T00:00:00[^"]*"[^>]*data-f="day-time"[^>]*>Dec 31 at 4:00.PM<\/time>/g;
      const more = /href="\/settings\/billing\/plan"[^>]*>\s*Get more minutes/g;
      for (const path of [
        "/codespaces",
        "/codespaces/terminals",
        "/codespaces/new?repo=acceptance/atlas",
        "/codespaces/week-numbers-3333333333333333/settings",
      ]) {
        const page = await (await ask(path)).text();
        assert.equal([...page.matchAll(lifts)].length, 1, path);
        assert.equal([...page.matchAll(more)].length, 1, path);
      }
      // One asleep can't be signed in to or woken now, so it's only asleep. One that's up still asks (githost#163).
      const rowOf = (page: string, name: string): string => {
        const from = page.indexOf(`data-live-part="about:${name}-`);
        assert.notEqual(from, -1, name);
        return page.slice(from, page.indexOf("</li>", from));
      };
      const list = await (await ask("/codespaces")).text();
      for (const name of ["wren", "plover"]) {
        const row = rowOf(list, name);
        assert.match(row, /data-standing="asleep"/);
        assert.match(row, />\s*Open\s*</);
        assert.doesNotMatch(row, /Sign in|sign in|Standing by|Wakes when/);
      }
      assert.match(rowOf(list, "harbor-2"), /Waiting for you to sign in/);
      // Those signing out everywhere stopped come back, but none starts.
      assert.match(list, /They come back asleep, with agents let in/);
      assert.match(list, />\s*Put them back\s*</);
      assert.match(list, /aria-label="Put atlas back"/);
      const put = await fetch(at + "/codespaces", {
        method: "POST",
        headers: { cookie: `githost_session=${SESSION}`, origin: at },
        redirect: "manual",
        body: new URLSearchParams([
          ["action", "put-back"],
          ["name", "atlas-8888888888888888"],
          ["name", "tern-10101010101010101010101010101010"],
        ]),
      });
      assert.match(
        decodeURIComponent(
          (put.headers.get("location") ?? "").replaceAll("+", " "),
        ),
        /done=2 codespaces are back, asleep\. They can start once this month's limit lifts\./,
      );
      const terminals = await (await ask("/codespaces/terminals")).text();
      assert.match(rowOf(terminals, "wren"), /data-standing="asleep"/);
      assert.match(terminals, /1 codespace is waiting for you to sign in/);
      assert.doesNotMatch(terminals, />\s*Wake/);
      // Nothing that would start one is offered. One that's up stays up while it's used, so its agents may go on.
      const starts =
        /value="start"(?![^>]*Let )[^>]*>|>\s*Start(?: again|, and [^<]*)?\s*</;
      assert.doesNotMatch(list, starts);
      assert.match(list, />\s*Let scout go on\s*</);
      assert.match(terminals, />\s*Let scout go on\s*</);
      assert.doesNotMatch(
        await (await ask("/codespaces?select=1")).text(),
        starts,
      );
      assert.match(
        await (await ask("/codespaces/wren-1111111111111111/settings")).text(),
        />\s*Asleep\s*</,
      );
      // No press there that can only be refused.
      const settings = await (
        await ask("/codespaces/week-numbers-3333333333333333/settings")
      ).text();
      assert.match(
        settings,
        /can(?:'|&#39;)t start until this month(?:'|&#39;)s limit lifts\./,
      );
      assert.doesNotMatch(settings, /name="action" value="(?:start|stand-by)"/);
      // Her agent is out of minutes until the month turns: whose ran out, until when, and where to get more. Nothing
      // says it failed, or is waking.
      const waits = await (await ask("/agents/ada/builder-1")).text();
      assert.match(
        waits,
        /id="ah-state"[^>]*>(?:<svg[\s\S]*?<\/svg>)?Out of machine minutes</,
      );
      assert.match(
        waits,
        /<p class="ah-need[^>]*>\s*You(?:'|&#39;)ve used December(?:'|&#39;)s machine minutes\. It carries on by itself on <time[^>]*>Dec 31 at 4:00.PM<\/time>, or as soon as there are more minutes\.\s*<a href="\/settings\/billing\/plan"[^>]*>Get more minutes<\/a>/,
      );
      assert.doesNotMatch(
        waits,
        />(?:Failed|Waking)<|<form[^>]*data-wake-on-open|value="wake"/,
      );
      // The page of a codespace that's open as the minutes run out asks for the same.
      const heard: unknown = await (
        await ask("/-/machine/limit?codespace=harbor-2222222222222222")
      ).json();
      assert.partialDeepStrictEqual(heard, {
        limit: { kind: "minutes", mine: true, page: "/settings/billing/plan" },
      });
      // A form that can't make one counts down nothing beside the note.
      const form = await (await ask("/codespaces/new")).text();
      assert.doesNotMatch(
        form,
        /is left\.|data-left=|doesn(?:'|&#39;)t bill you/,
      );
      // A start refused for it comes back to the note, and says nothing failed.
      const start = await ask("/codespaces", {
        action: "start",
        name: "week-numbers-3333333333333333",
      });
      assert.equal(start.status, 303);
      assert.equal(start.headers.get("location"), "/codespaces?limit=1");
    } finally {
      await limited.dispose();
    }
    // At a limit on cost what's up sleeps within minutes, so nothing asks for a sign-in or lets an agent in there.
    const cost = await startWorkers({
      workers: [
        { dir: app, text: { SERVICE_KEYS: makeKeys().service.web ?? "" } },
        mockAuth(SIGN_IN, true, false, "cost"),
        mockRepo(),
      ],
      port: 0,
      persist: join(state, "cost"),
      onLog: () => undefined,
    });
    try {
      const at = (await cost.ready).origin;
      await seedDirectory(cost);
      for (const path of ["/codespaces", "/codespaces/terminals"]) {
        const page = await (
          await fetch(at + path, {
            headers: { cookie: `githost_session=${SESSION}` },
          })
        ).text();
        assert.match(page, /need while it(?:'|&#39;)s asleep\./, path);
        assert.doesNotMatch(page, /[Ww]aiting for you to sign in/, path);
        assert.doesNotMatch(page, />\s*(?:Let scout go on|Wake)/, path);
      }
    } finally {
      await cost.dispose();
    }
    // With none reached, nothing is said of one.
    const free = await fetch(`${base}/codespaces`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.doesNotMatch(await free.text(), /machine minutes|Get more minutes/);
  });

  void test("putting a codespace to sleep says what the agents there wait for (program#474)", async () => {
    const ask = async (q: string) =>
      (
        await fetch(`${base}/codespaces?${q}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    // harbor has two agents there, docs has none.
    assert.match(
      await ask("ask=stop&name=harbor-2222222222222222"),
      /It goes on from where it was when you let it, or ask it for something\. Until then it waits, even if you open its codespace\./,
    );
    const docs = await ask("ask=stop&name=docs-7777777777777777");
    assert.match(docs, /Put docs to sleep\?/);
    assert.doesNotMatch(docs, /Until then/);
    // One she stopped with scout at work: its row says so, and only the presses that name scout let it go on.
    const list = await ask("");
    assert.match(list, /scout waits, since you stopped this codespace\./);
    assert.match(
      list,
      /name="letGo" value="1"[^>]*>\s*<button[^>]*value="start"[^>]*>\s*Start, and scout goes on\s*</,
    );
    // Where she stopped agents too, one press lets them work there and starts it, and says it starts.
    assert.match(
      list,
      /name="letGo" value="1"[^>]*>\s*<button[^>]*value="stand-by"[^>]*>\s*Start, and let 2 agents go on\s*</,
    );
    assert.match(list, /2 agents wait, since you stopped agents here\./);
    // Its settings say who waits too, so they have the same press.
    const settings = await fetch(
      `${base}/codespaces/week-numbers-3333333333333333/settings`,
      { headers: { cookie: `githost_session=${SESSION}` } },
    );
    assert.match(
      await settings.text(),
      /action="\/codespaces"[^>]*>(?:\s*<input[^>]*>)*\s*<button[^>]*value="start"[^>]*>\s*Start, and scout goes on\s*</,
    );
    // Opened again, it's up, and only scout waits: the press names scout, and answers for scout.
    assert.match(
      list,
      /name="up" value="1"[^>]*>\s*<button[^>]*value="start"[^>]*>\s*Let scout go on\s*</,
    );
    const press = await fetch(`${base}/codespaces`, {
      method: "POST",
      body: new URLSearchParams([
        ["action", "start"],
        ["name", "harbor-2222222222222222"],
        ["said", "harbor"],
        ["goes", "scout goes on"],
        ["letGo", "1"],
        ["up", "1"],
      ]),
      headers: { cookie: `githost_session=${SESSION}`, origin: base },
      redirect: "manual",
    });
    const to = press.headers.get("location") ?? "";
    assert.match(
      decodeURIComponent(to.replaceAll("+", " ")),
      /done=scout goes on in harbor\./,
    );
    // Its row answers the press, with nothing left to press twice, and the page follows it from there.
    const stamped = press.headers.getSetCookie().map((c) => c.split(";")[0]);
    const landed = (
      await (
        await fetch(new URL(to, base), {
          headers: {
            cookie: [`githost_session=${SESSION}`, ...stamped].join("; "),
          },
        })
      ).text()
    ).replaceAll("&#39;", "'");
    assert.match(landed, /<div data-live-page data-live/);
    const from = landed.indexOf(
      'data-live-part="about:harbor-2222222222222222"',
    );
    const answered = landed.slice(from, landed.indexOf("</li>", from));
    assert.match(answered, /Agents awake/);
    assert.match(answered, /scout goes on now\./);
    assert.doesNotMatch(answered, /scout waits|Let scout go on/);
    // Those three are the only forms that carry it: Select's Start, for several, names nobody.
    assert.equal([...list.matchAll(/name="letGo"/g)].length, 3);
    assert.doesNotMatch(
      await ask("select=1"),
      /name="letGo"[^>]*form="cs-many"/,
    );
  });

  void test("the page of terminals wakes without setting a stopped agent going, and names the one a press lets go on", async () => {
    const T = "/codespaces/terminals";
    const opened = await fetch(base + T, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    const page = (await opened.text()).replaceAll("&#39;", "'");
    const row = (name: string): string => {
      const from = page.search(new RegExp(`id="${name}-\\d{16}"`));
      assert.ok(from !== -1, name);
      return page.slice(from, page.indexOf("</li>", from));
    };
    const asleep = row("week-numbers");
    assert.match(asleep, /scout waits, since you stopped this codespace/);
    assert.match(asleep, /value="start"[^>]*>\s*Wake\s*</);
    assert.doesNotMatch(asleep, /goes? on\s*</);
    const up = row("harbor");
    assert.match(up, /scout waits, since you stopped this codespace/);
    assert.match(up, /value="let-go"[^>]*>\s*Let scout go on\s*</);
    assert.match(up, /name="goes" value="scout goes on"/);
    const press = await fetch(base + T, {
      method: "POST",
      body: new URLSearchParams([
        ["action", "let-go"],
        ["name", "harbor-2222222222222222"],
        ["said", "harbor"],
        ["goes", "scout goes on"],
      ]),
      headers: { cookie: `githost_session=${SESSION}`, origin: base },
      redirect: "manual",
    });
    assert.equal(press.status, 303);
    const to = press.headers.get("location") ?? "";
    assert.match(
      decodeURIComponent(to.replaceAll("+", " ")),
      /done=scout goes on in harbor\./,
    );
    // Its queue hasn't heard yet, and the row answers the press where it was, with nothing left to press twice.
    const stamped = press.headers.getSetCookie().map((c) => c.split(";")[0]);
    const after = await fetch(new URL(to, base), {
      headers: {
        cookie: [`githost_session=${SESSION}`, ...stamped].join("; "),
      },
    });
    const landed = (await after.text()).replaceAll("&#39;", "'");
    const from = landed.search(/id="harbor-\d{16}"/);
    const answered = landed.slice(from, landed.indexOf("</li>", from));
    assert.match(answered, /scout goes on now\./);
    assert.doesNotMatch(answered, /scout waits|value="let-go"/);
  });

  void test("the Code menu clones, downloads and opens a codespace; the viewer's own here come as it opens", async () => {
    const get = (path: string, session?: string) =>
      fetch(base + path, {
        headers:
          session === undefined ? {} : { cookie: `githost_session=${session}` },
        redirect: "manual",
      });
    const page = await (await get("/acceptance/atlas/tree", SESSION)).text();
    assert.match(page, /aria-label="Code"/);
    assert.match(page, /Download ZIP/);
    // It says which branch, the default one too.
    assert.match(
      page,
      /href="\/codespaces\/new\?repo=acceptance%2Fatlas&(?:amp;|#38;)?ref=main"/,
    );
    assert.match(page, /New codespace on <code[^>]*>main<\/code>/);
    assert.match(
      page,
      /data-codespaces-here="\/acceptance\/atlas\/codespaces\/menu"/,
    );
    const topic = await (
      await get("/acceptance/atlas/tree?ref=refs/heads/topic/000", SESSION)
    ).text();
    assert.match(
      topic,
      /href="\/codespaces\/new\?repo=acceptance%2Fatlas&(?:amp;|#38;)?ref=topic%2F000"/,
    );
    const menu = "/acceptance/atlas/codespaces/menu";
    const mine = await get(menu, SESSION);
    assert.equal(mine.headers.get("cache-control"), "private, no-store");
    const rows = await mine.text();
    assert.match(rows, /harbor-2[\s\S]*Waiting for you to sign in/);
    assert.match(rows, /href="\/codespaces\/week-numbers-3333333333333333"/);
    assert.match(rows, /All your codespaces/);
    assert.doesNotMatch(rows, /scratch|ledger|<html/);
    assert.doesNotMatch(rows, /data-codespaces-no/);
    // Where its owner has said no, who decided; its own owner is led to where it's changed.
    const no = await (
      await get("/acceptance/empty-repo/codespaces/menu", SESSION)
    ).text();
    assert.match(no, /data-codespaces-no[^>]*>acceptance chooses who may use/);
    assert.match(no, /href="\/orgs\/acceptance\/settings\/codespaces"/);
    // An agent has no codespaces of its own, and nobody signed out is answered.
    assert.equal((await get(menu, AGENT_SESSION)).status, 404);
    assert.equal((await get(menu)).status, 401);
    const agents = await (
      await get("/acceptance/atlas/tree", AGENT_SESSION)
    ).text();
    assert.doesNotMatch(agents, /New codespace/);
  });

  void test("a person makes codespaces, acts on one or several, and hears what a delete takes first", async () => {
    const send = (
      path: string,
      form?: readonly (readonly [string, string])[],
    ) =>
      fetch(base + path, {
        ...(form === undefined
          ? {}
          : {
              method: "POST",
              body: new URLSearchParams(form.map(([k, v]) => [k, v])),
            }),
        headers: { cookie: `githost_session=${SESSION}`, origin: base },
        redirect: "manual",
      });
    const text = async (r: Promise<Response>) =>
      (await (await r).text()).replaceAll("&#39;", "'");
    const to = async (r: Promise<Response>) => {
      const res = await r;
      assert.equal(res.status, 303, await res.text());
      return decodeURIComponent(
        (res.headers.get("location") ?? "").replaceAll("+", " "),
      );
    };
    const NEW = "/codespaces/new";
    const filled = await text(
      send(`${NEW}?repo=acceptance/atlas&ref=main&next=/ada`),
    );
    assert.match(filled, /name="repo"[^>]*value="acceptance\/atlas"/);
    assert.match(filled, /name="ref"[^>]*value="main"/);
    // Prices where a limit makes them count, or that it isn't billed: both at once left people asking which.
    assert.notEqual(
      /for each hour/.test(filled),
      /doesn(?:'|&#39;)t bill you/.test(filled),
    );
    assert.equal(
      /for each hour/.test(filled),
      /class="cn-rate"[^>]*>\$/.test(filled),
    );
    const make = (over: Record<string, string>) =>
      send(
        NEW,
        Object.entries({
          repo: "acceptance/atlas",
          ref: "main",
          setupFor: "acceptance/atlas",
          size: "standard-2",
          count: "1",
          key: "one-press",
          ...over,
        }),
      );
    // One opens; several made for agents open on their terminals; others, on the list.
    assert.equal(
      await to(make({ next: "/ada" })),
      "/codespaces/atlas-9999999999999999?next=/ada",
    );
    assert.equal(
      await to(make({ key: "k2", count: "3", standingBy: "on" })),
      "/codespaces/terminals",
    );
    assert.match(
      await to(make({ key: "k3", count: "2", repo: "", ref: "" })),
      /^\/codespaces\?done=2 codespaces made\./,
    );
    // Refused, the form comes back as it was, saying why.
    const wrong = await make({ key: "k4", ref: "gone", name: "kept" });
    assert.equal(wrong.status, 422);
    const again = await wrong.text();
    assert.match(again, /The repository has no branch gone\./);
    assert.match(again, /name="name"[^>]*value="kept"/);
    assert.match(again, /name="key" value="k4"/);
    assert.match(again, /value="standard-2" checked/);
    for (const [repo, said] of [
      ["atlas", /Name the repository as owner\/name/],
      ["acceptance/none", /There's no repository acceptance\/none/],
      [
        "acceptance/old-atlas",
        /acceptance\/old-atlas is now acceptance\/atlas/,
      ],
    ] as const)
      assert.match(await text(make({ key: "k5", repo })), said);
    // Whoever may not hears so before they fill it in.
    assert.match(
      await text(send(`${NEW}?repo=acceptance/empty-repo`)),
      /acceptance chooses who may use codespaces/,
    );

    const C = "/codespaces";
    const HARBOR = "harbor-2222222222222222";
    const WEEKS = "week-numbers-3333333333333333";
    const list = await text(send(C));
    // Its person's access to ledger's repository ended: it doesn't open, and says until when it's kept.
    const ledger = list.slice(
      list.indexOf(">ledger<"),
      list.indexOf(">scratch<"),
    );
    assert.match(
      ledger,
      /It won(?:'|&#39;)t open, because your access to its repository ended\. Given access again before [\s\S]*?, you(?:'|&#39;)ll find it as you left it\.<\/p>\s*<p[^>]*>What you hadn(?:'|&#39;)t pushed was saved there on [\s\S]*?, for its owners, on the branch<\/p>\s*<p[^>]*><code[^>]*>ended\/ada\/ledger-5{16}\/20261219T090000Z<\/code><\/p>\s*<p[^>]*>What(?:'|&#39;)s in grace\/scratch-notes isn(?:'|&#39;)t saved, because githost can(?:'|&#39;)t push there for you\.<\/p>\s*<p[^>]*>2 files were too large to save: model\.bin and tides\/all\.csv\./,
    );
    assert.doesNotMatch(
      ledger,
      /href="\/codespaces\/ledger-5{16}"|Let agents work|value="start"/,
    );
    assert.doesNotMatch(list, /still opens as yours/);
    // What isn't saved anywhere else is on its disk alone: Delete, and the question it asks, say so plainly.
    const ledgerSettings = `${C}/ledger-5555555555555555/settings`;
    assert.match(
      await text(send(ledgerSettings)),
      /<strong[^>]*>Saved nowhere else: what(?:'|&#39;)s in grace\/scratch-notes, and files too large to save \(model\.bin and tides\/all\.csv\)\.<\/strong> Deleting it loses that for good/,
    );
    assert.match(
      await text(send(`${ledgerSettings}?confirm=delete`)),
      /<strong[^>]*>Only on this disk:<\/strong> what(?:'|&#39;)s in grace\/scratch-notes, and files too large to save \(model\.bin and tides\/all\.csv\)\. Deleting loses it for good\./,
    );
    // Deleting names each repository's work, says what githost couldn't look at, and "nothing" only on a whole look.
    const weeksAsk = await text(send(`${C}/${WEEKS}/settings?confirm=delete`));
    assert.match(
      weeksAsk,
      /ada\/week-numbers: 3 commits and 1 changed file\.<\/li>\s*<li[^>]*>ada\/week-numbers, in old-scribe(?:'|&#39;)s folder: 1 commit and 1 changed file\.<\/li>\s*<li[^>]*>ada\/week-numbers, in scout(?:'|&#39;)s folder: 1 commit and 1 changed file\.<\/li>\s*<li[^>]*>grace\/scratch-notes: 1 stash\.<\/li>\s*<li[^>]*>githost couldn(?:'|&#39;)t look in 1 more\./,
    );
    // And whose folder each agent's file in no repository is in.
    assert.match(weeksAsk, /Files in no repository:/);
    assert.doesNotMatch(weeksAsk, /data-unpushed=/);
    assert.match(
      await text(send(`${C}/scratch-6666666666666666/settings?confirm=delete`)),
      /Everything in its repositories is pushed/,
    );
    // One that's awake is asked again from the browser, and until then says nobody could look.
    const harborAsk = await text(
      send(`${C}/${HARBOR}/settings?confirm=delete`),
    );
    assert.match(
      harborAsk,
      /data-unpushed="\/-\/machine\/unpushed\?codespace=harbor-2{16}&(?:amp;|#38;)?auto=1"/,
    );
    assert.match(harborAsk, /githost hasn(?:'|&#39;)t been able to look/);
    const fresh = await send(`/-/machine/unpushed?codespace=${HARBOR}&auto=1`);
    assert.equal(fresh.status, 200);
    assert.match(await fresh.text(), /"commits":2/);
    // Agents are in harbor, so stopping it asks; nobody is in docs, so it doesn't.
    assert.match(list, new RegExp(`ask=stop&(?:amp;|#38;)?name=${HARBOR}`));
    assert.doesNotMatch(list, /ask=stop&(?:amp;|#38;)?name=docs/);
    assert.match(
      await text(send(`${C}?ask=stop&name=${HARBOR}`)),
      /An agent at work there stops now, and its conversation is kept/,
    );
    const press = (...form: (readonly [string, string])[]) => to(send(C, form));
    assert.match(
      await press(
        ["action", "start"],
        ["name", WEEKS],
        ["said", "week-numbers"],
      ),
      /done=You started week-numbers\./,
    );
    assert.match(
      await press(["action", "stop"], ["name", HARBOR], ["name", "gone-1"]),
      /done=You put 1 codespace to sleep\./,
    );
    assert.match(
      await press(["action", "delete"], ["name", "gone-1"]),
      /failed=That codespace is gone already\./,
    );
    assert.match(
      await press(["action", "start"]),
      /failed=Choose at least one/,
    );
    // Those signing out everywhere stopped are above the rest, with when each was made, and go back together or one by one.
    const out = list.slice(
      list.indexOf("Stopped when you were signed out everywhere"),
      list.indexOf("Other codespaces"),
    );
    assert.match(
      out,
      /name="name" value="atlas-8{16}"[\s\S]*?name="name" value="tern-(?:10){8}"[\s\S]*?value="put-back"[^>]*>Put them back as they were</,
    );
    assert.match(
      out,
      /The one that was running starts, and the rest stay asleep, with agents let in where they were before\. If someone else got into your account, first delete any you didn't make\./,
    );
    assert.equal(out.match(/>Made </g)?.length, 2);
    assert.match(out, /aria-label="Put atlas back as it was"/);
    assert.match(out, /ask=delete&(?:amp;|#38;)?name=atlas-8{16}/);
    // One stopped for a revoked token isn't among them: it says so on its own row.
    assert.doesNotMatch(out, /probe/);
    assert.match(
      list,
      /It's stopped, because the token that made it, <strong[^>]*>laptop scripts<\/strong>, was revoked/,
    );
    assert.match(
      await press(
        ["action", "put-back"],
        ["name", `atlas-${"8".repeat(16)}`],
        ["name", `tern-${"10".repeat(8)}`],
      ),
      /done=2 codespaces are back\. Those that were running are starting again\./,
    );
    assert.match(
      await press(
        ["action", "put-back"],
        ["name", `atlas-${"8".repeat(16)}`],
        ["said", "atlas"],
      ),
      /done=atlas is back, asleep as it was\./,
    );
    // One that was up says which it was, so its row answers before its queue has heard.
    assert.match(
      await press(
        ["action", "put-back"],
        ["name", `atlas-${"8".repeat(16)}`],
        ["said", "atlas"],
        ["up", "1"],
      ),
      /back=atlas-8{16}/,
    );
    // Choosing several, they're in the one list with the rest.
    // Several at once: a box beside each, and what a delete takes from each before it's done.
    const many = await text(send(`${C}?select=1`));
    assert.match(
      many,
      new RegExp(`type="checkbox" name="name" value="${WEEKS}"`),
    );
    const both = await text(
      send(`${C}?ask=delete&name=${WEEKS}&name=${HARBOR}`),
    );
    assert.match(both, /Delete harbor and week-numbers\?/);
    assert.match(both, />Delete 2 codespaces</);
    assert.match(both, /ada\/week-numbers: 3 commits and 1 changed file\./);
    assert.match(both, /2 agents\. Any at work will stop/);
    assert.match(
      both,
      /Their repositories, and everything pushed there, stay as they are\./,
    );
    // One that couldn't start doesn't open, so deleting it offers no opening first.
    const failed = await text(
      send(`${C}?ask=delete&name=notes-${"4".repeat(16)}`),
    );
    assert.match(failed, /Delete notes\?/);
    assert.doesNotMatch(failed, /Open it to push first/);

    const S = `${C}/${WEEKS}/settings`;
    const save = (over: Record<string, string>) =>
      send(
        S,
        Object.entries({
          action: "save",
          displayName: "weeks",
          size: "standard-3",
          idleMinutes: "60",
          retentionDays: "30",
          ...over,
        }),
      );
    assert.match(await to(save({})), /settings\?done=Saved\./);
    // Kept for less time than it has slept, it would go now, so that's asked, with the rest kept.
    const due = await save({ retentionDays: "1" });
    assert.equal(due.status, 409);
    const asked = await due.text();
    assert.match(asked, /Delete week-numbers now\?/);
    assert.match(asked, /type="hidden" name="displayName" value="weeks"/);
    assert.match(
      await to(save({ retentionDays: "1", evenIfDue: "1" })),
      /^\/codespaces\?done=week-numbers is deleted\./,
    );
    assert.match(
      await to(send(S, [["action", "delete"]])),
      /^\/codespaces\?done=week-numbers is deleted\./,
    );
  });

  void test("a codespace's settings list the folders its retired agents left, and delete one as it was seen (githost#778)", async () => {
    const at = "/codespaces/harbor-2222222222222222/settings";
    // What a press answered is shown only with the cookie its redirect sets (lib/flash.ts).
    const get = async (path: string, stamp = "") =>
      (
        await (
          await fetch(base + path, {
            headers: { cookie: `githost_session=${SESSION}; ${stamp}` },
          })
        ).text()
      ).replaceAll("&#39;", "'");
    const page = await get(at);
    assert.match(page, /Folders of retired agents/);
    assert.match(
      page,
      /4 files found that are saved nowhere else: notes\.md, plan\.md, totals\.csv and 1 more\./,
    );
    assert.match(
      page,
      /In acceptance\/harbor, 2 commits and 1 changed file were never pushed\./,
    );
    assert.match(page, /githost couldn't look in it/);
    assert.match(page, /githost is about to look in it\./);
    // One that was only stopped can come back to its folder, so it isn't here; and one nobody looked in since it was
    // retired has nothing to say yes to.
    assert.doesNotMatch(page, /ada\/builder's folder/);
    assert.equal(
      [...page.matchAll(/aria-label="Delete ada\/[\w-]+'s folder/g)].length,
      3,
    );
    // Each opens in the workspace, but the one that still has a session there.
    assert.deepEqual(
      [...page.matchAll(/aria-label="Open (ada\/[\w-]+)'s folder/g)].map(
        (m) => m[1],
      ),
      ["ada/old-scribe", "ada/indexer", "ada/fixer"],
    );
    assert.match(
      page,
      /href="\/codespaces\/harbor-2{16}\?agent=ada\/old-scribe"/,
    );
    const ask = await get(`${at}?folder=ada/indexer`);
    assert.match(ask, /Delete indexer's folder\?/);
    assert.match(ask, /1\.8 GB in all[\s\S]*?\/workspaces\/agents\/indexer/);
    const looked = /name="looked" value="(\d+)"/.exec(ask)?.[1] ?? "";
    const press = (agent: string) =>
      fetch(base + at, {
        method: "POST",
        redirect: "manual",
        headers: { cookie: `githost_session=${SESSION}`, origin: base },
        body: new URLSearchParams({ action: "clear", agent, looked }),
      });
    const did = await press("ada/indexer");
    assert.equal(did.status, 303, (await did.text()).slice(0, 2000));
    const gone = did.headers.get("location") ?? "";
    // Until the codespace says how it stands since, the row stays hidden. The stand-in looks again at every read, so
    // that's asked with a look later than its.
    const later = new URL(gone, base);
    later.searchParams.set("looked", String(Date.now()));
    const after = await get(later.pathname + later.search);
    const stamp = did.headers
      .getSetCookie()
      .map((c) => c.split(";")[0] ?? "")
      .join("; ");
    assert.match(
      await get(gone, stamp),
      /indexer's folder is deleted, which freed 1\.8 GB\./,
    );
    assert.doesNotMatch(after, /Delete ada\/indexer's folder/);
    const changed =
      (await press("ada/old-scribe")).headers.get("location") ?? "";
    assert.match(changed, /folder=ada%2Fold-scribe&was=\d+/);
    assert.match(
      await get(changed),
      /Something in it changed, so nothing was deleted\. Here is what githost found since\./,
    );
    assert.match(
      await get(`${at}?folder=ada/old-scribe&was=${String(Date.now())}`),
      /githost is looking at it again/,
    );
    // Asleep, nothing there can be deleted: one press starts it, for them all.
    const asleep = await get(
      "/codespaces/week-numbers-3333333333333333/settings",
    );
    assert.match(asleep, /value="start"[^>]*>\s*Start week-numbers\s*</);
    assert.match(
      asleep,
      /id="folder-ada\/scribe"[\s\S]*?githost saves what scribe hadn't pushed, and looks in its folder, the next time week-numbers starts\./,
    );
    assert.doesNotMatch(asleep, /Delete ada\/[\w-]+'s folder/);
  });

  void test("a codespace whose repository is still being cloned shows it from githost meanwhile", async () => {
    const res = await fetch(`${base}/codespaces/harbor-2-1111111111111111`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    const html = (await res.text()).replaceAll("&quot;", '"');
    assert.match(html, /"standIn":\[0,\{"repo":\[0,"acceptance\/atlas"\]/);
  });

  void test("a codespace's page is its person's, and an agent at work there has a place of its own", async () => {
    const C = "/codespaces/harbor-2222222222222222";
    const read = async (path: string) => {
      const res = await fetch(base + path, {
        headers: { cookie: `githost_session=${SESSION}`, origin: base },
      });
      const html = await res.text();
      return {
        status: res.status,
        html: html.replaceAll("&#39;", "'").replaceAll("&quot;", '"'),
      };
    };
    const yours = await read(C);
    assert.equal(yours.status, 200);
    assert.match(yours.html, /<title>Codespace harbor\b/);
    assert.doesNotMatch(yours.html, /"as":\[0,/);
    // Up with its repository, nothing stands in for it.
    assert.doesNotMatch(yours.html, /"standIn":\[0,\{/);
    // The awake one comes first.
    assert.match(yours.html, /acceptance\/scout[\s\S]*ada\/builder-1/);
    // An agent's own place, by its name as somebody might type it.
    const place = await read(`${C}?agent=Acceptance/scout`);
    assert.match(place.html, /<title>scout in harbor\b/);
    assert.match(place.html, /"as":\[0,"s1"\]/);
    // A link kept after the agent left says so, with who's there and the ways on.
    const left = await read(`${C}?agent=acceptance/lookout`);
    assert.equal(left.status, 200);
    assert.match(left.html, /lookout isn't at work in harbor/);
    assert.match(left.html, /href="\/agents\/acceptance\/lookout"/);
    assert.match(
      left.html,
      /href="\/codespaces\/harbor-2{16}\?agent=acceptance\/scout"/,
    );
    assert.match(left.html, /Started in harbor again, it goes on from there/);
    // Retired, the folder it left opens in the workspace, by its login, with what's only there and where it can go.
    const retired = await read(`${C}?agent=Ada/old-scribe`);
    assert.match(retired.html, /<title>old-scribe's folder in harbor\b/);
    assert.match(retired.html, /"as":\[0,"ada\/old-scribe"\]/);
    assert.match(retired.html, /"ended":\[0,"retired"\]/);
    assert.match(
      retired.html,
      /In acceptance\/harbor, 2 commits and 1 changed file were never pushed\./,
    );
    assert.match(
      retired.html,
      /\/codespaces\/harbor-2{16}\/settings#folder-ada\/old-scribe"/,
    );
    const nobody = await read(`${C}?agent=acceptance/tide`);
    assert.match(nobody.html, /No agent is called acceptance\/tide now/);
    assert.doesNotMatch(nobody.html, /its folder is still there/);
    // What isn't a name opens one's own files.
    const odd = await read(`${C}?agent=${encodeURIComponent("<b>x</b>")}`);
    assert.match(odd.html, /<title>Codespace harbor\b/);
    // The open page asks again who's there.
    const again = await read(
      "/-/machine/agents?codespace=harbor-2222222222222222",
    );
    assert.deepEqual(
      (
        JSON.parse(again.html) as {
          session: string;
          login: string;
          state: string;
          held: boolean;
          agentId?: number;
        }[]
      ).map((a) => [a.session, a.login, a.state, a.held, a.agentId]),
      [
        ["s1", "acceptance/scout", "awake", false, undefined],
        ["s2", "ada/builder-1", "asleep", true, undefined],
      ],
    );
    // How each is, is asked of its home; null of one whose home doesn't answer for it. builder-1 works on, and waits for
    // her word on its goal meanwhile.
    const standing = await read(
      "/-/machine/agents?codespace=harbor-2222222222222222&place=ada/builder-1",
    );
    assert.deepEqual(
      (
        JSON.parse(standing.html) as {
          stands: { is: string; yours: boolean; asked: boolean } | null;
        }[]
      ).map(({ stands }) =>
        stands === null ? null : [stands.is, stands.yours, stands.asked],
      ),
      [null, ["working", false, true]],
    );
    // What builder-1 was in the middle of goes on, or its session ends: only one that's there, and only from here.
    const press = (what: string, from = base) =>
      fetch(`${base}/-/machine/${what}`, {
        method: "POST",
        headers: { cookie: `githost_session=${SESSION}`, origin: from },
      });
    const harbor = "codespace=harbor-2222222222222222";
    for (const what of ["go-on", "end"]) {
      assert.equal((await press(`${what}?${harbor}&session=s2`)).status, 202);
      assert.equal((await press(`${what}?${harbor}&session=s9`)).status, 404);
      assert.equal(
        (await press(`${what}?${harbor}&session=s2`, "https://else.example"))
          .status,
        403,
      );
      assert.equal(
        (await press(`${what}?codespace=nobodys-1111111111111111&session=s2`))
          .status,
        404,
      );
    }
    // Writing to one from its place sends what its own page's box does, and only from here.
    const tell = (agent: string, body: unknown, from = base) =>
      fetch(`${base}/-/machine/tell?agent=${agent}`, {
        method: "POST",
        headers: {
          cookie: `githost_session=${SESSION}`,
          origin: from,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const told = await tell("ada/builder-1", { text: "Run the tests" });
    assert.equal(told.status, 200);
    assert.match(
      ((await told.json()) as { done: string }).done,
      /^Sent to builder-1/,
    );
    assert.equal((await tell("ada/builder-1", { text: " " })).status, 422);
    assert.equal((await tell("ada/builder-1", {})).status, 422);
    assert.equal((await tell("builder-1", { text: "Hi" })).status, 400);
    assert.equal(
      (await tell("ada/builder-1", { text: "Hi" }, "https://else.example"))
        .status,
      403,
    );
    // Nobody else's, and nobody's when the list can't be read: one's own files still open.
    assert.equal(
      (await read("/-/machine/agents?codespace=nobodys-1111111111111111"))
        .status,
      404,
    );
    assert.equal((await read("/codespaces/docs-7777777777777777")).status, 200);
  });

  void test("an administrator reads which version runs, the security fix first, and stops the daily look; Home says a fix waits", async () => {
    const page = `${base}/settings/instance/version`;
    const as = (path: string, session: string, init: RequestInit = {}) =>
      fetch(path, {
        ...init,
        headers: { cookie: `githost_session=${session}`, origin: base },
        redirect: "manual",
      });
    assert.equal((await as(page, AGENT_SESSION)).status, 404);
    const html = await (await as(page, SESSION)).text();
    assert.match(
      html,
      /githost 1\.3\.0 fixes a security fault in the version you run/,
    );
    assert.ok(html.indexOf(">1.3.0<") < html.indexOf(">1.4.0<"));
    assert.match(html, /branch(?:'|&#39;)s &lt;name&gt;/);
    assert.match(html, /Make a new R2 token first\./);
    assert.match(html, /0123456<\/strong>, later than 1\.2\.0/);
    assert.doesNotMatch(html, /Nothing newer/);
    const home = await (await as(`${base}/`, SESSION)).text();
    assert.match(home, /githost 1\.3\.0 fixes a security fault/);
    assert.doesNotMatch(
      await (await as(`${base}/`, AGENT_SESSION)).text(),
      /fixes a security fault/,
    );
    const save = (fields: Record<string, string>) =>
      as(page, SESSION, { method: "POST", body: new URLSearchParams(fields) });
    // A form that lost its checkbox changes nothing.
    assert.match((await save({})).headers.get("location") ?? "", /failed=/);
    assert.match(
      (await save({ look_was: "on" })).headers.get("location") ?? "",
      /done=githost\+no\+longer\+looks/,
    );
    assert.match(
      await (await as(page, SESSION)).text(),
      /Not looking for newer versions\./,
    );
    // Back on after days off, nothing heard since: it says it may be missing one, never "nothing newer".
    await save({ look_was: "off", look: "on" });
    const stale = await (await as(page, SESSION)).text();
    assert.match(
      stale,
      /hasn(?:'|&#39;)t been able to read the list of releases from GitHub since <time[^>]*>[^<]+<\/time>, so there may be a newer version\./,
    );
    assert.doesNotMatch(stale, /Nothing newer|Not looking for newer/);
  });

  void test("an administrator reads what's stuck, the worst first, and Home says what it may mean; nobody else does", async () => {
    const as = async (path: string, session: string) => {
      const r = await fetch(`${base}${path}`, {
        headers: { cookie: `githost_session=${session}` },
      });
      // Its words alone, as they're read.
      const words = (await r.text())
        .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, "")
        .replace(/<\/(?:p|h2)>/g, " ")
        .replace(/<[^>]+>/g, "")
        .replaceAll("&#39;", "'")
        .replace(/\s+/g, " ");
      return { status: r.status, words };
    };
    const access =
      "Access that somebody ended, such as a leaked token's, may still work.";
    const page = "/settings/instance/stuck";
    assert.equal((await as(page, AGENT_SESSION)).status, 404);
    const { words } = await as(page, SESSION);
    const [first, second, last] = [
      words.indexOf(access),
      words.indexOf("What somebody used or paid for may be counted wrong."),
      words.indexOf("A list or a count may be out of date."),
    ];
    assert.ok(first !== -1 && first < second && second < last, words);
    // A repository by its number alone, and an account that's gone by its own.
    assert.match(words, /In repository 41 Failing since/);
    assert.match(
      words,
      /In ada's work, .*, account 999001's work, .* and 1 other place Failing since .*The step is reach\/cut\./,
    );
    assert.match(words, /In ada's computers/);
    const said = `${access} githost keeps trying. See what's stuck`;
    assert.ok((await as("/", SESSION)).words.includes(said));
    assert.ok(!(await as("/", AGENT_SESSION)).words.includes(access));
  });

  void test("an administrator names an owner of an organization nobody can run", async () => {
    const page = `${base}/settings/instance/organizations`;
    const cookie = `githost_session=${SESSION}`;
    const html = await (await fetch(page, { headers: { cookie } })).text();
    assert.match(html, />orchard<\/a>/);
    assert.doesNotMatch(html, />acceptance<\/a><\/p>/);
    assert.doesNotMatch(html, /Some may be missing/);
    assert.match(html, /These organizations have no owner/);
    // With none to list, it doesn't say that those it lists have no owner.
    const past = await (
      await fetch(`${page}?after=1`, { headers: { cookie } })
    ).text();
    assert.match(past, /No more organizations\./);
    assert.doesNotMatch(past, /These organizations have no owner/);
    assert.doesNotMatch(past, /page-header-desc/);
    const name = (login: string, step_in_why = "Its only owner has left") =>
      fetch(page, {
        method: "POST",
        body: new URLSearchParams({ org: "orchard", login, step_in_why }),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    // It asks why, since the new owner is told (githost#766).
    const unsaid = await name("grace", "");
    assert.equal(unsaid.status, 200);
    assert.match(await unsaid.text(), /Say why\./);
    const done = await name("grace");
    assert.equal(done.status, 303);
    assert.match(
      done.headers.get("location") ?? "",
      /done=grace\+is\+an\+owner\+of\+orchard/,
    );
    // Each refusal says why, with the name still typed.
    for (const [login, why] of [
      ["ines", /account is revoked/],
      ["hopper", /has an owner who can sign in/],
      ["nobody", /no person here called nobody/],
      ["acceptance", /no person here called acceptance/],
    ] as const) {
      const r = await name(login);
      assert.equal(r.status, 200, login);
      const said = await r.text();
      assert.match(said, why);
      assert.match(said, new RegExp(`value="${login}"`));
    }
    const stranger = await fetch(page, { redirect: "manual" });
    assert.notEqual(stranger.status, 200);
  });

  void test("sign-in never redirects off-site", async () => {
    const headers = {
      origin: base,
      "content-type": "application/x-www-form-urlencoded",
    };
    const res = await fetch(`${base}/signin?next=//evil.example/`, {
      method: "POST",
      body: new URLSearchParams({ name: "ada", token: TOKEN }),
      headers,
      redirect: "manual",
    });
    assert.equal(res.headers.get("location"), "/");
  });

  void test("cross-origin form posts are refused", async () => {
    const res = await fetch(`${base}/acceptance/atlas/pull/2`, {
      method: "POST",
      body: new URLSearchParams({ action: "merge" }),
      headers: {
        origin: "http://evil.example",
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.equal(res.status, 403);
  });

  void test("a conversation's boxes preview what's written in them as it will be posted, in a fixed number of calls (githost#471)", async () => {
    const at = `${base}/acceptance/atlas/preview`;
    const ask = (
      body: Record<string, string>,
      headers: Record<string, string> = {
        cookie: `githost_session=${SESSION}`,
      },
    ) =>
      fetch(at, {
        method: "POST",
        body: new URLSearchParams(body),
        headers: { origin: base, ...headers },
        redirect: "manual",
      });
    const res = await ask({ text: "Seen in **Lyon**." });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.ok(Number(res.headers.get("x-githost-web-subrequests")) <= 7);
    const html = await res.text();
    assert.match(html, /Lyon/);
    assert.doesNotMatch(html, /<html|<header/, "the text alone, no page");
    assert.match(
      await (await ask({ text: " \n" })).text(),
      /Nothing to preview/,
    );
    // A suggestion is drawn over the lines it would replace, what it changes in them marked.
    const suggested = await (
      await ask({
        text: "```suggestion\nlet b = 2;\n```",
        original: "let a = 1;",
      })
    ).text();
    assert.match(suggested, /Suggested change/);
    assert.match(suggested, /let <u[^>]*>a<\/u> = <u[^>]*>1<\/u>;/);
    assert.match(suggested, /let <u[^>]*>b<\/u> = <u[^>]*>2<\/u>;/);
    const long = await ask({ text: "x".repeat(65_537) });
    assert.equal(long.status, 422);
    assert.match(await long.text(), /longer than 65,536 characters/);
    assert.notEqual((await ask({ text: "Hello" }, {})).status, 200);
    assert.equal(
      (await fetch(at, { headers: { cookie: `githost_session=${SESSION}` } }))
        .status,
      405,
    );
    // Every box of Markdown in a conversation has it, hidden until its script is there.
    for (const [path, boxes] of [
      ["issues/new", 1],
      ["issues/5", 1],
      ["issues/5?edit=1", 2],
    ] as const) {
      const page = await (
        await fetch(`${base}/acceptance/atlas/${path}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
      assert.equal(
        page.split('data-md-box="/acceptance/atlas/preview"').length - 1,
        boxes,
        path,
      );
    }
  });

  void test("review actions post, then redirect with the outcome", async () => {
    const post = (id: number, body: Record<string, string>) =>
      fetch(`${base}/acceptance/atlas/pull/${id}`, {
        method: "POST",
        body: new URLSearchParams(body),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie: `githost_session=${SESSION}`,
        },
        redirect: "manual",
      });
    const outcome = (res: Response) =>
      new URL(res.headers.get("location")!, base).searchParams;
    const c = await post(3, { action: "comment", body: "Please add a test." });
    assert.equal(c.status, 303);
    assert.match(outcome(c).get("done")!, /^Comment posted/);
    const m = await post(3, { action: "merge" });
    assert.match(outcome(m).get("failed")!, /conflicts in src\/parse\.ts/);
    const ok = await post(2, { action: "merge" });
    assert.match(
      outcome(ok).get("done")!,
      /^Merged into main as [0-9a-f]{8}\./,
    );
    const inline = await post(4, {
      action: "verdict",
      verdict: "approve",
      return: "/",
      title: "Speed up quoting",
    });
    assert.equal(inline.headers.get("location")!.split("?")[0], "/");
    assert.match(outcome(inline).get("done")!, /^“Speed up quoting”: Approved/);
    const offsite = await post(4, {
      action: "verdict",
      verdict: "approve",
      return: "//evil.example/",
    });
    assert.match(
      offsite.headers.get("location")!,
      /^\/acceptance\/atlas\/pull\/4\?/,
    );
    // The page after shows the outcome its redirect stamped (lib/flash.ts), and only that one.
    const stampOf = /githost_flash=([^;]*)/.exec(
      ok.headers.get("set-cookie") ?? "",
    )?.[1];
    assert.ok(stampOf !== undefined, "the redirect stamps its outcome");
    const unstamped = await fetch(`${base}${ok.headers.get("location")!}`, {
      headers: { cookie: `githost_session=${SESSION}` },
      redirect: "manual",
    });
    assert.equal(unstamped.status, 303);
    assert.equal(unstamped.headers.get("location"), "/acceptance/atlas/pull/2");
    const page = await fetch(`${base}${ok.headers.get("location")!}`, {
      headers: {
        cookie: `githost_session=${SESSION}; githost_flash=${stampOf}`,
      },
    });
    const html = await page.text();
    assert.match(html, /role="status"/);
    assert.match(html, /Merged into main as cccccccc\./);
  });
});

void describe("docs", () => {
  // Prerendered pages are static assets (no Worker at all); /docs/search runs in the Worker and
  // must call nothing: the middleware counts every API call into x-githost-web-subrequests.
  void test("docs are readable signed out and make no subrequests", async () => {
    for (const path of [
      "/docs",
      "/docs/api/auth",
      "/docs/using/ci",
      "/docs/contributing/architecture",
      "/docs/search?q=push+refused",
      "/docs/search.json?q=token",
    ]) {
      const res = await fetch(base + path, { redirect: "manual" });
      assert.equal(res.status, 200, path);
      const used = res.headers.get("x-githost-web-subrequests");
      assert.ok(used === null || used === "0", `${path}: ${used} subrequests`);
    }
    // A page whole, as its file has it: an agent's fetching tool sums up the page itself (githost#1111).
    const whole = await fetch(`${base}/docs/using/put-a-site-online.txt`);
    assert.equal(whole.status, 200);
    assert.match(whole.headers.get("content-type") ?? "", /^text\/plain/);
    const guide = readFileSync(
      new URL("../../../docs/using/put-a-site-online.md", import.meta.url),
      "utf8",
    );
    assert.equal(
      await whole.text(),
      guide.replace(/^---\n[\s\S]*?\n---\n/, "").trimStart(),
    );
    const hits = (await (
      await fetch(`${base}/docs/search.json?q=merge+queue`)
    ).json()) as { hits: { href: string }[] };
    assert.ok(hits.hits.some((h) => h.href === "/docs/api/pulls#merge-queue"));
    const page = await (await fetch(`${base}/docs/search?q=self-host`)).text();
    assert.match(page, /<mark>self-?host/i);
    // The header: a server island the static page asks for. Its prerendered fallback is Sign in
    // alone (it can't ask whether joining is open); signed out, the island asks (one call) and adds
    // Get started where it is; signed in, the app's own (the avatar menu), at the shell's calls.
    const home = await (await fetch(`${base}/docs`)).text();
    const island = /fetch\("(\/_server-islands\/DocsHeader\?[^"]+)"/.exec(
      home,
    )?.[1];
    assert.ok(island !== undefined, "no header island on /docs");
    assert.match(home, /<header class="app-header">[\s\S]*?Sign in/);
    assert.doesNotMatch(
      /<header class="app-header">[\s\S]*?<\/header>/.exec(home)?.[0] ?? "",
      /Get started/,
    );
    const out = await fetch(base + island);
    assert.equal(out.status, 200);
    // Any other island, signed out, draws nothing: sent to sign in, its fetch put the sign-in page,
    // h1 and all, inside a public repository's.
    const other = await fetch(`${base}/_server-islands/ModsHere?e=x&p=y&s=z`, {
      redirect: "manual",
    });
    assert.equal(other.status, 200);
    assert.equal(await other.text(), "");
    // Signed out, the island asks one thing: whether joining is open (for Get started).
    assert.equal(out.headers.get("x-githost-web-subrequests"), "1");
    assert.match(out.headers.get("cache-control") ?? "", /private/);
    const outHtml = await out.text();
    // Both ways in come back to the page, not to the island.
    assert.match(outHtml, /href="\/signin\?next=%2Fdocs"[^>]*>Sign in/);
    // The mock enables no sign-in provider, so joining is closed: the island says Sign in alone too.
    assert.doesNotMatch(outHtml, /Get started/);
    // Signed out, only what works: the brand, Docs (current here), Sign in (and Get started where
    // joining is open); no
    // sections, which would each ask to sign in, and no search, which finds nothing signed out.
    assert.match(outHtml, /href="\/docs" aria-current="page"/);
    assert.doesNotMatch(
      outHtml,
      />Overview<|>Repositories<|>Activity<|Search or jump to/,
    );
    const signedIn = await fetch(base + island, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.ok(Number(signedIn.headers.get("x-githost-web-subrequests")) <= 2);
    assert.match(await signedIn.text(), /Account: ada/);
    // An address with no page: a docs 404 offering search for its words, still calling nothing.
    const miss = await fetch(`${base}/docs/using/rotate-a-token`, {
      redirect: "manual",
    });
    assert.equal(miss.status, 404);
    // As every 404: it says nothing of how it was answered.
    assert.equal(miss.headers.get("x-githost-web-subrequests"), null);
    assert.match(
      await miss.text(),
      /No docs page at this address[\s\S]*value="using rotate a token"/,
    );
    // A page's file name: 301 to the page, which, as every signed-out redirect, says nothing of how it was answered.
    const file = await fetch(`${base}/docs/using/mods.md`, {
      redirect: "manual",
    });
    assert.equal(file.status, 301);
    assert.equal(file.headers.get("location"), "/docs/using/mods");
    assert.equal(file.headers.get("x-githost-web-subrequests"), null);
  });

  void test("every docs page has its h1, and every /docs link and #anchor in it resolves", () => {
    // The prerendered pages, as built (build.format "file": /docs/api/auth is docs/api/auth.html),
    // among the Build Output's assets.
    const root = join(app, ".cloudflare/output/v1/workers/default/assets");
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true }))
        if (e.isDirectory()) walk(join(dir, e.name));
        else if (e.name.endsWith(".html")) files.push(join(dir, e.name));
    };
    walk(join(root, "docs"));
    files.push(join(root, "docs.html"));
    const route = (file: string): string =>
      file.slice(root.length).replace(/\.html$/, "");
    const ids = new Map<string, Set<string>>();
    const html = new Map<string, string>();
    for (const f of files) {
      const h = readFileSync(f, "utf8");
      html.set(route(f), h);
      ids.set(
        route(f),
        new Set([...h.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!)),
      );
    }
    assert.ok(files.length > 30, `${files.length} pages`);
    const failures: string[] = [];
    for (const [from, h] of html) {
      if (!/<h1[\s>]/.test(h)) failures.push(`${from}: no h1`);
      if (!/<meta name="description" content="[^"]+"/.test(h))
        failures.push(`${from}: no meta description`);
      for (const [, href] of h.matchAll(/<a\s[^>]*href="([^"]+)"/g)) {
        const [path, hash] = href!.replace(/&amp;/g, "&").split("#") as [
          string,
          string | undefined,
        ];
        const target = path === "" ? from : path;
        if (
          !target.startsWith("/docs") ||
          target.startsWith("/docs/search") ||
          target.startsWith("/docs/shots/")
        )
          continue;
        const found = ids.get(target.replace(/\/$/, ""));
        if (found === undefined)
          failures.push(`${from}: ${href} (no such page)`);
        else if (
          hash !== undefined &&
          hash !== "" &&
          !found.has(decodeURIComponent(hash))
        )
          failures.push(`${from}: ${href} (no such anchor)`);
      }
    }
    assert.deepEqual(failures, [], `\n${failures.join("\n")}`);
  });
});

void describe("axe in jsdom (structure, names, ARIA; no layout, so contrast is checked in contrast.test.ts)", () => {
  const axeSource = readFileSync(
    require.resolve("axe-core/axe.min.js"),
    "utf8",
  );
  void test("every page is axe-clean", async () => {
    const { JSDOM, VirtualConsole } = require("jsdom") as Jsdom;
    const failures: string[] = [];
    for (const [path, heading, who] of PAGES) {
      const res = await fetch(base + path, {
        headers: cookiesOf(who),
      });
      const html = await res.text();
      const dom = new JSDOM(html, {
        url: base + path,
        runScripts: "outside-only",
        pretendToBeVisual: true,
        virtualConsole: new VirtualConsole(),
      });
      const { window } = dom;
      const h1 = window.document.querySelector("h1")?.textContent?.trim() ?? "";
      if (!h1.includes(heading))
        failures.push(`${path}: h1 is "${h1}", expected "${heading}"`);
      window.document
        .querySelectorAll("details")
        .forEach((d) => (d.open = true));
      window.eval(axeSource);
      const result = await window.axe.run(window.document, {
        runOnly: {
          type: "tag",
          values: [
            "wcag2a",
            "wcag2aa",
            "wcag21a",
            "wcag21aa",
            "wcag22aa",
            "best-practice",
          ],
        },
        rules: { "color-contrast": { enabled: false } },
      });
      for (const v of result.violations)
        failures.push(
          `${path} ${v.id} (${v.impact}): ${v.help}\n    ${v.nodes
            .slice(0, 3)
            .map(
              (n) =>
                n.target.join(" ") +
                " — " +
                n.failureSummary.replace(/\n/g, " "),
            )
            .join("\n    ")}`,
        );
      window.close();
    }
    assert.deepEqual(failures, [], `\n${failures.join("\n")}`);
  });
});

void describe("in a browser", () => {
  const AXE_OFF = (process.env.UI_TEST_AXE_OFF ?? "")
    .split(",")
    .filter(Boolean);
  const axeSource = readFileSync(
    require.resolve("axe-core/axe.min.js"),
    "utf8",
  );

  async function signedIn(
    colorScheme: "light" | "dark",
    width = 1280,
  ): Promise<BrowserContext> {
    const ctx = await browser!.newContext({
      colorScheme,
      viewport: { width, height: width < 600 ? 844 : 900 },
    });
    const url = new URL(base);
    await ctx.addCookies([
      {
        name: "githost_session",
        value: SESSION,
        domain: url.hostname,
        path: "/",
        httpOnly: true,
      },
    ]);
    return ctx;
  }

  void test("Home and the agents' list keep up while one waits for the reader, but not under a box they opened (githost#746)", async (t) => {
    if (browser === undefined) return t.skip(browserError);
    const ctx = await signedIn("light", 390);
    try {
      const page = await ctx.newPage();
      const old = (sel: string) =>
        page
          .locator(sel)
          .first()
          .evaluate((e) => {
            e.textContent = "Waiting for you";
          });
      await page.goto(`${base}/`);
      // builder-1's question: whoever asked her is in the one list of what waits, not among those at work.
      const asked = page.locator(".wt-quote", { hasText: "I kept one format" });
      await asked.evaluate((e) => {
        e.textContent = "As it was";
      });
      await asked.waitFor({ timeout: 20_000 });
      await page.goto(`${base}/agents`);
      await page.locator("[data-write-open]").first().click();
      const box = page.locator("[data-row-box]");
      await box.waitFor();
      await page.locator("h1").click();
      await old(".sr-back");
      await page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === "/agents" &&
          r.request().resourceType() === "fetch",
        { timeout: 20_000 },
      );
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(await box.count(), 1);
      assert.equal(
        await page.locator(".sr-back").first().textContent(),
        "Waiting for you",
      );
    } finally {
      await ctx.close();
    }
  });

  void test("a page in a pull request's fork is read through that pull request, and leads back to it (githost#1054)", async () => {
    const getAs = async (path: string, session: string) =>
      (
        await fetch(`${base}${path}`, {
          headers: { cookie: `githost_session=${session}` },
        })
      ).text();
    const at = "b".repeat(40);
    const page = await getAs(
      `/acceptance/atlas/open?ref=${at}&path=site%2Findex.html&pull=7`,
      SESSION,
    );
    for (const read of ["frame", "raw"])
      assert.match(
        page,
        new RegExp(
          `/acceptance/atlas/${read}\\?ref=${at}&(?:amp;|#38;)?path=site%2Findex\\.html&(?:amp;|#38;)?pull=7"`,
        ),
      );
    assert.match(page, /Not a githost page/);
    assert.match(page, /From commit bbbbbbb, maybe not part of atlas/);
    assert.match(page, /href="\/acceptance\/atlas\/pull\/7\/files"/);
    // By a branch's name it's the repository's own, whatever the address says of a pull request.
    const own = await getAs(
      "/acceptance/atlas/open?ref=main&path=site%2Findex.html&pull=7",
      SESSION,
    );
    assert.doesNotMatch(own, /pull=7"/);
  });

  void test("a web page shows the pictures and styles beside it that its source names, and nothing a script asks for (githost#1054)", async (t) => {
    if (browser === undefined) return t.skip(browserError);
    const ctx = await signedIn("light", 390);
    const page = await ctx.newPage();
    try {
      const read: string[] = [];
      page.on("request", (r) => {
        const at = new URL(r.url());
        if (at.pathname === "/acceptance/atlas/raw")
          read.push(at.searchParams.get("path") ?? "");
      });
      await page.goto(`${base}/acceptance/atlas/blob?path=site%2Findex.html`);
      const shown = page.frameLocator("[data-page] iframe");
      const width = (id: string): Promise<number> =>
        shown.locator(id).evaluate(async (e) => {
          if (!(e instanceof HTMLImageElement)) return -1;
          await e.decode().catch(() => undefined);
          return e.naturalWidth;
        });
      const styled = (
        id: string,
        what: "color" | "backgroundImage",
      ): Promise<string> =>
        shown.locator(id).evaluate((e, w) => getComputedStyle(e)[w], what);
      await shown.locator("#boat[src^='blob:']").waitFor();
      await shown.locator("#gone[data-failed]").waitFor();
      assert.equal(await width("#boat"), 40);
      assert.notEqual(await width("#sized"), 0);
      // A stylesheet's own pictures count from its folder, and one it imports is in it.
      assert.equal(await styled("#h", "color"), "rgb(1, 2, 3)");
      for (const id of ["#h", "#own"])
        assert.match(
          await styled(id, "backgroundImage"),
          /^url\("data:image\/png;base64,/,
        );
      // Each once, and never the one only a script names; a script in a file of its own isn't run.
      assert.deepEqual(read.toSorted(), [
        "site/index.html",
        "site/look/colors.css",
        "site/look/site.css",
        "site/pictures/boat.png",
        "site/pictures/dot.png",
        "site/pictures/gone.png",
      ]);
      assert.equal(await width("#added img"), 0);
      const says = await page.locator("[data-says]").textContent();
      assert.match(
        says ?? "",
        /^This page (?:has a script in a file of its own, menu\.js|asks for gone\.png, which isn't on githost at this version|asks for a picture in another file, secret\.png)/,
      );
      // Its copy for the printer has the picture too, in itself.
      await shown.locator("#print").click();
      const copied = page.frameLocator(".rp-copy").locator("#boat");
      await copied.waitFor({ state: "attached" });
      assert.match(
        (await copied.getAttribute("src")) ?? "",
        /^data:image\/png;base64,/,
      );
      // Saved to send, it's one file with those in it, and what isn't in it is said (githost#1068).
      await page.getByRole("button", { name: "More about this page" }).click();
      await page
        .getByText(/^(?:Anybody with the link|Only people who can read) /)
        .waitFor();
      // What's saved is kept here too: a browser that's lent to the tests may refuse to put a file anywhere.
      await page.evaluate(() => {
        const made = URL.createObjectURL.bind(URL);
        URL.createObjectURL = (blob) => {
          if (blob instanceof Blob)
            Object.assign(globalThis, { savedPage: blob.text() });
          return made(blob);
        };
      });
      const [saved] = await Promise.all([
        page.waitForEvent("download"),
        page.getByRole("button", { name: "Save the page to send it" }).click(),
      ]);
      assert.equal(saved.suggestedFilename(), "index.html");
      // The menu would cover what's said of the copy.
      await page
        .getByRole("button", { name: "Save the page to send it" })
        .waitFor({ state: "hidden" });
      const text = await page.evaluate<unknown>("savedPage");
      const sent = await ctx.newPage();
      assert.ok(typeof text === "string");
      await sent.setContent(text);
      assert.equal(
        await sent
          .locator("#boat")
          .evaluate((e) =>
            e instanceof HTMLImageElement ? e.naturalWidth : 0,
          ),
        40,
      );
      assert.equal(
        await sent.locator("#h").evaluate((e) => getComputedStyle(e).color),
        "rgb(1, 2, 3)",
      );
      await page
        .locator("[data-says]", {
          hasText:
            /^Saved a copy as index\.html\..* (?:gone\.png and menu\.js|menu\.js and gone\.png) aren't in the copy/,
        })
        .waitFor();
    } finally {
      await ctx.close();
    }
  });

  for (const width of [390, 1280])
    void test(`a web page in a repository runs, remembers, and can't leave (githost#773, ${width})`, async (t) => {
      if (browser === undefined) return t.skip(browserError);
      const ctx = await signedIn("light", width);
      const page = await ctx.newPage();
      const at = `${base}/acceptance/atlas/blob?path=tally.html`;
      const shown = page.frameLocator("[data-page] iframe");
      const count = async (): Promise<string> => {
        const n = shown.locator("#n");
        await n.waitFor();
        return (await n.textContent()) ?? "";
      };
      await page.goto(at);
      assert.equal(await count(), "0");
      const says = page.locator("[data-says]");
      await says.filter({ hasText: "cdn.example.com" }).waitFor();
      assert.equal(
        await says.textContent(),
        "This page asks for a script from cdn.example.com, which isn't loaded here.",
      );
      const frameTop = (): Promise<number> =>
        page
          .locator("[data-page]")
          .evaluate((e) => e.getBoundingClientRect().top + scrollY);
      const top = await frameTop();
      await shown.getByRole("button", { name: "Add one" }).click();
      await shown.getByRole("button", { name: "Add one" }).click();
      assert.equal(await count(), "2");
      // Nothing moved under the thumb that pressed, though the page has saved something now.
      await page
        .getByRole("button", { name: "More about this page" })
        .waitFor();
      assert.equal(await frameTop(), top);
      // Whose it is stays in sight, and on a phone nothing else of the file's page does.
      assert.match(
        (await page.locator(".rp-who").innerText()).replace(/\s+/g, " "),
        width > 767
          ? /^From your agent builder-1 atlas ?· Saved in this browser, not on githost$/
          : /^From your agent builder-1 Saved in this browser, not on githost$/,
      );
      assert.equal(
        await page.locator("[data-file-bar]").isVisible(),
        width > 767,
      );
      // Two rows, whatever it's called, when it's the reader's own agent's: only its names are cut.
      if (width < 768)
        assert.deepEqual(
          await page.locator(".rp-who").evaluate((who) => {
            const strong = who.querySelector("strong");
            const inside = who.querySelector(".rp-in");
            const before = who.getBoundingClientRect().height;
            if (strong !== null)
              strong.textContent = "From your agent " + "tide-".repeat(20);
            if (inside !== null)
              inside.textContent = "harbor/" + "tide-".repeat(20);
            const saved = who.querySelector<HTMLElement>("[data-saved]");
            const line = who.getBoundingClientRect();
            return {
              taller: line.height - before,
              out:
                (saved?.getBoundingClientRect().right ?? Infinity) > line.right,
            };
          }),
          { taller: 0, out: false },
        );
      await page.reload();
      assert.equal(await count(), "2");
      // Somebody else's says first that it isn't githost's, and is said whole.
      const cut = await page.locator(".rp-who").evaluate((who) => {
        const was = who.innerHTML;
        who.classList.remove("rp-own");
        who.innerHTML = `<strong>Not a githost page</strong><span class="rp-where"><span class="rp-in">Made by ${"tide-".repeat(20)}, in harbor/${"tide-".repeat(20)}</span></span>`;
        const out = [...who.querySelectorAll("*")].some(
          (e) => e.scrollWidth > who.clientWidth + 1,
        );
        who.classList.add("rp-own");
        who.innerHTML = was;
        return out;
      });
      assert.equal(cut, false);

      // The page can scroll what's around it, and the line that says whose it is stays in sight all the same.
      const scrolledTo = async (): Promise<number> => {
        await shown.locator("body").evaluate((body) => {
          body.insertAdjacentHTML(
            "beforeend",
            '<p style="margin-top: 3000px"></p>',
          );
          body.lastElementChild?.scrollIntoView({ block: "end" });
        });
        await new Promise((r) => setTimeout(r, 500));
        // On top of whatever else is there, not only inside the window.
        return page.locator(".rp-who").evaluate((who) => {
          const r = who.getBoundingClientRect();
          const top = document.elementFromPoint(r.left + 20, r.top + 5);
          return top !== null && who.contains(top) ? r.top : -1;
        });
      };
      const line = await scrolledTo();
      assert.ok(line >= 0 && line < 720, String(line));
      if (width > 767)
        assert.ok((await page.evaluate(() => scrollY)) > 0, "it did scroll");

      // Filling the window, it's the same page with the same count.
      await page.goto(`${base}/acceptance/atlas/open?path=tally.html`);
      assert.equal(await count(), "2");
      assert.ok((await scrolledTo()) < 100);
      assert.ok((await scrolledTo()) >= 0);
      // A phone's keyboard moves what's seen down, and the line goes with it.
      const pushed = await ctx.newPage();
      await pushed.addInitScript(() => {
        const seen = Object.assign(new EventTarget(), {
          offsetTop: 0,
          offsetLeft: 0,
        });
        Object.defineProperty(globalThis, "visualViewport", { value: seen });
        Object.assign(globalThis, {
          pushDown: (by: number) => {
            seen.offsetTop = by;
            seen.dispatchEvent(new Event("scroll"));
          },
        });
      });
      for (const view of ["open", "blob"]) {
        await pushed.goto(`${base}/acceptance/atlas/${view}?path=tally.html`);
        await pushed.frameLocator("[data-page] iframe").locator("#n").waitFor();
        const top = (): Promise<number> =>
          pushed.locator(".rp-who").evaluate((who) => {
            const r = who.getBoundingClientRect();
            const on = document.elementFromPoint(r.left + 20, r.top + 5);
            return on !== null && who.contains(on) ? r.top : -1;
          });
        const lay = await top();
        assert.ok(lay >= 0, view);
        const down = lay + 100;
        await pushed.evaluate(`pushDown(${String(down)})`);
        const went = await top();
        assert.ok(went >= down && went < down + 20, `${view}: ${String(went)}`);
        await pushed.evaluate("pushDown(0)");
        assert.equal(await top(), lay, view);
      }
      await pushed.close();
      await page.bringToFront();
      // A link goes nowhere by itself: the page around it offers it.
      await shown.getByRole("link", { name: "Soup" }).click();
      const leave = says.getByRole("link", {
        name: "Open recipes.example.com",
      });
      await leave.waitFor();
      assert.equal(
        await leave.getAttribute("href"),
        "https://recipes.example.com/soup",
      );
      // One that reloads itself comes back as it was.
      await new Promise((r) => setTimeout(r, 5_000));
      await shown.getByRole("button", { name: "Start over" }).click();
      await new Promise((r) => setTimeout(r, 3_000));
      assert.equal(await count(), "2");
      await page.getByRole("button", { name: "More about this page" }).click();
      await page.getByRole("button", { name: "Start afresh…" }).click();
      await page.getByRole("button", { name: "Forget it all" }).click();
      await shown.locator("#n", { hasText: "0" }).waitFor();

      // Signed out in another tab, this one keeps nothing more of theirs.
      const other = await ctx.newPage();
      await other.goto(`${base}/acceptance/atlas/blob?path=README.md`);
      await other.evaluate(() => {
        localStorage.setItem("pages-left", "1");
      });
      await page.bringToFront();
      await shown.getByRole("button", { name: "Add one" }).click();
      await says.filter({ hasText: "Somebody signed out" }).waitFor();
      assert.deepEqual(
        await page.evaluate(() =>
          Object.keys(localStorage).filter((k) => k.startsWith("page:")),
        ),
        [],
      );
      await ctx.close();
    });

  // Safari's engine too where the platform lends one ($PROGRAM_WEBKIT): GitHub's machines have none.
  for (const engine of ["Chrome", "WebKit"] as const)
    void test(`a page written to break out of its frame gets nothing out (githost#773, ${engine})`, async (t) => {
      const lent = process.env.PROGRAM_WEBKIT ?? "";
      if (browser === undefined) return t.skip(browserError);
      if (engine === "WebKit" && lent === "")
        return t.skip("no WebKit here (PROGRAM_WEBKIT)");
      const at =
        engine === "Chrome" ? browser : await playwright().webkit.connect(lent);
      try {
        // The same page in a frame with no wall reaches the outside, so silence means something.
        const open = engine === "WebKit" ? OPEN_IN_WEBKIT : [];
        const [loose, beside, filling] = await Promise.all([
          unheld(at),
          gotOut(at, base, SESSION, "blob", open),
          gotOut(at, base, SESSION, "open", open),
        ]);
        for (const way of [
          "/fetch",
          "/xhr",
          "/picture",
          "/frame",
          "/script",
          CONNECTED,
          "a call",
        ])
          assert.ok(loose.includes(way), `${way} of ${loose.join(" ")}`);
        for (const out of [beside, filling]) {
          const { tried, ...rest } = {
            ...out,
            called: out.called.filter(
              (c) => engine === "Chrome" || c !== CONNECTED,
            ),
          };
          assert.ok(tried.length === 2 && tried.every((n) => n > 30));
          assert.deepEqual(rest, {
            got: [],
            called: [],
            walls: [
              "allow-scripts allow-forms",
              "clipboard-write *; web-share *",
              "allow-same-origin allow-modals",
              null,
            ],
            opened: [],
            broke: null,
            went: [],
          });
        }
      } finally {
        if (engine === "WebKit") await at.close();
      }
    });

  // A desktop and a phone: target size and reflow faults often show at one width only.
  for (const scheme of ["light", "dark"] as const)
    for (const width of [1280, 390]) {
      void test(`every page is axe-clean (${scheme}, ${width})`, async (t) => {
        if (browser === undefined) return t.skip(browserError);
        const ctx = await signedIn(scheme, width);
        const signedInPage = await ctx.newPage();
        const out = await browser.newContext({
          colorScheme: scheme,
          viewport: { width, height: width < 600 ? 844 : 900 },
        });
        const signedOutPage = await out.newPage();
        const joining = await browser.newContext({
          colorScheme: scheme,
          viewport: { width, height: width < 600 ? 844 : 900 },
        });
        await joining.addCookies([
          {
            name: "githost_join",
            value: "pending",
            domain: new URL(base).hostname,
            path: "/",
            httpOnly: true,
          },
        ]);
        const joiningPage = await joining.newPage();
        const failures: string[] = [];
        for (const [path, heading, who] of PAGES) {
          const page =
            who === "signed out"
              ? signedOutPage
              : who === "joining"
                ? joiningPage
                : signedInPage;
          // "load", not "networkidle": the activity island long-polls, so the network is never idle.
          await page.goto(base + path, { waitUntil: "load" });
          const h1 = (await page.locator("h1").first().innerText()).trim();
          if (!h1.includes(heading))
            failures.push(`${path}: h1 is "${h1}", expected "${heading}"`);
          // Open collapsed content so it's audited too. An overlay (a menu or picker whose panel is
          // positioned over the page) opens alone in use and covers what's under it by design;
          // opened all at once they'd cover each other's neighbors, so those close again (their
          // markup is audited in jsdom above).
          await page.evaluate(() => {
            const all: PageElement[] = [];
            document.querySelectorAll("details").forEach((d) => all.push(d));
            for (const d of all) d.open = true;
            for (const d of all) {
              const overlay = [...d.children].some(
                (c) =>
                  c.tagName !== "SUMMARY" &&
                  ["absolute", "fixed"].includes(getComputedStyle(c).position),
              );
              if (overlay) d.open = false;
            }
          });
          // Through DevTools, not an inline <script>: the page's CSP refuses those, as it should.
          await page.evaluate(`${axeSource}\n;undefined`);
          const result = await page.evaluate(
            (off: string[]) =>
              axe.run(document, {
                runOnly: {
                  type: "tag",
                  values: [
                    "wcag2a",
                    "wcag2aa",
                    "wcag21a",
                    "wcag21aa",
                    "wcag22aa",
                    "best-practice",
                  ],
                },
                rules: Object.fromEntries(
                  off.map((id) => [id, { enabled: false }]),
                ),
              }),
            AXE_OFF,
          );
          for (const v of result.violations)
            failures.push(
              `${path} [${scheme} ${width}] ${v.id} (${v.impact}): ${v.help}\n    ${v.nodes
                .slice(0, 3)
                .map(
                  (n) =>
                    n.target.join(" ") +
                    " — " +
                    n.failureSummary.replace(/\n/g, " "),
                )
                .join("\n    ")}`,
            );
        }
        await ctx.close();
        await out.close();
        await joining.close();
        assert.deepEqual(failures, [], `\n${failures.join("\n")}`);
      });
    }

  void test("keyboard: the first Tab reaches a visible skip link that moves focus to the content", async (t) => {
    if (browser === undefined) return t.skip(browserError);
    const ctx = await signedIn("light");
    const page = await ctx.newPage();
    await page.goto(`${base}/acceptance/atlas`);
    await page.keyboard.press("Tab");
    const skip = page.locator("a.skip");
    assert.equal(
      await skip.evaluate((el) => el === document.activeElement),
      true,
    );
    const box = await skip.boundingBox();
    assert.ok(
      box !== null && box.y >= 0,
      "skip link is on screen when focused",
    );
    const outline = await skip.evaluate(
      (el) => getComputedStyle(el).outlineStyle,
    );
    assert.notEqual(outline, "none", "focus is visible");
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "main");
    await ctx.close();
  });

  void test("Preview shows the comment being written, and Write goes back to it as it was", async (t) => {
    if (browser === undefined) return t.skip(browserError);
    const ctx = await signedIn("light");
    const page = await ctx.newPage();
    await page.goto(`${base}/acceptance/atlas/issues/5`);
    const box = page.locator("#comment-body");
    const form = page.locator("form", { has: box });
    const shown = form.getByRole("region", { name: "Preview" });
    await box.fill("Seen in Lyon too.");
    await form.getByRole("button", { name: "Preview" }).click();
    await shown.getByText("Seen in Lyon too.").waitFor();
    assert.equal(await box.isVisible(), false);
    // What's sent is the box's own text, whichever is showing.
    assert.equal(
      await form.evaluate((f) =>
        new FormData(f as HTMLFormElement).get("body"),
      ),
      "Seen in Lyon too.",
    );
    await form.getByRole("button", { name: "Write" }).click();
    assert.equal(await box.inputValue(), "Seen in Lyon too.");
    assert.equal(await box.evaluate((b) => b === document.activeElement), true);
    assert.equal(await shown.isVisible(), false);
    await ctx.close();
  });

  void test("a codespace a limit keeps asleep offers Start only once the limit has lifted, and starts by a press (githost#163)", async (t) => {
    if (browser === undefined) return t.skip(browserError);
    const ctx = await signedIn("light");
    const page = await ctx.newPage();
    let limited = true;
    let wakes = 0;
    await page.route("**/-/machine/**", async (route) => {
      const op = new URL(route.request().url()).pathname.split("/").at(-1);
      if (op === "limit")
        return route.fulfill({
          json: {
            limit: limited
              ? {
                  kind: "cost",
                  account: "ada",
                  mine: true,
                  setBy: "account",
                  until: Date.UTC(2027, 0, 1),
                  mayRaise: true,
                  page: "/settings/billing",
                }
              : null,
          },
        });
      if (op === "wake") {
        wakes++;
        return route.fulfill({
          status: 403,
          json: { type: "over-limit", message: "the month's limit is reached" },
        });
      }
      return route.fulfill({ status: 404, json: { type: "not-found" } });
    });
    await page.goto(`${base}/codespaces/week-numbers-3333333333333333`);
    await page.getByRole("link", { name: "Raise the limit" }).waitFor();
    const start = page.getByRole("button", { name: "Start week-numbers" });
    assert.equal(await start.count(), 0);
    limited = false;
    // Coming back to the page from raising it, which asks at most every two seconds.
    await page.waitForTimeout(2_100);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await start.waitFor();
    assert.equal(await page.getByText("limit").count(), 0);
    assert.equal(wakes, 1, "only its opening asked it to start");
    await ctx.close();
  });

  void test("the activity island hydrates and polls the merged feed's tail", async (t) => {
    if (browser === undefined) return t.skip(browserError);
    const ctx = await signedIn("light");
    const page = await ctx.newPage();
    const polled = page.waitForRequest(
      (r) =>
        r.url().includes("/-/read/events?") && r.url().includes("after=c1."),
    );
    await page.goto(`${base}/activity`);
    await polled;
    await page.getByRole("button", { name: "Pause updates" }).click();
    assert.equal(
      await page
        .getByRole("button", { name: "Resume updates" })
        .getAttribute("aria-pressed"),
      "true",
    );
    await ctx.close();
  });
});

void test("Home is no wider than a phone, however long the words it quotes from a mention (githost#157)", async (t) => {
  if (browser === undefined) return t.skip(browserError);
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  await ctx.addCookies([
    { name: "githost_session", value: SESSION, url: base },
  ]);
  const page = await ctx.newPage();
  await page.goto(`${base}/`);
  const said = page.locator(".mt li", { hasText: "Shall I give the reviews" });
  // What it's about is the way there (githost#1197).
  assert.match(
    (await said
      .getByRole("link", { name: "Rate limits" })
      .getAttribute("href")) ?? "",
    /\/issues\/3#issuecomment-42$/,
  );
  assert.equal(
    await page.evaluate<number>("document.documentElement.scrollWidth"),
    390,
  );
  await ctx.close();
});
