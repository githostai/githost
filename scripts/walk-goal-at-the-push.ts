// An agent puts its work straight on main and no commit names the request, as most real ones do (githost#1114): the commit's
// page finds it from the goal the agent had when it pushed, and leaves out what it pushed under another.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-goal-at-the-push.ts
import { createHash } from "node:crypto";
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 8;
const AGENT = "tide-tables";
const REPO = "harbor/host";
/** Its own for each run, so it can be walked again on the same githost. */
const HIRE = `hire-${String(Date.now())}`;
const LOST = "Children under 12 wear a life jacket and go with an adult.";
const RULES = ["Bring the boat back by six.", LOST, "Dogs are welcome."];
const KEEP = "Every rule has to stay exactly as it is.";
const TITLE = "The rates page is too long";
const pageOf = (rules: readonly string[]): string =>
  `<!doctype html><title>Rates</title>\n<h1>Rates</h1>\n<ul>\n${rules.map((r) => `  <li>${r}</li>\n`).join("")}</ul>\n`;
/** What git calls these words, which an edit straight to main has to name as what it read. */
const blobOf = (text: string): string =>
  createHash("sha1")
    .update(`blob ${String(Buffer.byteLength(text))}\0${text}`)
    .digest("hex");

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const token = await sessionToken(team, AGENT);
  const api = async (
    method: string,
    path: string,
    body: object,
  ): Promise<unknown> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    check(`${method} ${path}`, r.ok, r.status);
    return r.json();
  };
  const ask = async (title: string, body: string): Promise<number> => {
    const made = await api("POST", `/repos/${REPO}/issues`, { title, body });
    return typeof made === "object" && made !== null
      ? Number(Reflect.get(made, "number"))
      : 0;
  };
  const start = (number: number): Promise<unknown> =>
    api("PUT", `/users/${encodeURIComponent(`harbor/${AGENT}`)}/goal`, {
      sentence: `${REPO}#${String(number)}`,
      issue: { repository: REPO, number },
    });
  const push = async (
    message: string,
    path: string,
    content: string,
    was: string | null,
  ): Promise<string> =>
    String(
      (
        await tool(team, token, "commit_files", {
          repo: REPO,
          branch: "main",
          message,
          edits: [{ path, content, base: was === null ? null : blobOf(was) }],
        })
      )["commit"],
    );

  await push("The rates page", `${HIRE}/rates.html`, pageOf(RULES), null);
  const first = await ask(TITLE, `Make it shorter.\n\n- ${KEEP}`);
  const second = await ask("A map of the harbor", "Add one, please.");
  await start(first);
  const work = await push(
    "Shorten the rates page",
    `${HIRE}/rates.html`,
    pageOf(RULES.filter((r) => r !== LOST)),
    pageOf(RULES),
  );
  const tidy = await push("Notes", `${HIRE}/notes.txt`, "Done.\n", null);
  await start(second);
  const map = await push("Add a map", `${HIRE}/map.txt`, "A map.\n", null);

  for (const [name, oid] of [
    ["work", work],
    ["tidy", tidy],
  ] as const)
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        const as = `${name}-${String(width)}-${colorScheme}`;
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.goto(`${base}/${REPO}/commit/${oid}`);
        const t = (await page.locator("main").innerText()).replace(/\s+/g, " ");
        await shot(as, true);
        check(
          `${as}: the request from its goal, how that's known, and the lost rule`,
          t.includes("was working on this when it pushed.") &&
            t.includes("You asked for") &&
            t.includes(KEEP) &&
            t.includes(`Gone ${LOST}`) &&
            t.includes("The work took 2 commits, compared here as one:") &&
            !t.includes("Add a map") &&
            (await page.locator("h1.ch-title").innerText()) === TITLE &&
            (await page.locator(".ch-one-of").innerText()).startsWith(
              "One of 2 commits for this: ",
            ),
          t.slice(0, 900),
        );
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${as}: the page fits`, over <= 0, over);
      }
  // The page itself, as the last commit of the job left it, opened from a commit that didn't touch it.
  await page.goto(`${base}/${REPO}/commit/${tidy}`);
  await page
    .getByRole("link", { name: "See the page with its changes" })
    .click();
  await page.waitForURL(/\/blob\?/);
  await shot("the-page", true);
  check(
    "See the page opens rates.html as the job left it",
    page.url().includes("rates.html") && page.url().includes(tidy),
    page.url(),
  );
  // Its line says whose page it is, and doubts only what githost hasn't recorded on main (githost#1142).
  const barOf = async (): Promise<string> =>
    (await page.locator(".rp-who").innerText()).replace(/\s+/g, " ");
  const finished = page.url();
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const as = `the-page-${String(width)}-${colorScheme}`;
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(finished);
      await page.waitForTimeout(800);
      await shot(as);
      const said = await barOf();
      check(
        `${as}: its line says that it's in the repository, as of that commit`,
        said.includes(`in ${REPO}, as of commit ${tidy.slice(0, 7)}`) &&
          !said.includes("maybe"),
        said,
      );
    }
  const aside = String(
    (
      await tool(team, token, "commit_files", {
        repo: REPO,
        branch: `aside-${HIRE}`,
        from: "main",
        message: "Another one",
        edits: [
          { path: `${HIRE}/aside.html`, content: pageOf(RULES), base: null },
        ],
      })
    )["commit"],
  );
  await page.goto(
    `${base}/${REPO}/blob?ref=${aside}&path=${encodeURIComponent(`${HIRE}/aside.html`)}`,
  );
  await shot("aside");
  check(
    "a commit that's only on another branch may not be part of it, as before",
    (await barOf()).includes(
      `From commit ${aside.slice(0, 7)}, maybe not part of ${REPO}`,
    ),
    await barOf(),
  );
  await page.goto(`${base}/${REPO}/commit/${map}`);
  const t = (await page.locator("main").innerText()).replace(/\s+/g, " ");
  await shot("next-goal", true);
  check(
    "what it pushed under the next goal is for that one, alone",
    t.includes("was working on this when it pushed.") &&
      t.includes("A map of the harbor") &&
      !t.includes(LOST) &&
      !t.includes("The work took"),
    t.slice(0, 900),
  );

  // Set in words, with a brief, as somebody types it to their agent.
  const WORDS = "Say when the last ferry leaves";
  await api("PUT", `/users/${encodeURIComponent(`harbor/${AGENT}`)}/goal`, {
    sentence: WORDS,
    body: `People miss it every Sunday.\n\n- ${KEEP}\n- Use the winter times.`,
  });
  const before = pageOf(RULES.filter((r) => r !== LOST));
  await push(
    "Add the last ferry",
    `${HIRE}/rates.html`,
    before.replace("Dogs are welcome.", "The last ferry leaves at 18:40."),
    before,
  );
  const last = await push("Tidy", `${HIRE}/tidy.txt`, "Tidy.\n", null);
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const as = `words-${String(width)}-${colorScheme}`;
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/${REPO}/commit/${last}`);
      const said = (await page.locator("main").innerText()).replace(
        /\s+/g,
        " ",
      );
      await shot(as, true);
      check(
        `${as}: the goal's own words, its brief, and what's gone`,
        said.includes("You asked for") &&
          said.includes(WORDS) &&
          said.includes("Use the winter times.") &&
          // Its quotation marks are the style's, so they aren't in the text.
          said.includes("1 sentence is gone: Dogs are welcome.") &&
          said.includes("The work took 2 commits, compared here as one:") &&
          !said.includes("Add a map"),
        said.slice(0, 900),
      );
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`${as}: the page fits`, over <= 0, over);
    }

  // Two pages in one job: each has its own link by its name, and none stands at the top.
  const now = before.replace(
    "Dogs are welcome.",
    "The last ferry leaves at 18:40.",
  );
  const hut = `${HIRE}/hut.html`;
  await push("The hut's page", hut, pageOf(RULES), null);
  await api("PUT", `/users/${encodeURIComponent(`harbor/${AGENT}`)}/goal`, {
    sentence: "Say that we close in January",
    // Longer than the page shows, so its end is a link to the rest.
    body: `People ask on the telephone.\n\n${Array.from({ length: 40 }, (_, i) => `- Page ${String(i + 1)} says it in the same words as the others do.`).join("\n")}`,
  });
  await push(
    "Say it on the rates page",
    `${HIRE}/rates.html`,
    now.replace("</ul>", "  <li>Closed in January.</li>\n</ul>"),
    now,
  );
  const both = await push(
    "Say it on the hut's page",
    hut,
    pageOf([...RULES.filter((r) => r !== LOST), "Closed in January."]),
    pageOf(RULES),
  );
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const as = `two-pages-${String(width)}-${colorScheme}`;
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/${REPO}/commit/${both}`);
      const words = page.locator("section.words");
      check(
        `${as}: the top names both pages, the one that lost a rule first, and it has its link below too`,
        (await words
          .getByRole("link", { name: "See the page, hut.html" })
          .isVisible()) &&
          (await page.locator(".ch-see, .wt-top").allInnerTexts()).join(
            " / ",
          ) ===
            `See the pages with their changes: hut.html, rates.html / 1 sentence is gone: ${LOST}`,
        (await words.innerText()).slice(0, 600),
      );
      check(
        `${as}: a long brief shows its first part, and leads to the rest`,
        /This is only its first part: \d+ more words?\./.test(
          (await page.locator("section.asked").innerText()).replace(
            /\s+/g,
            " ",
          ),
        ),
        (await page.locator("section.asked").innerText()).slice(-300),
      );
      await words.locator("details.words-page > summary").first().click();
      check(
        `${as}: so has the other, once it's opened`,
        await words
          .getByRole("link", { name: "See the page, rates.html" })
          .isVisible(),
        (await words.innerText()).slice(0, 600),
      );
      await shot(as, true);
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`${as}: the page fits`, over <= 0, over);
    }

  // One it merged itself, which nobody has walked by eye: what's gone, and each page, on the merged page.
  const now2 = pageOf([
    ...RULES.filter((r) => r !== LOST),
    "Closed in January.",
  ]);
  await tool(team, token, "commit_files", {
    repo: REPO,
    branch: `agents/hut-${HIRE}`,
    from: "main",
    message: "The hut in winter",
    edits: [
      {
        path: hut,
        content: now2.replace("Dogs are welcome.", "The hut is heated."),
        base: blobOf(now2),
      },
    ],
  });
  const opened = await tool(team, token, "open_pull_request", {
    repo: REPO,
    head: `agents/hut-${HIRE}`,
    base: "main",
    title: "The hut in winter",
    body: "Says that the hut is heated.",
  });
  const number = Number(opened["number"]);
  await tool(team, token, "merge_pull_request", { repo: REPO, number });
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${base}/${REPO}/pull/${String(number)}`);
    await shot(`merged-${String(width)}`, true);
    check(
      `merged-${String(width)}: what's gone, and the page itself`,
      (await page
        .getByRole("link", { name: "See the page, hut.html" })
        .isVisible()) &&
        (await page.locator("section.words").innerText()).includes(
          "Dogs are welcome.",
        ),
    );
  }
}
