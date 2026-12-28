// Work that's merged and isn't online can be asked for from its pull request, however its agent finished (githost#1136):
// with the pull request and a comment, as most real ones do, with nothing, or with the pull request alone. The button
// comes half an hour after the merge, and meanwhile Home is looked at: all of what an agent said of work under way
// (githost#1164), and a card that doesn't pass off what was said before as the answer to a new request (githost#1130).
// No model runs: the agents' own calls are made here.
//
//   GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-ask-online-live.ts
//   node scripts/live-here.ts scripts/walk-ask-online-live.ts
//
// HURRY=1 leaves out the half hour and the button, to try the rest. Everything it makes is named pier…, and goes
// at the end.
import { createHash } from "node:crypto";
import type { LiveWalk } from "./live.ts";
import { sessionToken, tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

const HURRY = process.env["HURRY"] === "1";
export const minutes = HURRY ? 15 : 58;
// New each time: a deleted repository holds its name for a while.
const TAG = `pier${Date.now().toString(36).slice(-4)}`;
const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (t: string): string => t.replace(/\s+/g, " ").trim();
const DEPLOY = `name: Put the site online
on: workflow_dispatch
jobs:
  site:
    runs-on: ubuntu-latest
    environment:
      name: production
      url: https://harbor.example/boats
    steps:
      - run: echo online
`;
const blobOf = (text: string): string =>
  createHash("sha1")
    .update(`blob ${String(Buffer.byteLength(text))}\0${text}`)
    .digest("hex");
const pageOf = (title: string, line?: string): string =>
  `<!doctype html><title>${title}</title>\n<h1>${title}</h1>\n${line === undefined ? "" : `<p>${line}</p>\n`}`;

interface Job {
  readonly asked: string;
  readonly file: string;
  readonly title: string;
  readonly line: string;
  readonly shows: "both" | "nothing" | "pull";
}
const JOBS: Readonly<Record<"ada" | "bo" | "cleo", Job>> = {
  ada: {
    asked: "Put the opening hours on the boats page: 9 to 6",
    file: "boats.html",
    title: "Opening hours on the boats page",
    line: "We open at 9 and close at 6.",
    shows: "both",
  },
  bo: {
    asked: "Say on the parking page whom to ring",
    file: "parking.html",
    title: "Our phone number on the parking page",
    line: "Ring us on 555 0142.",
    shows: "nothing",
  },
  cleo: {
    asked: "Say on the jetty page that dogs are welcome",
    file: "jetty.html",
    title: "Dogs are welcome on the jetty",
    line: "Dogs are welcome.",
    shows: "pull",
  },
};
const LONG = "Get both websites ready for 2027";
// A real one's words, from the ten of githost#1164, with the names changed.
const WHOLE =
  "Putting spring and summer 2027 on the two websites. The studio page is on main, with the spring 2027 courses, prices and March closure from the notes. Not yet done: the camp page, which my helper is writing after I restarted it when its first start failed. I haven't checked that camp page or how either page renders. Still open: the notes have no summer studio courses, and I've asked on the issue whether to add any. If nothing more comes, somebody needs to check the camp page and answer the summer question.";
const MOVES = "Move the old course photos to the new gallery";
const PARTS = [
  "Moving the old course photos to the new gallery. 212 of the 340 are there, each with its date and its course, and the old addresses lead to the new ones.",
  "The photos from 2019 have no dates in their files, so I took the dates from the course calendar of that year. Eleven didn't match any course, and I put those in an album of their own, so that nobody finds them under the wrong name.",
  "I looked at forty of the moved ones on the page itself, and they open. I haven't looked at the others, and I haven't tried the gallery on a phone.",
  "Left to do: 128 photos from 2021 and 2022, and the eleven without a course, which somebody who was there has to place.",
];
const NEXT = "Say which course is nearly full";

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, api, step, check, shot } = w;
  page.setDefaultTimeout(45_000);
  const must = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await api(method, path, body);
    if (r.status >= 300)
      throw new Error(
        `${method} ${path}: ${String(r.status)} ${JSON.stringify(r.body).slice(0, 200)}`,
      );
    return r.body;
  };
  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${TAG}-site`;
  const agents: string[] = [];
  let computer: PlayedComputer | undefined;
  let made = false;
  const commit = (path: string, message: string, content: string) =>
    must("PUT", `/repos/${repo}/contents/${path}`, {
      message,
      content: Buffer.from(content).toString("base64"),
    });
  const four = async (name: string, at: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await page.locator(at).first().scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };
  /** The newest deployment to production, once it has succeeded: the one before it no longer says so. */
  const online = async (): Promise<number> => {
    const [newest] = (await must(
      "GET",
      `/repos/${repo}/deployments?environment=production`,
    )) as unknown[];
    if (newest === undefined) return 0;
    const id = Number(field(newest, "id"));
    const [last] = (await must(
      "GET",
      `/repos/${repo}/deployments/${String(id)}/statuses`,
    )) as unknown[];
    return field(last, "state") === "success" ? id : 0;
  };
  const putOnline = async (): Promise<void> => {
    const before = await online();
    const from = Date.now();
    await must(
      "POST",
      `/repos/${repo}/actions/workflows/deploy.yml/dispatches`,
      { ref: "main" },
    );
    let now = before;
    for (let i = 0; i < 80 && (now === 0 || now === before); i++) {
      await page.waitForTimeout(4_000);
      now = await online();
    }
    check(
      "the workflow puts it online",
      now !== 0 && now !== before,
      `${String(Math.round((Date.now() - from) / 1000))} s`,
    );
  };
  const listed = async (words: string): Promise<string> => {
    await page.goto(`${base}/`);
    await page.evaluate("document.querySelector('details.yr').open = true");
    return flat(
      (
        await page.locator("details.yr li", { hasText: words }).allInnerTexts()
      ).join(" || "),
    );
  };
  const until = async (
    what: string,
    saw: () => Promise<string>,
    met: (said: string) => boolean,
  ): Promise<void> => {
    let said = "";
    for (let i = 0; i < 20; i++) {
      said = await saw();
      if (met(said)) break;
      await page.waitForTimeout(3_000);
    }
    check(what, met(said), said.slice(0, 900));
  };
  try {
    step("a site that somebody puts online by hand");
    await must("POST", "/user/repos", {
      name: `${TAG}-site`,
      private: true,
      auto_init: true,
    });
    made = true;
    await commit(
      ".github/workflows/deploy.yml",
      "Put the site online by hand",
      DEPLOY,
    );
    for (const job of Object.values(JOBS))
      await commit(job.file, `The page ${job.file}`, pageOf(job.file));
    await page.waitForTimeout(3_000);
    await putOnline();

    const c = await playComputer(w, me, `${TAG}-desk`, 8);
    computer = c;
    const { team } = c;
    const hire = async (name: string, asked: string): Promise<string> => {
      await must("POST", "/user/agents", {
        name: `${TAG}-${name}`,
        repositories: [repo],
        role: "write",
      });
      agents.push(`${TAG}-${name}`);
      await must("PUT", `/users/${me}/${TAG}-${name}/goal`, {
        sentence: asked,
      });
      return c.start(`${TAG}-${name}`);
    };

    step("three agents finish, each in its own way, and she merges");
    const pulls: Record<string, string> = {};
    for (const [name, job] of Object.entries(JOBS)) {
      const token = await hire(name, job.asked);
      await tool(team, token, "commit_files", {
        repo,
        branch: `agents/${name}`,
        from: "main",
        message: job.title,
        edits: [
          {
            path: job.file,
            content: pageOf(job.file, job.line),
            base: blobOf(pageOf(job.file)),
          },
        ],
      });
      const n = String(
        (
          await tool(team, token, "open_pull_request", {
            repo,
            head: `agents/${name}`,
            base: "main",
            title: job.title,
            body: job.line,
            reviewers: [me],
          })
        )["number"],
      );
      pulls[name] = n;
      const shown: { kind: string; ref: string }[] =
        job.shows === "nothing"
          ? []
          : [{ kind: "pull_request", ref: `${repo}#${n}` }];
      if (job.shows === "both") {
        const { url } = await tool(team, token, "comment", {
          repo,
          number: Number(n),
          markdown: `The page says it now: “${job.line}”`,
        });
        shown.push({ kind: "comment", ref: String(url) });
      }
      await tool(team, token, "goal_done", { evidence: shown });
      await turn(team, token, `${TAG}-${name}`, "over");
      await must("PUT", `/repos/${repo}/pulls/${n}/merge`, {});
      await page.waitForTimeout(3_000);
    }
    const merged = Date.now();
    const at = (name: keyof typeof JOBS): string =>
      `${base}/${repo}/pull/${pulls[name] ?? ""}`;
    const card = async (): Promise<string> =>
      flat(
        (await page.locator(".mb-told, .mb-out").allInnerTexts()).join(" | "),
      );
    await page.goto(at("ada"));
    check(
      "just merged, it doesn't offer to ask",
      (await page.locator(".ao").count()) === 0,
      await card(),
    );

    step("two at work on something long (#1164)");
    const dag = await hire("dag", LONG);
    await tool(team, dag, "status", { text: WHOLE });
    const eli = await hire("eli", MOVES);
    await tool(team, eli, "status", { text: PARTS.join("\n\n") });
    await until(
      "a long status is there to its end",
      () => listed(LONG),
      (s) => s.includes("answer the summer question."),
    );
    const cut = await listed(MOVES);
    check(
      "a longer one says that there's more",
      cut.includes("212 of the 340") && cut.includes("Show all"),
      cut,
    );
    await four("long", "details.yr");
    await page
      .locator("details.yr li", { hasText: MOVES })
      .locator("summary")
      .first()
      .click();
    const whole = flat(
      await page
        .locator("details.yr li", { hasText: MOVES })
        .first()
        .innerText(),
    );
    check(
      "pressed, it's all there",
      PARTS.every((p) => whole.includes(p)),
      whole,
    );
    await shot("long-open-390-dark");

    step("asked for something else, what it said before isn't the answer");
    await must("PUT", `/users/${me}/${TAG}-eli/goal`, { sentence: NEXT });
    const its = async (): Promise<string> => {
      await page.goto(`${base}/`);
      return flat(
        (
          await page.locator(".hl-agent", { hasText: NEXT }).allInnerTexts()
        ).join(" || "),
      );
    };
    await until(
      "its card says that it has said nothing since",
      its,
      (s) =>
        s.includes("No new status since you asked") &&
        !s.includes("212 of the 340"),
    );
    await four("card-new-request", ".hl-agent");

    step("she calls bo's done on its own page, as the card sends people to");
    await page.goto(at("bo"));
    console.log("BO, MERGED", await card());
    await page.goto(`${base}/agents/${me}/${TAG}-bo`);
    const done = page.locator("details.gf-open", {
      has: page.locator('input[name="verdict"][value="done"]'),
    });
    await done.locator("summary").first().click();
    await done.locator("button[type=submit]").click();
    await page.waitForLoadState();
    await page.waitForTimeout(2_000);

    if (!HURRY) {
      step("half an hour goes by: a site may go out by itself in that time");
      await page.waitForTimeout(
        Math.max(0, merged + 30.5 * 60_000 - Date.now()),
      );
      for (const name of ["cleo", "bo", "ada"] as const) {
        await page.goto(at(name));
        await page
          .locator(".ao")
          .waitFor()
          .catch(() => undefined);
        const said = await card();
        check(
          `${name}, having shown ${JOBS[name].shows}: it can be asked to put it online`,
          (await page.locator(".ao").count()) === 1 &&
            said.includes(
              name === "ada"
                ? "asks you whether it is"
                : name === "bo"
                  ? `You called ${TAG}-bo's goal done`
                  : "You merged this",
            ),
          said,
        );
        await four(`button-${JOBS[name].shows}`, ".mb-told");
      }

      step("pressed while ada's still asks whether it's done");
      await page.locator(".ao summary").first().click();
      const words = await page.locator(".ao textarea").inputValue();
      check(
        "the sentence names the two others that go out with it",
        words.includes(JOBS.bo.title) && words.includes(JOBS.cleo.title),
        words,
      );
      await four("asks", ".ao");
      await page.locator(".ao form button[type=submit]").first().click();
      await page.waitForLoadState();
      await page.waitForTimeout(3_000);
    }
    await c.wake(`${TAG}-ada`);
    // Its first token may have run out by now.
    const ada = await sessionToken(team, `${TAG}-ada`);
    await turn(team, ada, `${TAG}-ada`, "working");
    await page.goto(at("ada"));
    if (!HURRY) {
      await page.goto(`${base}/agents/${me}/${TAG}-ada`);
      const its = flat(await page.locator("main").innerText());
      check(
        "ada's own page says that she asked, in her words alone",
        its.includes("You asked for it to go online") &&
          !/You said not yet|gh workflow run/.test(its),
        its.slice(0, 700),
      );
      await page.goto(at("ada"));
    }
    if (!HURRY)
      check(
        "the card says that she asked",
        (await card()).includes(`You asked ${TAG}-ada to put it online`),
        await card(),
      );
    await tool(team, ada, "comment", {
      repo,
      number: Number(pulls["ada"]),
      asks: true,
      markdown: `@${me} “${JOBS.cleo.title}” goes online with the hours. Shall I put both online?`,
    });
    await turn(team, ada, `${TAG}-ada`, "over");
    if (!HURRY) {
      await until("the open card says that it has a question", card, (s) =>
        s.includes(`${TAG}-ada has a question for you`),
      );
      await four("question", ".mb-told");
    }
    await must("POST", `/repos/${repo}/issues/${pulls["ada"] ?? ""}/comments`, {
      body: "Yes, all of it.",
    });
    await until(
      "once she has answered, no more",
      card,
      (s) => !s.includes("has a question for you"),
    );

    step("it goes online");
    await putOnline();
    await until(
      "the card says that it went out",
      async () => {
        await page.goto(at("ada"));
        return card();
      },
      (s) => s.includes("went out to production"),
    );
    await four("online", ".mb-out");
    await until(
      "and Home's list that it went online",
      () => listed(JOBS.cleo.asked),
      (s) => s.includes("it went online"),
    );
    await shot("list-390-dark", true);
  } finally {
    step("takes away what was made");
    for (const name of agents)
      check(
        `${name} is retired`,
        (await api("POST", `/users/${me}/${name}/retire`)).status < 300,
      );
    if (made)
      check(
        "the repository is deleted",
        (await api("DELETE", `/repos/${repo}`)).status < 300,
      );
    await computer?.remove();
  }
}
