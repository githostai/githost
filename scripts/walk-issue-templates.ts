// A repository with issue templates (githost#353), harbor/requests: two Markdown templates, a YAML form
// with every kind of field (githost#707), a config.yml with a contact link, and two files left out: a
// template without its front matter and a form with a field that isn't one. New issue goes to the
// chooser; a template starts the form with its title, text, labels and assignee, and a YAML form asks
// its questions and opens the issue GitHub would write from the answers.
import type { Walk } from "./look.ts";

const REPO = "harbor/requests";

const DAMAGE = `name: Report damage
description: Something on a pier is broken, and somebody could be hurt
title: "[damage] "
labels: [bug, dock]
body:
  - type: markdown
    attributes:
      value: |
        ## Before you start
        If somebody is hurt, **call the harbor master** first: [who's on duty](https://example.com/harbor-master).
  - type: input
    id: where
    attributes:
      label: Where is it?
      description: The pier and the nearest berth, as the \`chart\` names them.
      placeholder: Pier 4, berth 12
    validations:
      required: true
  - type: dropdown
    id: kind
    attributes:
      label: What's broken?
      options: [Planks, Railing, Cleat or bollard, Power or water]
    validations:
      required: true
  - type: dropdown
    id: boats
    attributes:
      label: Which boats can still moor there?
      multiple: true
      options: [Dinghies, Yachts, Trawlers]
  - type: textarea
    id: seen
    attributes:
      label: What did you see?
      description: Pictures help.
    validations:
      required: true
  - type: textarea
    id: log
    attributes:
      label: Anything the pump printed
      render: shell
  - type: upload
    id: photo
    attributes:
      label: A photo of it
  - type: checkboxes
    id: done
    attributes:
      label: Before you send
      options:
        - label: I put a **cone** or a rope around it
          required: true
        - label: I told the [boats nearby](https://example.com/boats)
`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const api = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return (text === "" ? {} : JSON.parse(text)) as T;
  };
  const put = (path: string, text: string) =>
    api("PUT", `/repos/${REPO}/contents/${path}`, {
      message: `Add ${path}`,
      content: Buffer.from(text).toString("base64"),
    });
  const me = (await api<{ login: string }>("GET", "/user")).login;

  await api("POST", "/orgs/harbor/repos", {
    name: "requests",
    description: "What the harbor asks for.",
  });
  await put("README.md", "# requests\n\nWhat the harbor asks for.\n");
  for (const [name, color] of [
    ["bug", "d73a4a"],
    ["dock", "0e8a16"],
    ["idea", "a2eeef"],
  ] as const)
    await api("POST", `/repos/${REPO}/labels`, { name, color });
  const T = ".github/ISSUE_TEMPLATE/";
  await put(
    T + "broken-light.md",
    `---\nname: A light is out\nabout: A buoy, a beacon or a pier lamp that doesn't show\ntitle: "[light] "\nlabels: bug, dock\nassignees: ${me}\n---\n## Where\n\nWhich pier or buoy, as the chart names it.\n\n## Since when\n\n## What ships see instead\n`,
  );
  await put(
    T + "new-berth.md",
    "---\nname: Ask for a berth\nabout: Room for a boat that isn't moored here yet\nlabels: [idea]\n---\n**Boat:** \n\n**Length overall:** \n\n**From, and until:** \n",
  );
  await put(
    T + "scratch.md",
    "Notes for a template, without its front matter.\n",
  );
  await put(
    T + "survey.yml",
    "name: Survey\ndescription: How was your stay?\nbody:\n  - type: slider\n    attributes:\n      label: How good\n",
  );
  await put(T + "damage.yml", DAMAGE);
  await put(
    T + "config.yml",
    'blank_issues_enabled: true\ncontact_links:\n  - name: Harbor master on duty\n    url: https://example.com/harbor-master\n    about: "For anything that can\'t wait for an issue: a boat adrift, a fuel spill"\n',
  );

  const four = async (
    name: string,
    at: string,
    sees: readonly RegExp[],
    after?: string,
  ) => {
    for (const colorScheme of ["light", "dark"] as const)
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(`${base}${at}`);
        const url = new URL(page.url());
        if (after !== undefined)
          check(
            `${name} lands on ${after}`,
            url.pathname + url.search === after,
            url.pathname + url.search,
          );
        const text = (await page.locator("main").innerText()).replace(
          /\s+/g,
          " ",
        );
        for (const r of sees)
          check(
            `${name} says ${r.source} at ${String(width)} ${colorScheme}`,
            r.test(text),
            text.slice(0, 1500),
          );
        check(
          `${name} fits ${String(width)}`,
          await page.evaluate<boolean>(
            "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
          ),
        );
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
  };
  await four(
    "chooser",
    `/${REPO}/issues/new`,
    [
      /A light is out A buoy, a beacon or a pier lamp that doesn't show/,
      /Ask for a berth Room for a boat/,
      /Harbor master on duty/,
      /Open a blank issue/,
      /scratch\.md needs a name and an about in its front matter/,
      /Report damage Something on a pier is broken/,
      /survey\.yml field 1 is a "slider"/,
    ],
    `/${REPO}/issues/new/choose`,
  );
  await four("from-template", `/${REPO}/issues/new?template=broken-light.md`, [
    /From the template A light is out/,
  ]);
  const body = await page.locator("#body").inputValue();
  check(
    "the text starts as the template's",
    body.startsWith("## Where\n\nWhich pier or buoy"),
    body.slice(0, 200),
  );
  const title = await page.locator("#title").inputValue();
  check("the title starts as the template's", title === "[light] ", title);
  /** The values of the checkboxes `name` has ticked. */
  const checked = async (name: string): Promise<string[]> =>
    Promise.all(
      (await page.locator(`input[name="${name}"]:checked`).all()).map(
        async (x) => (await x.getAttribute("value")) ?? "",
      ),
    );
  const ticked = await checked("label");
  check(
    "its labels are chosen",
    ticked.join(",") === "bug,dock",
    ticked.join(","),
  );
  const assigned = await checked("assignee");
  check("its assignee is chosen", assigned.includes(me), assigned.join(","));
  // Opened as it was filled in.
  await page.locator("#title").fill("[light] Pier 4's lamp is out");
  await page.getByRole("button", { name: "Open issue" }).click();
  await page.waitForURL(/\/issues\/\d+/);
  const opened = (await page.locator("main").innerText()).replace(/\s+/g, " ");
  check(
    "the issue has the template's labels",
    /bug/.test(opened) && /dock/.test(opened),
    opened.slice(0, 800),
  );
  check(
    "the issue has the template's text",
    /Which pier or buoy/.test(opened),
    opened.slice(0, 800),
  );
  const FORM = `/${REPO}/issues/new?template=damage.yml`;
  await four("form", FORM, [
    /From the template Report damage/,
    /Before you start If somebody is hurt, call the harbor master first/,
    /Where is it\? \(required\)/,
    /What's broken\? \(required\)/,
    /I put a cone or a rope around it \(required\)/,
  ]);
  check(
    "the form's title is its own",
    (await page.locator("#title").inputValue()) === "[damage] ",
    await page.locator("#title").inputValue(),
  );
  check(
    "there's room between two questions",
    await page.evaluate<boolean>(
      "(() => { const [a, b] = document.querySelectorAll('.ask'); return b.getBoundingClientRect().top - a.getBoundingClientRect().bottom >= 12; })()",
    ),
  );
  check(
    "the form has no description box of its own",
    (await page.locator("#body").count()) === 0,
  );
  const chosen = await checked("label");
  check(
    "the form's labels are chosen",
    chosen.join(",") === "bug,dock",
    chosen.join(","),
  );
  const text = async () =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  // Posted past the browser's own check: the page says what's missing, and keeps the rest.
  await page.goto(`${base}${FORM}&where=Pier+4&boats=Yachts,Dinghies`);
  check(
    "a link answers a field by its id",
    (await page.getByLabel("Where is it?").inputValue()) === "Pier 4",
  );
  check(
    "a link chooses options",
    (await checked("answer.boats")).join(",") === "Dinghies,Yachts",
    (await checked("answer.boats")).join(","),
  );
  await page.locator("#title").fill("[damage] Two planks gone");
  await page
    .getByLabel("Anything the pump printed")
    .fill("pressure low\n```\nstop");
  await page.evaluate(
    "document.querySelector('form.new-issue').noValidate = true",
  );
  await page.getByRole("button", { name: "Open issue" }).click();
  await page.waitForLoadState();
  const refused = await text();
  check(
    "what's missing is said",
    /Not opened\. 3 answers need another look/.test(refused) &&
      /Choose one\./.test(refused) &&
      /Fill this in\./.test(refused) &&
      /Tick every box marked required\./.test(refused),
    refused.slice(0, 1500),
  );
  await page
    .getByRole("alert")
    .or(page.locator(".flash"))
    .first()
    .getByRole("link", { name: "What did you see?" })
    .click();
  const at = await page.evaluate<Record<string, string>>(
    `(() => { const e = document.activeElement; const said = (e.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent.trim()).join(" "); return { name: e.name, invalid: e.getAttribute("aria-invalid"), said, border: getComputedStyle(e).borderColor }; })()`,
  );
  check(
    "a link in what's refused puts the cursor in its answer, which says what's wrong",
    at["name"] === "answer.seen" &&
      at["invalid"] === "true" &&
      /Fill this in\./.test(at["said"] ?? ""),
    at,
  );
  await page
    .getByRole("alert")
    .or(page.locator(".flash"))
    .first()
    .getByRole("link", { name: "Before you send" })
    .click();
  // The browser scrolls to a link's target on its next frame, so the box is looked for after two.
  const box = await page.evaluate<{
    top: number;
    height: number;
    hash: string;
  }>(
    `(async () => { await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); const e = document.getElementById(location.hash.slice(1)); return { top: Math.round(e.getBoundingClientRect().top), height: innerHeight, hash: location.hash }; })()`,
  );
  check(
    "a link in what's refused leads to the answer",
    box.hash !== "" && box.top >= 0 && box.top < box.height,
    box,
  );
  check(
    "what was answered is kept",
    (await page.getByLabel("Where is it?").inputValue()) === "Pier 4" &&
      (await checked("answer.boats")).length === 2,
  );
  for (const [width, colorScheme] of [
    [1440, "light"],
    [390, "dark"],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme });
    await shot(`form-refused-${String(width)}-${colorScheme}`, true);
  }
  // Filled in and opened: what GitHub writes for the same answers.
  await page.getByLabel("What's broken?").selectOption("Planks");
  await page.getByLabel("What did you see?").fill("Two planks are **gone**.");
  await page.getByLabel("I put a cone or a rope around it").check();
  await page.getByRole("button", { name: "Open issue" }).click();
  await page.waitForURL(/\/issues\/\d+/);
  const number = /\/issues\/(\d+)/.exec(page.url())?.[1] ?? "";
  const made = await api<{ body: string; labels: { name: string }[] }>(
    "GET",
    `/repos/${REPO}/issues/${number}`,
  );
  check(
    "the issue's text is the answers under their questions",
    made.body ===
      "### Where is it?\n\nPier 4\n\n### What's broken?\n\nPlanks\n\n### Which boats can still moor there?\n\nDinghies, Yachts\n\n" +
        "### What did you see?\n\nTwo planks are **gone**.\n\n### Anything the pump printed\n\n````shell\npressure low\n```\nstop\n````\n\n" +
        "### A photo of it\n\n_No response_\n\n### Before you send\n\n- [x] I put a **cone** or a rope around it\n- [ ] I told the [boats nearby](https://example.com/boats)",
    made.body,
  );
  check(
    "the issue has the form's labels",
    made.labels.map((l) => l.name).join(",") === "bug,dock",
    made.labels.map((l) => l.name).join(","),
  );
  for (const [width, colorScheme] of [
    [1440, "light"],
    [390, "dark"],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme });
    await shot(`form-opened-${String(width)}-${colorScheme}`, true);
  }
  // Create more comes back to the same form, empty, under the title it starts with.
  await page.goto(`${base}${FORM}&where=Pier+5&kind=Railing&seen=Bent`);
  await page.locator("#title").fill("[damage] Bent railing");
  await page.getByLabel("I put a cone or a rope around it").check();
  await page.getByLabel("Create more").check();
  await page.getByRole("button", { name: "Open issue" }).click();
  await page.waitForURL(/opened=/);
  check(
    "Create more comes back to the form, empty",
    (await page.getByLabel("Where is it?").inputValue()) === "" &&
      (await page.locator("#title").inputValue()) === "[damage] " &&
      /Opened issue #/.test(await text()),
    (await text()).slice(0, 600),
  );
  // The form changes, then goes, while somebody has it open.
  const file = `/repos/${REPO}/contents/${T}damage.yml`;
  const fill = async (at: string) => {
    await page.goto(`${base}${at}&where=Pier+6&kind=Railing&seen=Loose`);
    await page.locator("#title").fill("[damage] Loose railing");
    await page.getByLabel("I put a cone or a rope around it").check();
  };
  await fill(FORM);
  const { sha } = await api<{ sha: string }>("GET", file);
  await api("PUT", file, {
    message: "Ask how long",
    content: Buffer.from(
      DAMAGE +
        "  - type: input\n    id: since\n    attributes:\n      label: Since when?\n",
    ).toString("base64"),
    sha,
  });
  await page.getByRole("button", { name: "Open issue" }).click();
  await page.waitForLoadState();
  check(
    "a form changed meanwhile is drawn again with the answers",
    /changed this form while you were filling it in/.test(await text()) &&
      /Since when\?/.test(await text()) &&
      (await page.getByLabel("Where is it?").inputValue()) === "Pier 6",
    (await text()).slice(0, 600),
  );
  const now = await api<{ sha: string }>("GET", file);
  await api("DELETE", file, { message: "No form", sha: now.sha });
  await page.getByRole("button", { name: "Open issue" }).click();
  await page.waitForLoadState();
  const left = await page.locator("#body").inputValue();
  check(
    "a form gone meanwhile leaves the answers as text",
    /### where\n\nPier 6/.test(left) && /### seen\n\nLoose/.test(left),
    left,
  );
  await shot("form-gone", true);
  // What was sent is let go, and each template keeps its own words.
  await page.goto(`${base}/${REPO}/issues/new?blank=1`);
  await page.locator("#title").fill("A blank one, sent");
  await page.getByRole("button", { name: "Open issue" }).click();
  await page.waitForURL(/\/issues\/\d+$/);
  await page.goto(`${base}/${REPO}/issues/new?blank=1`);
  check(
    "an issue that's open isn't offered again",
    (await page.locator("#title").inputValue()) === "",
    await page.locator("#title").inputValue(),
  );
  await page.locator("#title").fill("Half typed");
  await page.goto(`${base}/${REPO}/issues/new?template=new-berth.md`);
  check(
    "a title typed in one form isn't in another",
    (await page.locator("#title").inputValue()) === "",
    await page.locator("#title").inputValue(),
  );
  await page.goto(`${base}/${REPO}/issues/new?blank=1`);
  check(
    "a title not sent is kept",
    (await page.locator("#title").inputValue()) === "Half typed",
    await page.locator("#title").inputValue(),
  );
  await four("unknown-template", `/${REPO}/issues/new?template=gone.md`, [
    /no issue template called gone\.md/,
  ]);
}
