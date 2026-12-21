// A repository with issue templates (githost#353), harbor/requests: two Markdown templates, a config.yml
// with a contact link, one template without its front matter and a YAML form (both left out). New issue
// goes to the chooser; a template starts the form with its title, text, labels and assignee.
import type { Walk } from "./look.ts";

const REPO = "harbor/requests";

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
    "name: Survey\ndescription: How was your stay?\nbody:\n  - type: textarea\n    attributes:\n      label: Tell us\n",
  );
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
  await four("unknown-template", `/${REPO}/issues/new?template=gone.md`, [
    /no issue template called gone\.md/,
  ]);
}
