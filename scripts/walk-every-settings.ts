// Every settings page there is, as mara on the seeded team: it starts from the menus of her own settings, harbor's, a
// repository's and a Project's, and follows each link to another settings page, one of each kind, questions
// (`?confirm=`) and forms included. It presses nothing but what makes something to look at. Each page's words are
// printed (`SAYS`), and it's pictured on a phone in light and a desktop in dark, for somebody to read them whole.
//
//   SEED_ACCESS=1 node scripts/look.ts --walk scripts/walk-every-settings.ts

import type { Walk } from "./look.ts";

export const minutes = 50;
/** More kinds than this, and the kinds aren't telling pages apart. */
const MOST = 170;

/** One address for each kind of page: a name or number in it is any other's. */
function kindOf(url: URL): string {
  const path = url.pathname
    .replace(
      /\/(keys|runners|hooks|computers|branches|environments|asks|fields|join)\/(?!new$|computers\/)[^/]+/g,
      "/$1/*",
    )
    .replace(/\/(secrets|variables)\/([a-z]+)\/(?!new$)[^/]+/g, "/$1/$2/*")
    .replace(/\/projects\/\d+/, "/projects/*")
    // One repository's pages are any other's.
    .replace(/^\/harbor\/[^/]+\//, "/harbor/*/");
  // The next page of a list, or the same page narrowed, is the page again.
  const query = [...url.searchParams]
    .filter(([k]) => !["after", "trail", "main", "role"].includes(k))
    .map(([k, v]) =>
      k === "confirm" || k === "tab"
        ? `${k}=${v.replace(/[-/]?\d+.*$/, "")}`
        : k,
    )
    .sort();
  return path + (query.length === 0 ? "" : "?" + query.join("&"));
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(45_000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  const call = async (
    method: string,
    path: string,
    body: unknown,
  ): Promise<void> => {
    const r = await fetch(`${base}/api/v3/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    check(`${method} ${path}`, r.ok, r.ok ? r.status : await r.text());
  };
  // Something to see on pages that are empty until somebody uses them.
  const hook = {
    config: {
      url: "https://deploy.harbor.invalid/hooks",
      content_type: "json",
    },
    events: ["push"],
  };
  await call("POST", "repos/harbor/host/hooks", hook);
  await call("POST", "orgs/harbor/hooks", { name: "web", ...hook });
  await call("PUT", "repos/harbor/host/environments/production", {
    wait_timer: 10,
  });
  await call("PUT", "repos/harbor/host/branches/main/protection", {
    required_status_checks: { strict: true, contexts: ["test"] },
    enforce_admins: true,
    required_pull_request_reviews: { required_approving_review_count: 1 },
    restrictions: null,
  });
  await call("POST", "repos/harbor/host/actions/variables", {
    name: "REGION",
    value: "north",
  });

  await call("POST", "user/repos", { name: "tide-notes", private: true });

  const gql = async (query: string, input: unknown): Promise<string> => {
    const r = await fetch(`${base}/api/graphql`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query, variables: { i: input } }),
    });
    return r.text();
  };
  const org = /"id":"([^"]+)"/.exec(
    await gql('{organization(login:"harbor"){id}}', null),
  )?.[1];
  const made = await gql(
    "mutation($i:CreateProjectV2Input!){createProjectV2(input:$i){projectV2{id number}}}",
    { ownerId: org, title: "Winter launch" },
  );
  check("a Project is made", /"number":\d+/.test(made), made.slice(0, 200));

  await page.goto(`${base}/orgs/harbor/projects`);
  const project = String(
    await page.evaluate(
      "[...document.querySelectorAll('main a[href]')].map((a) => a.getAttribute('href')).join('\\n')",
    ),
  )
    .split("\n")
    .find((h) => /\/projects\/\d+$/.test(h));
  const queue = [
    "/settings/profile",
    "/settings/tokens/ending",
    "/settings/watching",
    "/orgs/harbor/settings",
    "/harbor/host/settings",
    "/harbor/host/settings/mirror",
    // Asked once it's been told to whom: a form leads there, not a link.
    "/harbor/host/settings?confirm=transfer&to=mara",
    "/mara/tide-notes/settings?confirm=transfer&to=harbor",
    ...(project === undefined ? [] : [`${project}/settings`]),
  ];
  const seen = new Set<string>();
  while (queue.length > 0 && seen.size < MOST) {
    const at = queue.shift() ?? "";
    const kind = kindOf(new URL(at, base));
    if (seen.has(kind)) continue;
    seen.add(kind);
    errors.length = 0;
    await page.setViewportSize({ width: 390, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    const r = await page.goto(base + at);
    check(`${kind} opens`, r?.status() === 200, r?.status());
    const main = page.locator("main");
    // The menu is the same on every page.
    const words = (await main.innerText()).replace(/\s+/g, " ");
    console.log(`SAYS ${kind} <${page.url().slice(base.length)}> ${words}`);
    const name = `p${String(seen.size).padStart(3, "0")}`;
    for (const [width, colorScheme] of [
      [390, "light"],
      [1440, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await shot(`${name}-${String(width)}`, true);
      const over = await page.evaluate(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`${kind} fits ${String(width)}`, Number(over) <= 0, over);
    }
    check(`${kind} runs clean`, errors.length === 0, errors.slice(0, 3));
    const links = String(
      await page.evaluate(
        "[...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')).join('\\n')",
      ),
    ).split("\n");
    for (const href of links) {
      if (href === "") continue;
      const to = new URL(href, page.url());
      if (to.origin === base && /\/settings(\/|$)/.test(to.pathname))
        queue.push(to.pathname + to.search);
    }
  }
  check(
    "it came to the end",
    queue.length === 0 || seen.size < MOST,
    seen.size,
  );
}
