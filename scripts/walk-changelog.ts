// The changelog's pictures, taken in mara's team (scripts/look.ts --walk). Each is one part of a page, for a desktop
// and a phone, in light and dark (scripts/cuts.ts); a picture that's to change is changed here and taken again. The
// two that need atlas's CI and review are scripts/ui-shots.ts's CUTS. Everything in them is made up.
import type { Page } from "playwright-core";
import { takePart } from "./cuts.ts";
import type { Walk } from "./look.ts";
import { tide } from "./made-pictures.ts";

/** Read at run time: the types of tests/ aren't this script's (as scripts/walk-pictures.ts has it). */
const captureModule = "../tests/ui/capture.ts";
const { capture } = (await import(captureModule)) as {
  capture: (page: Page) => Promise<Buffer>;
};

const HOST = "/api/v3/repos/harbor/host";
const FILE = "src/limits.ts";
const DOC = "docs/on-call.md";

// Short lines, so both sides of a split diff read whole in the changelog's column.
const LIMITS = `const PER_MINUTE = 600;

/** Takes one request, or says how long to wait. */
export function take(b: Bucket, now: number) {
  if (now - b.since >= 60_000) {
    b.left = PER_MINUTE;
    b.since = now;
  }
  if (b.left === 0) return b.since + 60_000 - now;
  b.left -= 1;
  return 0;
}
`;
const REFILLED = `const PER_MINUTE = 600;
const PER_MS = PER_MINUTE / 60_000;

/** Takes one request, or says how long to wait. */
export function take(b: Bucket, now: number) {
  const back = (now - b.since) * PER_MS;
  b.left = Math.min(PER_MINUTE, b.left + back);
  b.since = now;
  if (b.left < 1) return (1 - b.left) / PER_MS;
  b.left -= 1;
  return 0;
}
`;
const ON_CALL = `# On call

Whoever is on call runs the day's release and answers the pager.

## Roll out

Start with one region, then do the rest.
Wait ten minutes between them.
`;
const RELEASE = `A release goes out every weekday at ten, and whoever is on call runs it.

## Before

1. Check that \`main\` is green.
2. Tell the team who's watching.

## Roll out

1. Start with Oregon, and wait ten minutes.
2. If errors stay under 0.1%, carry on to Frankfurt.
3. Then everywhere else.

If something breaks, roll back first and look for the cause afterwards.
`;

// What an agent's page of tides looks like, for the picture beside its offer.
const TIDES = `<body style="margin:0;font:18px system-ui;background:#eef4f6;color:#123">
<h1 style="margin:0;padding:24px;background:#1f5a73;color:white">Tomorrow at Pillar Point</h1>
<table style="margin:24px;font-size:22px" cellpadding="8">
<tr><td>High</td><td>4:12 AM</td><td>5.1 ft</td></tr>
<tr><td>Low</td><td>10:40 AM</td><td>1.8 ft</td></tr>
<tr><td>High</td><td>4:55 PM</td><td>4.4 ft</td></tr></table></body>`;

// A page an agent made for somebody, in one file, in light and dark.
const PACK = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>What to pack for the lake</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 24px; font: 17px/1.5 system-ui, sans-serif; background: light-dark(#fff, #14181f); }
  h1 { margin: 0; font-size: 24px; }
  p { margin: 4px 0 16px; }
  label { display: flex; align-items: center; gap: 12px; padding: 9px 0; border-top: 1px solid light-dark(#dde1e6, #333a45); }
  input { width: 20px; height: 20px; margin: 0; accent-color: #1f7a55; }
</style>
<h1>What to pack for the lake</h1>
<p><output id="left"></output></p>
<label><input type="checkbox">Tent</label>
<label><input type="checkbox">Sleeping bags</label>
<label><input type="checkbox">Stove and gas</label>
<label><input type="checkbox">Swimsuits</label>
<label><input type="checkbox">Rain jackets</label>
<script>
  const boxes = [...document.querySelectorAll("input")];
  const say = () => {
    left.value = boxes.filter((b) => !b.checked).length + " things left to pack";
  };
  addEventListener("change", say);
  say();
</script>
</html>
`;

interface Field {
  id: number;
  name: string;
  options?: { id: string; name: { raw: string } | string }[];
}
interface Item {
  id: number;
  content: { title?: string } | null;
}

export default async function walk(w: Walk): Promise<void> {
  const { page, context, base, seed, cut, check } = w;
  page.setDefaultTimeout(30_000);

  const api = async <T>(
    method: string,
    path: string,
    body?: unknown,
    token = seed.token,
  ): Promise<T> => {
    const r = await fetch(base + path, {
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
    return (text === "" ? undefined : JSON.parse(text)) as T;
  };
  /** One picture's setting up: what fails there doesn't stop the others. */
  const part = async (what: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (e) {
      check(what, false, e instanceof Error ? e.message : String(e));
    }
  };
  const tokens = new Map([["mara", seed.token]]);
  const tokenOf = async (who: string): Promise<string> => {
    const had = tokens.get(who);
    if (had !== undefined) return had;
    const { token } = await api<{ token: string }>(
      "POST",
      `/api/v3/users/${who}/tokens`,
      {
        name: "pictures",
        permissions: { contents: "write", pull_requests: "write" },
        repositories: "all",
      },
      seed.session,
    );
    tokens.set(who, token);
    return token;
  };
  /** Commit `text` at `path` on `branch`, as `who`. */
  const put = async (
    who: string,
    path: string,
    branch: string,
    text: string,
    message: string,
  ): Promise<void> => {
    const token = await tokenOf(who);
    const at = `${HOST}/contents/${path}`;
    const old = await fetch(`${base}${at}?ref=${encodeURIComponent(branch)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const sha = old.ok
      ? ((await old.json()) as { sha: string }).sha
      : undefined;
    const content = Buffer.from(text).toString("base64");
    await api(
      "PUT",
      at,
      { message, branch, content, ...(sha === undefined ? {} : { sha }) },
      token,
    );
  };
  const propose = async (
    who: string,
    branch: string,
    text: string,
    title: string,
    body: string,
  ): Promise<number> => {
    const token = await tokenOf(who);
    const tip = await api<{ object: { sha: string } }>(
      "GET",
      `${HOST}/git/ref/heads/main`,
      undefined,
      token,
    );
    await api(
      "POST",
      `${HOST}/git/refs`,
      { ref: `refs/heads/${branch}`, sha: tip.object.sha },
      token,
    );
    await put(who, FILE, branch, text, title);
    const made = await api<{ number: number }>(
      "POST",
      `${HOST}/pulls`,
      { title, body, head: branch, base: "main" },
      token,
    );
    return made.number;
  };

  // The pages the seed already fills, before anything below adds to them.
  await part("notifications", () =>
    cut("notifications", "/notifications", {
      el: ".nt-ready .nt-group-head, .nt-ready .nt-row:nth-child(-n+3)",
      goesOn: true,
    }),
  );
  // Home's column of what waits, as wide as it is beside the changelog's: its first three rows.
  await part("what waits for you", () =>
    cut("waiting-for-you", "/", {
      el: ".wt .sec-head, .wt-row:nth-child(-n+3)",
      window: 780,
      goesOn: true,
    }),
  );
  await part("an agent's page", async () => {
    await api("PUT", "/api/v3/users/harbor/agent-page/bio", {
      bio: "Designs and builds the page people open to see what an agent is doing.",
    });
    await cut("agent-goal", "/agents/harbor/agent-page", {
      el: ".ah-top, .goal-line, #goal, .on-head, .on-text, .on-meta",
      window: 800,
      goesOn: true,
    });
  });

  await part("the files", async () => {
    await put("mara", FILE, "main", LIMITS, "Limit requests by the minute");
    await put("mara", DOC, "main", ON_CALL, "Write down what on call does");
  });

  await part("a fork", async () => {
    await page.goto(`${base}/harbor/host/fork`);
    await page.selectOption("#fork-owner", "mara");
    await page.getByRole("button", { name: "Create fork" }).click();
    await page.waitForURL(/\/mara\/host/);
  });

  await part("two pull requests on one file", async () => {
    const refill = await propose(
      "harbor/platform-head",
      "limits/refill",
      REFILLED,
      "Give requests back a little at a time",
      "Someone who ran out waited a whole minute. Requests come back as time goes by, so the wait is a fraction of a second.",
    );
    await propose(
      "harbor/architect",
      "limits/agents",
      LIMITS.replace("600", "1_200"),
      "Let an agent make 1,200 requests a minute",
      "An agent reading a large repository ran out twice today.",
    );
    const pull = `/harbor/host/pull/${String(refill)}`;
    await cut("diff-split", `${pull}/files?diff=split`, {
      el: "section.file",
      window: 780,
    });
    await cut("pull-overlap", pull, {
      el: "#merge .mb-head, #merge [data-overlaps]",
      goesOn: true,
      // Worked out after the push, so the page is asked again until it has it.
      ready: async (p: Page) => {
        for (let i = 0; i < 20; i++) {
          if ((await p.locator("[data-overlaps]").count()) > 0) return;
          await p.waitForTimeout(1000);
          await p.reload({ waitUntil: "load" });
        }
      },
    });
  });

  await part("two people in one file", async () => {
    let theirs = false;
    await cut(
      "edit-clash",
      `/harbor/host/edit?ref=main&path=${encodeURIComponent(DOC)}`,
      {
        el: ".overlap",
        window: 780,
        ready: async (p) => {
          // Everyone after the first opens the file as the agent left it, so it's put back before each.
          if (theirs)
            await put("mara", DOC, "main", ON_CALL, "Back to ten minutes");
          await p.reload({ waitUntil: "load" });
          await p
            .locator('[name="content"]')
            .fill(ON_CALL.replace("Wait ten", "Wait twenty"));
          await put(
            "harbor/platform-head",
            DOC,
            "main",
            ON_CALL.replace("Wait ten", "Wait five"),
            "Wait five minutes",
          );
          theirs = true;
          await p.evaluate(`(() => {
            const f = document.querySelector("[data-edit-form]");
            f.requestSubmit(f.querySelector("[data-commit]"));
          })()`);
          await p.locator(".overlap-body").waitFor();
          // The notice takes the focus when it opens; its ring would read as part of it.
          await p.evaluate(`document.activeElement?.blur()`);
        },
      },
    );
  });

  // main has moved on since the fork was made.
  await part("a fork behind", () =>
    cut("fork", "/mara/host", { el: ".fork-at" }),
  );

  await part("a wiki", async () => {
    const r = await context.request.post(`${base}/harbor/host/wiki/_new`, {
      headers: { origin: base },
      form: {
        name: "Release process",
        content: RELEASE,
        base: "",
        message: "",
        action: "save",
      },
    });
    if (!r.ok()) throw new Error(`the wiki page: ${String(r.status())}`);
    await cut("wiki", "/harbor/host/wiki/Release-process", {
      el: "article.docs-main > :not(footer)",
    });
    // A second repository's wiki, so the Wikis tab answers from two at once.
    const t = await context.request.post(`${base}/harbor/trials/wiki/_new`, {
      headers: { origin: base },
      form: {
        name: "Releasing a trial",
        content:
          "A trial's release waits for its own sign-off. Run it after the host's weekday release, never before.\n",
        base: "",
        message: "",
        action: "save",
      },
    });
    if (!t.ok()) throw new Error(`the trials wiki page: ${String(t.status())}`);
    // A page saved is found a few seconds later: wait until both are.
    const found = `${base}/search?q=release&type=wikis`;
    for (let i = 0; ; i++) {
      const html = await (await context.request.get(found)).text();
      if ((html.match(/class="sr-hit"/g) ?? []).length >= 2) break;
      if (i === 30) throw new Error("the Wikis tab never found both pages");
      await page.waitForTimeout(1000);
    }
    await cut("wiki-search", "/search?q=release&type=wikis", {
      el: ".sr-head, ol.sr-rows",
      window: 780,
    });
  });

  await part("issue templates", async () => {
    const put = (file: string, text: string) =>
      api("PUT", `${HOST}/contents/.github/ISSUE_TEMPLATE/${file}`, {
        message: `Add ${file}`,
        content: Buffer.from(text).toString("base64"),
      });
    await put(
      "bug.md",
      '---\nname: Something broke\nabout: A page, a push or a run that doesn\'t do what it should\ntitle: "[bug] "\nlabels: bug\n---\n## What happened\n\n## What you expected\n',
    );
    await put(
      "release.md",
      "---\nname: Plan a release\nabout: What goes out, when, and who's on call for it\n---\n## What's in it\n\n## When\n",
    );
    await put(
      "config.yml",
      'blank_issues_enabled: true\ncontact_links:\n  - name: Ask the team\n    url: https://example.com/harbor-chat\n    about: "For a question that isn\'t work to track yet"\n',
    );
    await cut("issue-templates", "/harbor/host/issues/new", {
      el: ".choose",
      window: 780,
    });
    // Added after the chooser's picture, which shows the two templates alone.
    await put(
      "failed-release.yml",
      `name: A release failed
description: One that stopped, or had to be rolled back
title: "Release failed: "
labels: [bug]
body:
  - type: input
    id: which
    attributes:
      label: Which release?
    validations:
      required: true
  - type: dropdown
    id: how-far
    attributes:
      label: How far did it get?
      options: [Oregon only, Frankfurt too, Everywhere]
    validations:
      required: true
  - type: checkboxes
    id: done
    attributes:
      label: What have you done so far?
      options:
        - label: Rolled it back
        - label: Told the team
`,
    );
    await cut(
      "issue-form",
      "/harbor/host/issues/new?template=failed-release.yml&which=Monday%27s&how-far=Oregon+only",
      { el: "form.new-issue > .stack", window: 780 },
    );
  });

  await part("a new repository's first files", () =>
    cut("start-with-files", "/new", {
      el: "details.form-more",
      window: 780,
      ready: async (view) => {
        await view.locator("details.form-more summary").click();
        await view.locator('input[name="readme"]').check();
        await view.selectOption("#repo-gitignore", "Node");
        await view.selectOption("#repo-license", "mit");
      },
    }),
  );

  await part("a ready-made mod, before it's added", () =>
    cut("ready-made-mod", "/harbor/host/mods/no-large-files", {
      el: "main .offer-back, main h1, .offer-sec",
      window: 780,
      // The trial comes after the page.
      ready: (p) => p.locator(".trials").waitFor(),
    }),
  );

  await part("asking an agent for a mod", async () => {
    await cut("ask-for-a-mod", "/harbor/host/mods", {
      el: ".mod-add",
      window: 780,
      ready: async (p) => {
        // Its own words, since the page's example is shown under them.
        await p
          .locator("#mod-words")
          .fill("When somebody changes docs/on-call.md, tell mara.");
        const agent = p.locator("#mod-agent");
        await agent.pressSequentially("architect", { delay: 30 });
        // By the keyboard: a press just after the list has changed takes nobody.
        await p
          .locator("#mod-agent-list [role=option]", {
            hasText: "harbor/architect",
          })
          .first()
          .waitFor();
        await p.waitForTimeout(600);
        await agent.press("ArrowDown");
        await agent.press("Enter");
        await p.locator("#mod-agent-who").waitFor();
        // Without the keyboard's ring.
        await agent.blur();
        await p.waitForTimeout(400);
      },
    });
  });

  await part("what agents finished, to try", async () => {
    const own = "/api/v3/repos/mara/tides";
    await api("POST", "/api/v3/user/repos", { name: "tides", auto_init: true });
    const sheet = await page.context().newPage();
    await sheet.setViewportSize({ width: 800, height: 600 });
    await sheet.setContent(TIDES);
    const picture = await capture(sheet);
    await sheet.close();
    /** An agent of hers finishes an issue, and its comment offers what it made. */
    const finish = async (
      name: string,
      title: string,
      offer: string,
      image?: Buffer,
    ): Promise<void> => {
      const made = await api<{ token: string }>("POST", "/api/v3/user/agents", {
        name,
        repositories: ["mara/tides"],
        role: "write",
      });
      const { number } = await api<{ number: number }>(
        "POST",
        `${own}/issues`,
        { title },
      );
      let body = offer;
      if (image !== undefined) {
        const sent = await fetch(
          `${base}${own}/images?alt=${encodeURIComponent("Tomorrow's tides")}`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${made.token}`,
              "content-type": "image/png",
            },
            body: new Uint8Array(image),
          },
        );
        if (!sent.ok) throw new Error(`the image: ${String(sent.status)}`);
        body += `\n\n${((await sent.json()) as { markdown: string }).markdown}`;
      }
      await api(
        "POST",
        `${own}/issues/${String(number)}/comments`,
        { body },
        made.token,
      );
      await api(
        "PATCH",
        `${own}/issues/${String(number)}`,
        { state: "closed", state_reason: "completed" },
        made.token,
      );
    };
    await finish(
      "kelp-alerts",
      "Hear about a very low tide",
      `You can [ask for a message before a very low tide](${base}/mara/tides/wiki).`,
    );
    await finish(
      "ebb-pages",
      "A page with tomorrow's tides",
      "You can now [see tomorrow's tides on one page](https://www.tides.example/tomorrow).",
      picture,
    );
    await cut("ready-to-try", "/", {
      el: ".tt",
      window: 780,
      ready: async (p) => {
        // Home hears of them a moment after.
        for (
          let i = 0;
          i < 20 && (await p.locator(".tt.under .tt-one").count()) < 2;
          i++
        ) {
          await p.waitForTimeout(1_000);
          await p.reload({ waitUntil: "load" });
        }
        const img = p.locator(".tt.under img");
        await img.scrollIntoViewIfNeeded();
        await p.waitForFunction(
          "(() => { const i = document.querySelector('.tt.under img'); return i !== null && i.complete && i.naturalWidth > 0; })()",
        );
      },
    });
  });

  await part("a web page, running", async () => {
    const path = "tools/what-to-pack.html";
    const { token } = await api<{ token: string }>(
      "POST",
      "/api/v3/user/agents",
      { name: "planner", repositories: ["harbor/host"], role: "write" },
    );
    await api(
      "PUT",
      `${HOST}/contents/${path}`,
      {
        message: "Add a packing list for the lake",
        content: Buffer.from(PACK).toString("base64"),
      },
      token,
    );
    await cut(
      "running-page",
      `/harbor/host/blob?${new URLSearchParams({ path }).toString()}`,
      {
        el: "section.rp",
        window: 780,
        pad: 0,
        // Its frame is most of the window's height, so a low window leaves no empty page under the list.
        ready: async (view) => {
          const size = view.viewportSize();
          await view.setViewportSize({
            width: size?.width ?? 780,
            height: size?.width === 390 ? 440 : 520,
          });
          const list = view.frameLocator("section.rp iframe");
          // By the keyboard: a click this soon after the window changed size ticks nothing.
          await list.getByLabel("Tent").press("Space");
          await list.getByLabel("Sleeping bags").press("Space");
          // Without the keyboard's ring around the last one.
          await list.getByLabel("Sleeping bags").blur();
        },
      },
    );
  });

  await part("a line's changed words", async () => {
    const at = "docs/visiting.md";
    const was = `# Visiting the harbor

The gate opens at seven and closes at sunset.
Dogs are welcome on the north pier.
Park beside the boathouse, not on the grass.
`;
    await put("mara", at, "main", was, "Say when to visit");
    await put(
      "mara",
      at,
      "main",
      was
        .replace("seven", "eight")
        .replace("the north pier", "both piers, on a leash"),
      "The gate opens later in winter",
    );
    const [last] = await api<{ sha: string }[]>(
      "GET",
      `${HOST}/commits?per_page=1`,
    );
    await cut(
      "diff-words",
      `/harbor/host/commit/${last?.sha ?? ""}?diff=unified`,
      {
        el: "section.file",
        window: 780,
      },
    );
  });

  await part("a changed picture", async () => {
    const at = `${HOST}/contents/docs/tides.png`;
    const draw = async (message: string, content: string, sha?: string) =>
      api<{ content: { sha: string }; commit: { sha: string } }>("PUT", at, {
        message,
        content,
        ...(sha === undefined ? {} : { sha }),
      });
    const first = await draw("Chart the tide", tide(720, 360, false));
    const next = await draw(
      "Mark high water on the tide chart",
      tide(720, 360, true),
      first.content.sha,
    );
    await cut("picture-changed", `/harbor/host/commit/${next.commit.sha}`, {
      el: "section.file",
      window: 780,
      // Each picture says its size once it has come.
      ready: async (view) => {
        await view.locator("section.file figure").nth(1).waitFor();
        await view.waitForFunction(
          `[...document.querySelectorAll("section.file figure [data-size]")].filter((e) => e.textContent !== "").length >= 2`,
        );
      },
    });
  });

  await part("a Project", async () => {
    await page.goto(`${base}/orgs/harbor/projects`);
    await page.locator("summary", { hasText: "New project" }).first().click();
    await page.fill("#np-title", "Host rebuild");
    await page
      .locator('input[name="layout"][value="board"]')
      .check({ force: true });
    await page.getByRole("button", { name: "Create project" }).click();
    await page.waitForURL(/projects\/\d+/);
    const path = new URL(page.url()).pathname.replace(/\/views\/.*$/, "");
    const at = `/api/v3/orgs/harbor/projectsV2/${String(path.split("/").pop())}`;
    const option = (name: string, color: string) => ({
      name,
      color,
      description: "",
    });
    await api("POST", `${at}/fields`, {
      name: "Priority",
      data_type: "single_select",
      single_select_options: [
        option("Now", "RED"),
        option("Next", "ORANGE"),
        option("Later", "BLUE"),
      ],
    });
    const fields = await api<Field[]>("GET", `${at}/fields`);
    const field = (name: string): Field => {
      const f = fields.find((x) => x.name === name);
      if (f === undefined) throw new Error(`no field ${name}`);
      return f;
    };
    const choice = (f: Field, name: string): string => {
      const o = f.options?.find(
        (x) => (typeof x.name === "string" ? x.name : x.name.raw) === name,
      );
      if (o === undefined) throw new Error(`${f.name} has no ${name}`);
      return o.id;
    };
    // Two cards a column, so each column is whole in the picture.
    const plan: [string, string, string][] = [
      ["agentpage", "Todo", "Next"],
      ["keys", "Todo", "Later"],
      ["floor", "In Progress", "Now"],
      ["hosted", "In Progress", "Next"],
    ];
    for (const [key, status, priority] of plan) {
      const number = seed.issues[key];
      if (number === undefined) throw new Error(`no issue ${key}`);
      const item = await api<Item>("POST", `${at}/items`, {
        type: "Issue",
        owner: "harbor",
        repo: "host",
        number,
      });
      await api("PATCH", `${at}/items/${String(item.id)}`, {
        fields: [
          { id: field("Status").id, value: choice(field("Status"), status) },
          {
            id: field("Priority").id,
            value: choice(field("Priority"), priority),
          },
        ],
      });
    }
    await api("PATCH", `${at}/views/1`, {
      visible_fields: ["Title", "Assignees", "Priority"].map(
        (n) => field(n).id,
      ),
    });
    await cut("project-board", `${path}/views/1`, {
      // The first column is No Status, which is empty here.
      el: ".pj-slot:nth-child(2), .pj-slot:nth-child(3)",
      phone: ".pj-slot:nth-child(2)",
    });

    // A draft given to two people, open beside the board.
    const who = await api<{ node_id: string }[]>(
      "GET",
      "/api/v3/repos/harbor/host/assignees",
    );
    const { data } = await api<{
      data: { organization: { projectV2: { id: string } } };
    }>("POST", "/api/graphql", {
      query: `query { organization(login: "harbor") { projectV2(number: ${String(path.split("/").pop())}) { id } } }`,
    });
    await api("POST", "/api/graphql", {
      query:
        'mutation($p: ID!, $a: [ID!]) { addProjectV2DraftIssue(input: {projectId: $p, title: "Plan the winter haul-out", body: "Which boats come out first, and who books the crane.", assigneeIds: $a}) { projectItem { id } } }',
      variables: {
        p: data.organization.projectV2.id,
        a: who.slice(0, 2).map((u) => u.node_id),
      },
    });
    await cut("draft-assignees", `${path}/views/1`, {
      // The draft, who it's given to, and the list to change that, open.
      el: ".pj-pane-head, .pj-pane-who",
      window: 780,
      pad: 0,
      ready: async (p) => {
        await p.getByText("Plan the winter haul-out").first().click();
        await p.locator(".pj-pane-who summary").click();
        await p.locator(".pj-pane-choices").waitFor();
      },
    });

    // A comment with a picture in it: the board, as someone would show it.
    await page.setViewportSize({ width: 1024, height: 900 });
    await page.goto(`${base}${path}/views/1`, { waitUntil: "load" });
    const board = await takePart(
      page,
      { el: ".pj-slot:nth-child(2)", pad: 0 },
      1024,
    );
    const number = seed.issues["agentpage"];
    if (number === undefined) throw new Error("no issue agentpage");
    const sent = await fetch(
      `${base}${HOST}/images?alt=${encodeURIComponent("The board's Todo column, with two issues in it")}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${seed.token}`,
          "content-type": "image/png",
        },
        body: new Uint8Array(board),
      },
    );
    if (!sent.ok) throw new Error(`the image: ${String(sent.status)}`);
    const { markdown } = (await sent.json()) as { markdown: string };
    const said = await api<{ id: number }>(
      "POST",
      `${HOST}/issues/${String(number)}/comments`,
      { body: `These two are next on the board:\n\n${markdown}` },
      seed.session,
    );
    await cut("comment-image", `/harbor/host/issues/${String(number)}`, {
      el: `#issuecomment-${String(said.id)}`,
      window: 780,
      ready: async (p) => {
        await p.waitForFunction(
          `[...document.querySelectorAll("#issuecomment-${String(said.id)} img")].every((i) => i.complete && i.naturalWidth > 0)`,
        );
      },
    });
  });
}
