// Every question a page asks before it takes something away (docs/contributing/ui.md, "Confirm"): each is opened,
// read, pictured and canceled, and nothing is taken. Signed in as mara on the seeded team, with what the seed
// lacks made first: people, a team, invitations, keys, a Project shared with both, and somebody on her computer.
//
//   node scripts/look.ts --walk scripts/walk-questions.ts
import { joinComputer } from "../tests/runner/join.ts";
import type { Walk } from "./look.ts";

export const minutes = 40;

interface Question {
  readonly title: string;
  readonly text: string;
  readonly button: string;
  readonly red: boolean;
  readonly held: boolean;
  readonly cancels: number;
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const send = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<void> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    check(
      `made ready: ${method} ${path}`,
      r.ok,
      `${String(r.status)} ${(await r.text()).slice(0, 300)}`,
    );
  };
  /** One part made through the pages: what it can't make is said, and the rest goes on. */
  const ready = async (what: string, f: () => Promise<void>): Promise<void> => {
    const failed = await f().then(
      () => undefined,
      (e: unknown) => String(e).split("\n")[0],
    );
    check(`made ready: ${what}`, failed === undefined, failed);
  };
  const links = (part: string): Promise<string[]> =>
    page.evaluate<string[]>(
      `[...new Set([...document.querySelectorAll('main a[href*="${part}"]')].map((a) => a.getAttribute("href")))]`,
    );

  for (const who of ["ines", "noor", "tomas"])
    await send("PUT", `/api/admin/accounts/${who}`, { token: false });
  await send("PUT", "/api/admin/orgs/harbor/members/ines", { role: "member" });
  await send("POST", "/api/v3/orgs/harbor/teams", { name: "release" });
  await send("PUT", "/api/v3/orgs/harbor/teams/release/memberships/ines", {
    role: "member",
  });
  await send("PUT", "/api/v3/orgs/harbor/teams/release/repos/harbor/host", {
    permission: "push",
  });
  await send("PUT", "/api/v3/repos/harbor/host/collaborators/noor", {
    permission: "push",
  });
  await send("POST", "/api/v3/user/agents", { name: "scout" });
  const where = {
    hosts: ["api.example.com"],
    headers: [{ header: "authorization", how: "bearer" }],
    calls: null,
  };
  await send("POST", "/api/accounts/mara/keys", {
    name: "TIDE_KEY",
    value: "not-a-real-key-1",
    about: "Reads the tide tables.",
    where,
    agents: ["mara/scout"],
  });
  await send("POST", "/api/accounts/harbor/keys", {
    name: "CHART_KEY",
    value: "not-a-real-key-2",
    about: "Reads the charts.",
    where,
    agents: ["harbor/lead"],
  });
  await send(
    "PUT",
    `/api/accounts/harbor/keys/CHART_KEY/repositories/${encodeURIComponent("harbor/host")}`,
    {},
  );
  // lead passes its key on, so taking it is asked of both.
  await ready("lead passes CHART_KEY on to team-pages", async () => {
    const r = await fetch(
      `${base}/api/keys/CHART_KEY/agents/${encodeURIComponent("harbor/team-pages")}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${seed.agents["harbor/lead"] ?? ""}`,
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    if (!r.ok)
      throw new Error(`${String(r.status)} ${(await r.text()).slice(0, 200)}`);
  });
  await ready("tomas is invited to harbor", async () => {
    await page.goto(`${base}/orgs/harbor/people`);
    await page.getByLabel("Login").fill("tomas");
    await page.getByRole("button", { name: /^Invite$/ }).click();
    await page.getByText(/tomas is invited/).waitFor();
  });
  let project = "";
  await ready("a Project shared with ines and the release team", async () => {
    await page.goto(`${base}/harbor/host/projects`);
    await page.getByText("New project", { exact: true }).first().click();
    await page.getByLabel("Project name").fill("Night ferry");
    await page.getByRole("button", { name: "Create project" }).click();
    await page.waitForURL(/\/projects\/\d+/);
    project =
      /^.*\/projects\/\d+/.exec(new URL(page.url()).pathname)?.[0] ?? "";
    for (const [box, name] of [
      ["#pja-login", "ines"],
      ["#pja-team", "release"],
    ] as const) {
      await page.goto(`${base}${project}/settings/access`);
      const form = page.locator("form", { has: page.locator(box) });
      if (box === "#pja-team") await page.locator(box).selectOption(name);
      else await page.locator(box).fill(name);
      await form.locator("button[type=submit]").click();
      await page.waitForLoadState("load");
    }
  });
  // A computer of its own, which says it takes workflow jobs: the seeded one doesn't, and its report is the seed's.
  let computer = "";
  await ready("a computer that takes workflow jobs", async () => {
    const cedar = await joinComputer(base, {
      session: seed.session,
      org: "harbor",
      name: "cedar",
      capacity: 2,
    });
    const said = await fetch(`${base}/api/runner/report`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${cedar.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessions: [],
        folders: [],
        budgets: true,
        platform: { os: "macos", arch: "arm64" },
        workflows: { refused: null },
      }),
    });
    if (!said.ok) throw new Error(`report: ${String(said.status)}`);
    computer = `/orgs/harbor/settings/runners/${cedar.id}`;
  });
  await ready("ines may start agents on it", async () => {
    await page.goto(base + computer);
    await page.locator("#rv-allow").fill("ines");
    await page.locator('button[name=action][value="allow"]').click();
    await page.waitForLoadState("load");
  });
  // Offering it is a question too, reached by an address and not a link.
  const offer = `${computer}?offer=harbor%2Fhost`;
  if (computer !== "") await question(new URL(offer, base), "q00-offer");
  await ready("harbor/host's workflows run on it", async () => {
    await page.goto(base + offer);
    await page.locator('button[value="workflows-offer"]').click();
    await page.waitForLoadState("load");
  });

  // What a repository holds: a milestone with two issues in it and one with none, a webhook, an environment, a
  // release, and two branches deleted, whose commits githost keeps for a while.
  const at = "/api/v3/repos/harbor/host";
  const got = async <T>(method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(
        `${method} ${path}: ${String(r.status)} ${text.slice(0, 200)}`,
      );
    return (text === "" ? {} : JSON.parse(text)) as T;
  };
  const made: string[] = [];
  await ready("two milestones, one with two issues in it", async () => {
    const full = await got<{ number: number }>("POST", `${at}/milestones`, {
      title: "Winter timetable",
    });
    await got("POST", `${at}/milestones`, { title: "Spring timetable" });
    for (const title of ["Print the winter times", "Check the winter tides"])
      await got("POST", `${at}/issues`, { title, milestone: full.number });
  });
  await ready("a webhook", async () => {
    const hook = await got<{ id: number }>("POST", `${at}/hooks`, {
      name: "web",
      config: { url: "https://hooks.example.com/tides" },
    });
    made.push(`/harbor/host/settings/hooks/${String(hook.id)}`);
  });
  await ready("an environment", async () => {
    await got("PUT", `${at}/environments/production`, {});
    made.push("/harbor/host/settings/environments/production");
  });
  await ready("a release", async () => {
    await got("POST", `${at}/releases`, { tag_name: "v0.9.0", name: "Tides" });
    made.push("/harbor/host/releases/tag/v0.9.0");
  });
  let removal = "";
  await ready("two deleted branches, and one's commit looked for", async () => {
    const { default_branch } = await got<{ default_branch: string }>("GET", at);
    const tip = await got<{ object: { sha: string } }>(
      "GET",
      `${at}/git/ref/heads/${default_branch}`,
    );
    let commit = "";
    for (const branch of ["old-tides", "old-charts"]) {
      await got("POST", `${at}/git/refs`, {
        ref: `refs/heads/${branch}`,
        sha: tip.object.sha,
      });
      const put = await got<{ commit: { sha: string } }>(
        "PUT",
        `${at}/contents/${branch}.txt`,
        {
          message: `Keep ${branch}`,
          content: Buffer.from(`${branch}\n`).toString("base64"),
          branch,
        },
      );
      commit = put.commit.sha;
      await got("DELETE", `${at}/git/refs/heads/${branch}`);
    }
    made.push("/harbor/host/activity");
    const { id } = await got<{ id: number }>(
      "POST",
      `${at}/archived-refs/removals`,
      { commit },
    );
    for (let i = 0; i < 60 && removal === ""; i++) {
      const r = await got<{ state: string }>(
        "GET",
        `${at}/archived-refs/removals/${String(id)}`,
      );
      if (r.state === "ready")
        removal = `/harbor/host/activity/removals/${String(id)}`;
      else if (r.state !== "looking" && r.state !== "counting")
        throw new Error(`the removal is ${r.state}`);
      else await new Promise((done) => setTimeout(done, 1000));
    }
    if (removal === "") throw new Error("the removal was never ready");
    made.push(removal);
  });

  const seen = new Set<string>();
  const pages = [
    "/settings/keys/1",
    "/orgs/harbor/settings/keys/1",
    ...(computer === "" ? [] : [computer]),
    "/orgs/harbor/people",
    "/orgs/harbor/teams/release",
    ...(project === ""
      ? []
      : [`${project}/settings`, `${project}/settings/access`]),
    "/harbor/host/settings/access",
    "/harbor/host/settings",
    "/harbor/host/labels",
    "/harbor/host/milestones",
    "/harbor/host/branches",
    "/harbor/host/settings/actions",
    ...made,
    "/settings/tokens",
    "/settings/agents",
    "/settings/sign-in",
    "/orgs/harbor/settings",
    "/orgs/harbor/settings/member-privileges",
    "/agents/mara/scout",
    "/agents/harbor/lead",
  ];
  for (const path of pages) {
    const r = await page.goto(base + path);
    if (r?.status() !== 200) {
      check(`${path} opens`, false, r?.status());
      continue;
    }
    // Transfer asks once it's been told to whom, so its link opens a form.
    const asks = (await links("confirm="))
      .map((h) => new URL(h, page.url()))
      .filter((u) => u.searchParams.get("confirm") !== "transfer");
    console.log(`page ${path}: ${String(asks.length)} questions linked`);
    for (const ask of asks) {
      // One of each kind a page has: the second label asks as the first did. Each agent's key is its own question,
      // since it says who else loses it.
      const kind = `${ask.pathname} ${ask.searchParams.get("confirm") ?? ""} ${ask.searchParams.get("agent") ?? ""} ${path.endsWith("/milestones") ? ask.search : ""}`;
      if (seen.has(kind)) continue;
      seen.add(kind);
      await question(ask, `q${String(seen.size).padStart(2, "0")}`);
    }
  }
  // An agent's budget: one with some left, and one that has spent it all.
  for (const who of ["lead", "runner-pool"])
    await question(
      new URL(`/agents/harbor/${who}?tab=sessions&confirm=unbudget`, base),
      `budget-${who}`,
    );
  check("a page's worth of questions was read", seen.size > 15, seen.size);

  async function question(ask: URL, n: string): Promise<void> {
    // First as a person on a phone gets it: the question in view, with nothing scrolled by hand.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(ask.href);
    const box = page.locator("main .confirm").first();
    if ((await box.count()) === 0) {
      check(`${n} ${ask.pathname}${ask.search} asks`, false);
      return;
    }
    await page.waitForTimeout(300);
    const [top, bottom] = await page.evaluate<[number, number]>(
      `(() => { const r = document.querySelector("main .confirm-head").getBoundingClientRect(); return [r.top, r.bottom]; })()`,
    );
    check(`${n}: a phone opens on the question`, top >= 0 && bottom <= 844, {
      top,
      bottom,
    });
    check(
      `${n}: no paragraph of it is empty`,
      (await page.locator("main .confirm p:empty").count()) === 0,
    );
    const q = await page.evaluate<Question>(
      `(() => { const b = document.querySelector("main .confirm"); const act = b.querySelector(".confirm-acts > button") ?? b.querySelector(".confirm-acts button"); const t = (e) => (e?.innerText ?? "").replace(/\\s+/g, " ").trim(); return { title: t(b.querySelector(".confirm-title")), text: [...b.querySelectorAll(".confirm-text, .confirm-facts li")].map(t).join(" / "), button: t(act), red: !b.classList.contains("confirm-neutral"), held: b.contains(document.activeElement), cancels: [...b.querySelectorAll(".confirm-acts a")].filter((a) => t(a) === "Cancel").length }; })()`,
    );
    console.log(
      `${n} ${q.red ? "red  " : "plain"} ${ask.pathname}${ask.search}\n     ${q.title}\n     ${q.text}\n     [${q.button}] [Cancel]`,
    );
    const verb = (s: string): string => s.split(" ")[0] ?? "";
    check(
      `${n}: the title asks, and the button repeats its act`,
      q.title.endsWith("?") && verb(q.title) === verb(q.button),
      q,
    );
    check(
      `${n}: it's where the keyboard is, and can be canceled`,
      q.held && q.cancels === 1,
      q,
    );
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({
          width,
          height: width === 390 ? 844 : 900,
        });
        await page.emulateMedia({ colorScheme });
        await page.evaluate(
          `document.querySelector("main .confirm").scrollIntoView({ block: "center", behavior: "instant" })`,
        );
        await page.waitForTimeout(100);
        const wide = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        const cut = await page.evaluate<string[]>(
          `[...document.querySelectorAll("main .confirm *")].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== "visible" && !e.matches("input, select, .sr-only")).map((e) => e.className)`,
        );
        // The card clips what runs over its edge, so a button that does is looked for by where it ends.
        const over = await page.evaluate<number>(
          `[...document.querySelectorAll("main .confirm-acts .btn")].filter((b) => b.getBoundingClientRect().right > b.closest(".confirm").getBoundingClientRect().right).length`,
        );
        if (wide > 0 || cut.length > 0 || over > 0)
          check(`${n} fits ${String(width)}`, false, { wide, cut, over });
        await shot(`${n}-${String(width)}-${colorScheme}`);
      }
    await page.emulateMedia({ colorScheme: "light" });
    await box.locator(".confirm-acts a", { hasText: /^Cancel$/ }).click();
    await page.waitForLoadState("load");
    check(
      `${n}: Cancel puts the page back, with nothing taken`,
      (await page.locator("main .confirm").count()) === 0 &&
        (ask.searchParams.has("confirm")
          ? (await links("confirm=")).some(
              (h) =>
                new URL(h, page.url()).searchParams.get("confirm") ===
                ask.searchParams.get("confirm"),
            )
          : (await links("confirm=workflows-")).length === 0),
      page.url(),
    );
  }
}
