// Pages that said or offered something that wasn't so (githost#388), in harbor/lamps, made for this walk:
// New issue from a template naming somebody who can't be assigned, and from a form that names a Project; a
// workflow only other workflows start; the pull request lists while a team's review is awaited; Compare beside
// a merge queue; a binary file's views; and a wiki's sidebar worked from the keyboard. Made-up words throughout.
//
//   node scripts/look.ts --walk scripts/walk-small-faults.ts
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

const REPO = "harbor/lamps";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const send = async <T>(
    method: string,
    path: string,
    body?: unknown,
    token = seed.token,
  ): Promise<T> => {
    const r = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return (text === "" ? null : JSON.parse(text)) as T;
  };
  const words = async (): Promise<string> =>
    (await page.locator("main").innerText()).replaceAll(/\s+/g, " ");
  const four = async (name: string): Promise<void> => {
    for (const [width, colorScheme] of [
      [390, "light"],
      [390, "dark"],
      [1440, "dark"],
      [1440, "light"],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      check(
        `${name} fits ${String(width)}`,
        await page.evaluate<boolean>(
          "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
        ),
      );
      await shot(`${name}-${String(width)}-${colorScheme}`, true);
    }
  };
  const as = (session: string) =>
    page
      .context()
      .addCookies([{ name: "githost_session", value: session, url: base }]);

  // The repository, its people, a team and a Project it isn't linked to.
  const me = (await send<{ login: string }>("GET", "/v3/user")).login;
  await send("POST", "/v3/orgs/harbor/repos", {
    name: "lamps",
    description: "Every lamp in the harbor, and who sees to it.",
    private: false,
  });
  const put = (path: string, content: Buffer | string, branch = "main") =>
    send<{ commit: { sha: string } }>(
      "PUT",
      `/v3/repos/${REPO}/contents/${path}`,
      {
        message: `Add ${path}`,
        branch,
        content: Buffer.from(content).toString("base64"),
      },
    );
  await put("README.md", "# lamps\n\nWhere each lamp stands.\n");
  await put(
    "data/hours.bin",
    Buffer.from(Array.from({ length: 2048 }, (_, i) => (i * 37 + 11) % 256)),
  );
  for (const who of ["ines", "theo"])
    await send("PUT", `/admin/accounts/${who}`, { token: false });
  await send("PUT", "/admin/orgs/harbor/members/ines", { role: "member" });
  await send("POST", `/v3/repos/${REPO}/labels`, {
    name: "lamp",
    color: "d9a406",
  });
  await send("POST", "/v3/orgs/harbor/teams", { name: "Lamplighters" });
  await send("PUT", `/v3/orgs/harbor/teams/lamplighters/repos/${REPO}`, {
    permission: "push",
  });
  const org = await send<{ data: { organization: { id: string } } }>(
    "POST",
    "/graphql",
    { query: '{ organization(login: "harbor") { id } }' },
  );
  const made = await send<{
    data: { createProjectV2: { projectV2: { number: number } } };
  }>("POST", "/graphql", {
    query: `mutation { createProjectV2(input: { ownerId: "${org.data.organization.id}", title: "Lamp rounds" }) { projectV2 { number } } }`,
  });
  const number = made.data.createProjectV2.projectV2.number;
  const T = ".github/ISSUE_TEMPLATE/";
  await put(
    T + "a-dark-lamp.yml",
    `name: A dark lamp\ndescription: A lamp that doesn't come on\nlabels: [lamp, nowhere]\nassignees: [theo, ${me}]\nprojects: ["harbor/${String(number)}", "harbor/9999"]\nbody:\n  - type: input\n    attributes:\n      label: Which lamp?\n`,
  );
  await put(
    T + "b-question.md",
    "---\nname: A question\nabout: Ask the lamp keepers\nassignees: theo\n---\nWhat would you like to know?\n",
  );
  const itemsIn = async (): Promise<string> => {
    await page.goto(`${base}/orgs/harbor/projects/${String(number)}`);
    return words();
  };
  const issueOpened = async () => {
    await page.waitForURL(/\/issues\/\d+/);
    const n = /\/issues\/(\d+)/.exec(page.url())?.[1] ?? "";
    return send<{
      assignees: { login: string }[];
      labels: { name: string }[];
    }>("GET", `/v3/repos/${REPO}/issues/${n}`);
  };

  // 1. The form, for who chooses: its Project is ticked, and only what's here is.
  await page.goto(`${base}/${REPO}/issues/new?template=a-dark-lamp.yml`);
  const side = (
    await page.locator('aside[aria-label="Details"]').innerText()
  ).replaceAll(/\s+/g, " ");
  check(
    "the form's Project is chosen",
    side.includes("Projects Lamp rounds") || side.includes("Lamp rounds"),
    side,
  );
  check(
    "whoever can't be assigned isn't chosen",
    side.includes(me) && !side.includes("theo"),
    side,
  );
  check("nor is a label that isn't here", !side.includes("nowhere"), side);
  await four("form-chooser");
  await page.locator("#title").fill("Pier 4 is dark");
  await page.getByLabel("Which lamp?").fill("Pier 4, the seaward one");
  await page.getByRole("button", { name: "Open issue" }).click();
  const dark = await issueOpened();
  check(
    "it opened, assigned to who can be",
    dark.assignees.map((a) => a.login).join() === me &&
      dark.labels.map((l) => l.name).join() === "lamp",
    JSON.stringify([dark.assignees, dark.labels.map((l) => l.name)]),
  );
  const joined = await itemsIn();
  check("and it's in the Project", joined.includes("Pier 4 is dark"), joined);

  // 2. For a reader: nothing is promised that won't happen, and the Project still gets it.
  const link = await send<{ url: string }>(
    "POST",
    "/admin/signin/links",
    { login: "ines" },
    seed.session,
  );
  const ines = await signInByLink(base, link.url, "ines", "ines");
  await as(ines.session);
  await page.goto(`${base}/${REPO}/issues/new?template=b-question.md`);
  const asking = await words();
  check(
    "a template that can assign nobody doesn't say it will",
    !/template sets/.test(asking),
    asking.slice(0, 600),
  );
  await four("question-reader");
  await page.goto(`${base}/${REPO}/issues/new?template=a-dark-lamp.yml`);
  const reading = await words();
  check(
    "one that can says so",
    reading.includes("A dark lamp template sets this issue's labels and"),
    reading.slice(0, 900),
  );
  await page.locator("#title").fill("The crane's lamp flickers");
  await page.getByRole("button", { name: "Open issue" }).click();
  await issueOpened();
  await as(seed.session);
  const both = await itemsIn();
  check(
    "a member's issue joins the form's Project too",
    both.includes("The crane's lamp flickers"),
    both,
  );

  // 3. A workflow only other workflows start.
  await put(
    ".github/workflows/lamp-check.yml",
    "name: Lamp check\non: workflow_call\njobs:\n  look:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo lit\n",
  );
  let workflow: number | undefined;
  for (let left = 30; left > 0 && workflow === undefined; left--) {
    const all = await send<{ workflows: { id: number; name: string }[] }>(
      "GET",
      `/v3/repos/${REPO}/actions/workflows`,
    );
    workflow = all.workflows.find((x) => x.name === "Lamp check")?.id;
    if (workflow === undefined) await page.waitForTimeout(1_000);
  }
  await page.goto(
    `${base}/${REPO}/actions?workflow=${String(workflow ?? "none")}`,
  );
  const called = await words();
  check(
    "a reusable workflow says others start it",
    called.includes("Other workflows start this one") &&
      !called.includes("runs on the events"),
    called.slice(0, 600),
  );
  await four("reusable-workflow");

  // 4. A pull request that waits for a team, on both lists.
  const tip = (
    await send<{ object: { sha: string } }>(
      "GET",
      `/v3/repos/${REPO}/git/ref/heads/main`,
    )
  ).object.sha;
  const pull = async (branch: string, title: string) => {
    await send("POST", `/v3/repos/${REPO}/git/refs`, {
      ref: `refs/heads/${branch}`,
      sha: tip,
    });
    await put(`${branch}.txt`, `${title}\n`, branch);
    return send<{ number: number; head: { sha: string } }>(
      "POST",
      `/v3/repos/${REPO}/pulls`,
      { title, head: branch, base: "main", body: "" },
    );
  };
  const waits = await pull("dusk", "Light the pier at dusk");
  await send(
    "POST",
    `/v3/repos/${REPO}/pulls/${String(waits.number)}/requested_reviewers`,
    { team_reviewers: ["lamplighters"] },
  );
  await page.goto(`${base}/${REPO}/pulls`);
  const listed = await words();
  check(
    "the repository's list names the team",
    listed.includes("Ready for Lamplighters to review"),
    listed.slice(0, 900),
  );
  await four("pulls-team");
  let across = "";
  for (let left = 20; left > 0; left--) {
    await page.goto(`${base}/pulls`);
    across = await words();
    if (across.includes("Ready for a team to review")) break;
    await page.waitForTimeout(1_000);
  }
  check(
    "the list across repositories says a team",
    across.includes("Ready for a team to review"),
    across.slice(0, 900),
  );
  await four("pulls-across-team");

  // 5. Compare, with a merge queue's branch in the repository.
  const queued = await pull("dawn", "Put the lamps out at dawn");
  await send("PUT", `/v3/repos/${REPO}/branches/main/protection`, {
    required_status_checks: { strict: false, contexts: ["ci"] },
    required_pull_request_reviews: null,
    enforce_admins: true,
    restrictions: null,
    merge_queue: {
      check_response_timeout_minutes: 60,
      grouping_strategy: "ALLGREEN",
      max_entries_to_build: 5,
      max_entries_to_merge: 5,
      min_entries_to_merge: 1,
      min_entries_to_merge_wait_minutes: 0,
      merge_method: "MERGE",
    },
  });
  await send("POST", `/v3/repos/${REPO}/statuses/${queued.head.sha}`, {
    state: "success",
    context: "ci",
  });
  await send("GET", `/v3/repos/${REPO}/pulls/${String(queued.number)}`);
  await send(
    "PUT",
    `/v3/repos/${REPO}/pulls/${String(queued.number)}/queue`,
    {},
  );
  let own: string[] = [];
  for (let left = 40; left > 0 && own.length === 0; left--) {
    own = (
      await send<{ ref: string }[]>(
        "GET",
        `/v3/repos/${REPO}/git/matching-refs/heads/gh-readonly-queue`,
      )
    ).map((r) => r.ref);
    if (own.length === 0) await page.waitForTimeout(1_000);
  }
  check("the queue has a branch of its own", own.length > 0, own.join());
  await page.goto(`${base}/${REPO}/compare`);
  const markup = await page.locator("main").innerHTML();
  check(
    "Compare offers the branches people made, and not the queue's",
    markup.includes("dawn") && !markup.includes("gh-readonly-queue"),
  );
  await four("compare");

  // 6. A binary file has no lines to blame; a text file has.
  const views = page.locator(".fh-views");
  await page.goto(`${base}/${REPO}/blob/main/data/hours.bin`);
  check(
    "a binary file has no Blame",
    !(await views.innerText()).includes("Blame"),
    await views.innerText(),
  );
  await four("binary-file");
  await page.goto(`${base}/${REPO}/blob/main/README.md`);
  check("a text file has", (await views.innerText()).includes("Blame"));

  // 7. The wiki's sidebar, from the keyboard alone.
  for (const [name, content] of [
    ["Home", "Where the lamp keepers write things down.\n"],
    ["Rounds", "The evening round starts at the seaward end.\n"],
    ["Oil", "Two tins a week.\n"],
    ["Wicks", "Trim them on Mondays.\n"],
    [
      "_Sidebar",
      "- [[Home]]\n- [[Rounds]]\n  - [[Wicks]]\n- Stores\n  - [[Oil]]\n",
    ],
  ] as const) {
    const saved = await w.context.request.post(
      `${base}/${REPO}/wiki/${name.startsWith("_") ? `${name}/_edit` : "_new"}`,
      {
        headers: { origin: base },
        form: { name, content, base: "", message: "", action: "save" },
      },
    );
    check(`the wiki's ${name} saves`, saved.ok(), saved.status());
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${base}/${REPO}/wiki`);
  const folds = page.locator("nav[aria-label='Wiki'] details");
  check("two groups fold", (await folds.count()) === 2, await folds.count());
  const focused = () =>
    page.evaluate<string>(
      "(() => { const e = document.activeElement; return e === null ? '' : `${e.tagName} ${e.textContent.trim()}`; })()",
    );
  const reached: string[] = [];
  for (let n = 0; n < 80 && reached.length < 2; n++) {
    await page.keyboard.press("Tab");
    const at = await focused();
    if (!at.startsWith("SUMMARY") || !/Rounds|Stores/.test(at)) continue;
    reached.push(at);
    const one = folds.nth(reached.length - 1);
    const open = async () => (await one.getAttribute("open")) !== null;
    const before = await open();
    const ring = await page.evaluate<string>(
      "(() => { const s = getComputedStyle(document.activeElement); return `${s.outlineStyle} ${s.outlineWidth} ${s.boxShadow}`; })()",
    );
    check(
      `${at} shows where the keyboard is`,
      !ring.startsWith("none") || !ring.endsWith("none"),
      ring,
    );
    await page.keyboard.press("Enter");
    const entered = await open();
    await page.keyboard.press("Space");
    const spaced = await open();
    check(
      `${at} opens and closes from the keyboard`,
      entered === !before && spaced === before,
      [before, entered, spaced].join(),
    );
    await page.keyboard.press("Enter");
    await shot(`wiki-keyboard-${String(reached.length)}-1440-light`, false);
  }
  check("Tab reaches both groups", reached.length === 2, reached.join(" | "));
  await four("wiki-sidebar");
}
