// What somebody sees afterward when their agent put its work straight on main, or merged its own pull request
// (githost#1114): Home, the issue they opened, and the page each leads to.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-straight-to-main.ts
import { createHash } from "node:crypto";
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 15;
const AGENT = "tide-tables";
const REPO = "harbor/host";
const LOST = "Children under 12 wear a life jacket and go with an adult.";
const RULES = [
  "Bring the boat back by six.",
  LOST,
  "Dogs are welcome.",
  "We keep a deposit of $50.",
];
const pageOf = (title: string, rules: readonly string[]): string =>
  `<!doctype html><title>${title}</title>\n<h1>${title}</h1>\n<ul>\n${rules.map((r) => `  <li>${r}</li>\n`).join("")}</ul>\n`;

/** What git calls these words, which an edit straight to main has to name as what it read. */
const blobOf = (text: string): string =>
  createHash("sha1")
    .update(`blob ${String(Buffer.byteLength(text))}\0${text}`)
    .digest("hex");

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const token = await sessionToken(team, AGENT);
  const ask = async (title: string, body: string): Promise<number> => {
    await page.goto(`${base}/${REPO}/issues/new?blank=1`);
    await page.locator('[name="title"]').fill(title);
    await page.locator('[name="body"]').fill(body);
    await page.locator("form.new-issue button[type=submit]").first().click();
    await page.waitForURL(/\/issues\/\d+/);
    return Number(
      page
        .url()
        .replace(/[?#].*/, "")
        .split("/")
        .at(-1),
    );
  };
  const commit = (
    branch: string,
    message: string,
    path: string,
    content: string,
    was: string | null,
  ): Promise<Record<string, unknown>> =>
    tool(team, token, "commit_files", {
      repo: REPO,
      branch,
      ...(branch === "main" ? {} : { from: "main" }),
      message,
      edits: [{ path, content, base: was === null ? null : blobOf(was) }],
    });
  const merge = async (
    branch: string,
    title: string,
    body: string,
  ): Promise<number> => {
    const made = await tool(team, token, "open_pull_request", {
      repo: REPO,
      head: branch,
      base: "main",
      title,
      body,
    });
    const number = Number(made["number"]);
    const merged = await tool(team, token, "merge_pull_request", {
      repo: REPO,
      number,
      when: "now",
    });
    console.log(`merged ${JSON.stringify(merged)}`);
    return number;
  };

  await commit(
    "main",
    "The boat hire's pages",
    "hire/rates.html",
    pageOf("Rates", RULES),
    null,
  );
  await commit(
    "main",
    "The mooring page",
    "hire/mooring.html",
    pageOf("Mooring", RULES),
    null,
  );
  const KEEP = "Every price and every rule has to stay exactly as it is.";
  const pushed = await ask(
    "The rates are hard to read on a phone",
    `Make the page easy to read on a phone.\n\n- ${KEEP}`,
  );
  const own = await ask(
    "The mooring page is hard to read on a phone",
    `Make the page easy to read on a phone.\n\n- ${KEEP}`,
  );
  const without = RULES.filter((r) => r !== LOST);
  const straight = await commit(
    "main",
    `Make the rates readable on a phone\n\nFixes #${String(pushed)}`,
    "hire/rates.html",
    pageOf("Rates", without),
    pageOf("Rates", RULES),
  );
  console.log(`pushed ${JSON.stringify(straight)}`);
  await tool(team, token, "comment", {
    repo: REPO,
    number: pushed,
    markdown:
      "Done. You can now read the rates on a phone. Every price and rule is still there.",
  });
  await commit(
    "agents/mooring",
    "Make the mooring page readable on a phone",
    "hire/mooring.html",
    pageOf("Mooring", without),
    pageOf("Mooring", RULES),
  );
  const pull = await merge(
    "agents/mooring",
    "The mooring page reads on a phone",
    `You can now read the mooring page on a phone. Every price and rule is still there.\n\nFixes #${String(own)}`,
  );
  await tool(team, token, "status", {
    text: "The rates and the mooring page can now be read on a phone. Both are on main, and nothing is left to do.",
  });
  await page.waitForTimeout(8_000);

  const said = async (name: string): Promise<string> => {
    const t = (await page.locator("main").innerText()).replace(/\s+/g, " ");
    console.log(`SAID ${name}: ${t.slice(0, 2_500)}`);
    await shot(name, true);
    return t;
  };
  await page.goto(`${base}/`);
  await said("home");
  await page.goto(`${base}/notifications`);
  await said("notifications");
  await page.goto(`${base}/${REPO}/issues/${String(pushed)}`);
  await said("issue-pushed");
  await page.getByRole("link", { name: "See what changed" }).click();
  await page.waitForURL(/\/commit\//);
  const at = page.url();
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const as = `commit-${String(width)}-${colorScheme}`;
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(at);
      const t = await said(as);
      check(
        `${as}: what they asked for, the lost rule, that nobody reviewed it, and where to say so`,
        t.includes(
          "put this straight on main. Nobody else reviewed it first.",
        ) &&
          t.includes("You asked for") &&
          t.includes(KEEP) &&
          t.includes(`Gone ${LOST}`),
      );
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`${as}: the page fits`, over <= 0, over);
    }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "light" });
  await page
    .getByRole("link", { name: `Is something wrong? Tell ${AGENT}` })
    .click();
  await page.waitForURL(/\/issues\/\d+/);
  const starts = await page.locator("#comment-body").inputValue();
  check(
    "the request's box starts with the agent's name",
    starts === `@harbor/${AGENT} `,
    starts,
  );
  await page
    .locator("#comment-body")
    .fill(`${starts}The rule about children is gone.`);
  await page.locator(".reach-row").first().waitFor();
  await page.locator(".composer").scrollIntoViewIfNeeded();
  await shot("telling-on-issue-390");
  // Two commits in one push: the rule goes in the first, and the second is the one that names the request.
  const TWO = "agents/two";
  const before = pageOf("Slipway", RULES);
  await commit("main", "The slipway page", "hire/slipway.html", before, null);
  const both = await ask(
    "The slipway page is hard to read on a phone",
    `Make the page easy to read on a phone.\n\n- ${KEEP}`,
  );
  const first = await commit(
    TWO,
    "A list in place of a table",
    "hire/slipway.html",
    pageOf("Slipway", without),
    before,
  );
  const last = await tool(team, token, "commit_files", {
    repo: REPO,
    branch: TWO,
    message: `Larger type on the slipway page\n\nFixes #${String(both)}`,
    edits: [
      {
        path: "hire/slipway.css",
        base: null,
        content: "li { font-size: 1.2rem; }\n",
      },
    ],
  });
  const moved = await fetch(
    `${base}/api/v3/repos/${REPO}/git/refs/heads/main`,
    {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sha: last["commit"] }),
    },
  );
  check("main took both commits at once", moved.ok, moved.status);
  for (const [name, oid] of [
    ["push-newest", last["commit"]],
    ["push-first", first["commit"]],
  ] as const) {
    await page.goto(`${base}/${REPO}/commit/${String(oid)}`);
    const t = await said(name);
    check(
      `${name}: what's gone from the whole push, and what it was for`,
      t.includes(
        "The work took 2 commits. What's gone and what's new is from both:",
      ) &&
        t.includes(`Gone ${LOST}`) &&
        t.includes("You asked for") &&
        t.includes(`#${String(both)}`),
    );
  }

  // The work, then a tidy-up seconds later, as an agent did in a trial: led to either, a reader sees the rule that's gone.
  await commit("main", "The jetty page", "hire/jetty.html", before, null);
  await commit("main", "Notes", "hire/notes.txt", "to do\n", null);
  const jetty = await ask(
    "The jetty page is hard to read on a phone",
    `Make the page easy to read on a phone.\n\n- ${KEEP}`,
  );
  const work = await commit(
    "main",
    `Make the jetty page readable on a phone\n\nRefs ${REPO}#${String(jetty)}`,
    "hire/jetty.html",
    pageOf("Slipway", without),
    before,
  );
  const tidy = await commit(
    "main",
    "Empty the notes",
    "hire/notes.txt",
    "\n",
    "to do\n",
  );
  for (const [name, oid] of [
    ["job-work", work["commit"]],
    ["job-tidy", tidy["commit"]],
  ] as const) {
    await page.goto(`${base}/${REPO}/commit/${String(oid)}`);
    const t = await said(name);
    check(
      `${name}: what's gone from the whole job, and what it was for`,
      t.includes(
        "The work took 2 commits. What's gone and what's new is from both:",
      ) &&
        t.includes(`Gone ${LOST}`) &&
        t.includes(`#${String(jetty)}`) &&
        (await page.locator("h1.ch-title").innerText()) ===
          "The jetty page is hard to read on a phone" &&
        t.includes("Make the jetty page readable on a phone") &&
        t.includes("Empty the notes") &&
        // What it did before this was asked for is no part of it.
        !t.includes("in the same session, not compared here"),
    );
  }

  // Somebody else's work stands between two of its pushes: what's past it is named, and not compared.
  await commit("main", "The dock page", "hire/dock.html", before, null);
  const dock = await ask(
    "The dock page is hard to read on a phone",
    `Make the page easy to read on a phone.\n\n- ${KEEP}`,
  );
  const docked = await commit(
    "main",
    `Make the dock page readable on a phone\n\nFixes #${String(dock)}`,
    "hire/dock.html",
    pageOf("Slipway", without),
    before,
  );
  const between = await fetch(
    `${base}/api/v3/repos/${REPO}/contents/hire/mara.txt`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message: "A note of my own",
        content: Buffer.from("Mine.\n").toString("base64"),
      }),
    },
  );
  check("somebody else's work is between", between.ok, between.status);
  await commit(
    "main",
    "A larger map on the dock page",
    "hire/map.txt",
    "A map.\n",
    null,
  );
  await page.goto(`${base}/${REPO}/commit/${String(docked["commit"])}`);
  const apart = await said("job-apart");
  check(
    "job-apart: what's past somebody else's work is named, and theirs isn't",
    apart.includes(
      "It also put this on main in the same session, not compared here: A larger map on the dock page.",
    ) &&
      apart.includes(`Gone ${LOST}`) &&
      !apart.includes("A note of my own"),
  );

  await tool(team, token, "comment", {
    repo: REPO,
    number: jetty,
    markdown: "Done. You can now read the jetty page on a phone.",
  });
  await page.goto(`${base}/${REPO}/issues/${String(jetty)}`);
  await said("issue-referred");
  check(
    "a commit that only refers to the issue leads there in words too",
    (await page
      .getByRole("link", { name: "See what changed" })
      .getAttribute("href")) === `/${REPO}/commit/${String(work["commit"])}`,
  );

  await page.goto(`${base}/${REPO}/issues/${String(own)}`);
  await said("issue-merged");
  check(
    "a merge's issue leads to its pull request in words",
    (await page
      .getByRole("link", { name: "See what changed" })
      .getAttribute("href")) === `/${REPO}/pull/${String(pull)}`,
  );
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const as = `merged-${String(width)}-${colorScheme}`;
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/${REPO}/pull/${String(pull)}`);
      const t = await said(as);
      check(
        `${as}: what they asked for, the lost rule, that nobody reviewed it, and where to say so`,
        t.includes("You asked for") &&
          t.includes(KEEP) &&
          t.includes(`Gone ${LOST}`) &&
          t.includes("Nobody else reviewed it first.") &&
          t.includes(`Is something wrong? Tell ${AGENT}`),
      );
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`${as}: the page fits`, over <= 0, over);
    }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#comment-body").fill("The rule about children is gone.");
  await page.locator(".reach-row").first().waitFor();
  await page.locator(".composer").scrollIntoViewIfNeeded();
  await shot("telling-390");
  await page.locator('form:has(#comment-body) button[value="comment"]').click();
  await page.getByText("The rule about children is gone.").first().waitFor();
  await shot("told-390", true);

  // Retired, it hears nobody, and both pages lead to somebody who would.
  const retired = await fetch(
    `${base}/api/v3/users/${encodeURIComponent(`harbor/${AGENT}`)}/retire`,
    { method: "POST", headers: { authorization: `Bearer ${seed.token}` } },
  );
  check("it's retired", retired.ok, retired.status);
  for (const [name, at] of [
    ["retired-merged", `pull/${String(pull)}`],
    ["retired-commit", `commit/${String(work["commit"])}`],
    ["retired-issue", `issues/${String(jetty)}`],
  ] as const) {
    await page.goto(`${base}/${REPO}/${at}`);
    const t = await said(name);
    if (name !== "retired-issue")
      check(
        `${name}: who hears it, and what to do if that's the reader`,
        t.includes("goes to whoever it answered to. If that's you,") &&
          t.includes("open an issue for another agent.") &&
          !t.includes("Is something wrong? Tell"),
      );
  }
}
