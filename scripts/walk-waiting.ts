// Home's Waiting for you (githost/githost#388), walked on a served githost signed in as mara (scripts/look.ts --walk):
// whether everything that waits for her is in the one list, those stopped for her first, each question in its agent's words with
// a way to the comment it's in; whether the heading counts what the list holds; and whether one she has answered leaves
// at once, on Home and on Agents, though the agent hasn't read it. Only made-up people and work.
import { session as agentSession } from "../plugins/githost/test/live.ts";
import { joinComputer } from "../tests/runner/join.ts";
import type { Walk } from "./look.ts";
import { turnId } from "../packages/lib/test/turn-id.ts";

type J = Record<string, unknown>;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const call = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<{ status: number; body: J }> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const t = await r.text();
    try {
      return { status: r.status, body: t === "" ? {} : (JSON.parse(t) as J) };
    } catch {
      return { status: r.status, body: { text: t } };
    }
  };
  const four = async (name: string, at: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 1300 });
        await page.emulateMedia({ colorScheme });
        await page.locator(at).first().scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.emulateMedia({ colorScheme: "light" });
  };

  // Before anybody else asks, so that both have a row: the newest to wait are only named under the list.
  const rowOf = async (login: string): Promise<string> => {
    await page.goto(base);
    const found = await page
      .locator(".wt-row", { has: page.locator(`.wt-name[title="${login}"]`) })
      .allInnerTexts();
    return found.join(" | ").replace(/\s+/g, " ");
  };
  const cloud = await rowOf("harbor/runner-cloud");
  check(
    "what runner-cloud asked in a message is quoted",
    cloud.includes("Shall I fund it?"),
    cloud,
  );
  // Said again now: the seed's clock moves when it was first said, and not the id of the message that says it.
  const ROUTES = "harbor/agents-routes";
  await call(
    "POST",
    `/api/v3/users/${ROUTES}/goal/claim`,
    seed.agents[ROUTES] ?? "",
    {},
  );
  const NAMED = /It says its goal is done: “.+”, and waits/;
  let routes = await rowOf(ROUTES);
  for (let i = 0; i < 20 && !NAMED.test(routes); i++) {
    await page.waitForTimeout(1_500);
    routes = await rowOf(ROUTES);
  }
  check(
    "the goal agents-routes says is done is named",
    NAMED.test(routes),
    routes,
  );
  await four("asked-in-a-message", "#waiting-h");

  const joined = await joinComputer(base, {
    session: seed.session,
    name: "cedar",
    capacity: 8,
  });
  const R = (method: string, path: string, body?: unknown) =>
    call(method, `/api/runner${path}`, joined.token, body);
  await R("POST", "/report", {
    sessions: [],
    folders: [],
    disk_free: 182_400_000_000,
    budgets: true,
  });
  // Two, since Home reads the newest few questions in each: those past them go by their number.
  for (const name of ["harbors", "tides"]) {
    const repo = await call("POST", "/api/v3/user/repos", seed.token, {
      name,
      auto_init: true,
    });
    check(`a repository, ${name}`, repo.status === 201, repo.status);
  }

  const lead = await call("POST", "/api/v3/user/agents", seed.token, {
    name: "tide-lead",
    may_start: true,
  });
  check(
    "her lead, that may start agents",
    lead.status === 201 && typeof lead.body.token === "string",
    lead.status,
  );

  /** An agent her lead makes, up on her computer and in its first turn. */
  const start = async (name: string, on: "harbors" | "tides") => {
    const made = await call(
      "POST",
      "/api/v3/user/agents",
      String(lead.body.token),
      { name },
    );
    check(`the lead makes ${name}`, made.status === 201, made.status);
    await call(
      "PUT",
      `/api/v3/repos/mara/${on}/collaborators/mara%2F${name}`,
      seed.token,
      { permission: "push" },
    );
    const started = await call(
      "POST",
      `/api/v3/users/mara%2F${name}/sessions`,
      seed.token,
      { runner: joined.id, message: "Look after your part of the tables." },
    );
    const id = String(started.body.id);
    let job: J | null = null;
    for (let i = 0; i < 120 && job === null; i++) {
      job = ((await R("POST", "/jobs/take", { wait: 0 })).body.job ??
        null) as J | null;
      if (job === null) await page.waitForTimeout(500);
    }
    check(`${name} starts`, job?.kind === "start", started.body);
    await R("POST", `/jobs/${String(job?.id)}/ack`, {
      ok: true,
      native_id: crypto.randomUUID(),
      workdir: `/srv/githostd/agents/${name}`,
    });
    const token = String((await R("POST", `/sessions/${id}/token`)).body.token);
    const live = await agentSession(base, token);
    const turn = (n: number, state: "working" | "idle") =>
      call("POST", `/api/v3/user/sessions/${id}/usage`, token, {
        turns: [
          {
            turn: turnId("walk", n),
            state,
            at: new Date().toISOString(),
            usage: [],
          },
        ],
      });
    await turn(1, "working");
    return {
      name,
      ask: async (title: string, markdown: string): Promise<number> => {
        const issue = await call(
          "POST",
          `/api/v3/repos/mara/${on}/issues`,
          seed.token,
          { title },
        );
        const asked = await live.host.mcp.call("githost", "comment", {
          repo: `mara/${on}`,
          number: issue.body.number,
          markdown,
          asks: true,
          session: id,
        });
        check(`${name} asks her`, asked.isError !== true, asked);
        return Number(issue.body.number);
      },
      /** Says something on an issue that somebody else opened. */
      say: async (number: number, markdown: string): Promise<void> => {
        const said = await live.host.mcp.call("githost", "comment", {
          repo: `mara/${on}`,
          number,
          markdown,
          session: id,
        });
        check(`${name} comments`, said.isError !== true, said);
      },
      /** It's handed what was written to it, as githost's plugin takes it. */
      take: async (words: string): Promise<void> => {
        let taken = false;
        for (let i = 0; i < 6 && !taken; i++) {
          const r = await live.host.mcp.call("githost", "take_delivery", {
            wait: 10,
          });
          taken = JSON.stringify(r).includes(words);
        }
        check(`${name} is handed "${words}"`, taken, taken);
      },
      stop: async (): Promise<void> => {
        await turn(1, "idle");
        await live.host.mcp.call("githost", "turn_end", { session: id });
      },
    };
  };

  const LONG =
    "Decide whether the printed tide tables for the northern harbors keep feet beside meters, or drop feet from the 2027 edition onward";
  // A plan that asks at its end, with its options before the question, as a program's lead writes one; and more options
  // than a phone's screen holds.
  const OPTIONS =
    "@mara here's my plan.\n\n## What I understood\n\nThe printed tables show the moon beside each day. Harbor masters read them in poor light, often without glasses, and the printer charges by the page, so whatever goes in has to be short and still be read at arm's length by somebody who is holding a rope in the other hand.\n\n## How the moon could be printed\n\n1. Full words\n2. Signs\n3. Both, with a key\n\nI'd take the first. Which one do you want, and shall I go ahead?";
  const MANY = `@mara Which wind shall I add?\n\n${Array.from({ length: 14 }, (_, i) => `${String(i + 1)}. The wind at harbor ${String(i + 1)}, as the harbor master there writes it down each morning`).join("\n")}`;
  const questions = [
    ["kelp-reader", LONG, "@mara Do we keep feet beside meters?"],
    [
      "harbor-surveyor-north",
      "Which twelve harbors the first tables cover, and in what order they're printed",
      "@mara Is this list of twelve right?",
    ],
    ["moon-keeper", "Name the moon's phases", OPTIONS],
    ["wind-watcher", "Add the wind", MANY],
  ] as const;
  const onIssue: number[] = [];
  const started: Awaited<ReturnType<typeof start>>[] = [];
  for (const [name, title, markdown] of questions) {
    const agent = await start(name, started.length < 2 ? "harbors" : "tides");
    started.push(agent);
    onIssue.push(await agent.ask(title, markdown));
    await agent.stop();
  }
  const sun = await start("sun-counter", "tides");
  await sun.ask("Sunrise by the minute", "@mara To the minute? Going on.");

  await page.setViewportSize({ width: 1440, height: 1300 });
  /** Everything in the list, by name: with a row, top to bottom, then named under them. */
  const read = async () => {
    await page.goto(base);
    const rows = await page.locator(".wt-row .wt-name").allInnerTexts();
    const also = await page.locator(".wt-also a").allInnerTexts();
    const part = page.locator("[data-live-part=waiting]");
    const said = (await part.innerText()).replace(/\s+/g, " ");
    const heading = (await page.locator("h1").first().innerText()).replace(
      /\s+/g,
      " ",
    );
    return { rows, also, said, heading };
  };
  const until = async (
    what: string,
    want: (r: Awaited<ReturnType<typeof read>>) => boolean,
  ): Promise<number> => {
    const from = Date.now();
    let r = await read();
    for (let i = 0; i < 50 && !want(r); i++) {
      await page.waitForTimeout(1_500);
      r = await read();
    }
    check(what, want(r), { ms: Date.now() - from, ...r });
    return Date.now() - from;
  };
  const ours = (names: readonly string[]) =>
    names.filter((n) => questions.some(([name]) => name === n)).join(" ");
  await until(
    "each has a place in the list, the longest stopped first, and the one that works on is last",
    ({ rows, also }) =>
      ours([...rows, ...also]) ===
        "kelp-reader harbor-surveyor-north moon-keeper wind-watcher" &&
      [...rows, ...also].includes("sun-counter"),
  );
  await until(
    "a question is in its agent's own words, with who started it and what it's on",
    ({ said }) =>
      said.includes("“Do we keep feet beside meters?”") &&
      said.includes("started by tide-lead") &&
      said.includes(`On ${LONG}. Answer there`),
  );
  const { heading, rows, also, said } = await read();
  const more = /(\d+) (?:more agents|things?)/.exec(also.join(" "))?.[1] ?? "0";
  // One named under the list may have more than one: "agents-routes (2 things)".
  const besides = [...said.matchAll(/\((\d+) things\)/g)].reduce(
    (n, m) => n + Number(m[1]) - 1,
    0,
  );
  const held =
    rows.length +
    also.filter((x) => !/^\d/.test(x)).length +
    Number(more) +
    besides;
  check(
    "the heading counts what the list holds",
    heading.includes(`${String(held)} `) && heading.includes("waiting for you"),
    { heading, rows, also },
  );
  check(
    "no row says Waiting for you again",
    (await page.locator(".wt-row", { hasText: /Waiting for you/ }).count()) ===
      0,
  );
  await four("waiting", "#waiting-h");
  await four("closing-a-question", ".wt-closing");
  await page.setViewportSize({ width: 1440, height: 1300 });
  await page.getByRole("link", { name: /^Answer there kelp-reader/ }).click();
  await page.waitForURL(
    /\/mara\/harbors\/issues\/\d+\?answer=\d+#issuecomment-\d+$/,
  );
  check(
    "Answer there opens the comment that asks",
    page.url().includes(`/issues/${String(onIssue[0])}?`) &&
      (await page.locator(new URL(page.url()).hash).innerText()).includes(
        "Do we keep feet beside meters?",
      ),
    page.url(),
  );
  // She came to answer (githost#1089): one press from the question to the box, which says whom she answers, and has
  // nothing beside it that would close the issue.
  const asks = page.url();
  const bare = asks.replace(/\?answer=\d+/, "");
  const box = page.locator("section.composer");
  const buttons = async (): Promise<string> =>
    (await box.locator(".composer-actions button").allInnerTexts()).join(", ");
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(base);
      await page.goto(asks);
      await shot(`the-question-${String(width)}-${colorScheme}`);
      await page.getByRole("link", { name: "Answer kelp-reader" }).click();
      check(
        `the cursor is in the box at ${String(width)}, ${colorScheme}`,
        (await page.evaluate("document.activeElement?.id")) === "comment-body",
      );
      check(
        `the question is in sight as she writes, at ${String(width)}, ${colorScheme}`,
        (await page.evaluate<number>(
          "document.querySelector('.answer-to').getBoundingClientRect().top",
        )) >= 40,
      );
      await shot(`the-box-${String(width)}-${colorScheme}`);
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`the box fits ${String(width)}`, over <= 0, over);
    }
  check(
    "it says whom she answers",
    (await box.locator("h2").innerText()) === "Answer kelp-reader",
  );
  check(
    "and Answer is its one button",
    (await buttons()) === "Answer",
    await buttons(),
  );
  // With a comment after the question, the box says it again, numbers and all (githost#1089).
  for (const [n, what, last] of [
    [2, "options", "Both, with a key"],
    [3, "a-long-question", "The wind at harbor 14"],
  ] as const) {
    const at = String(onIssue[n]);
    await sun.say(onIssue[n] ?? 0, "The tables for this are in.");
    await page.goto(`${base}/mara/tides/issues/${at}`);
    const id = await page
      .locator('[id^="issuecomment-"]')
      .first()
      .getAttribute("id");
    const to = `${base}/mara/tides/issues/${at}?answer=${String(id).replace("issuecomment-", "")}#${String(id)}`;
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.goto(base);
        await page.goto(to);
        await page.locator('.answer-to a[href="#comment-body"]').click();
        const again = box.locator(".composer-asked");
        const [asked, writes] = [
          await again.boundingBox(),
          await page.locator("#comment-body").boundingBox(),
        ];
        check(
          `${what}: the question and the box are both in sight at ${String(width)}, ${colorScheme}`,
          asked !== null &&
            writes !== null &&
            asked.y + asked.height >= 100 &&
            writes.y + writes.height <= 844,
          { asked, writes },
        );
        await shot(`${what}-${String(width)}-${colorScheme}`);
      }
    check(
      `${what}: they're all there, as a numbered list`,
      (
        await box.locator(".composer-asked ol > li").last().innerText()
      ).includes(last),
    );
    check(
      `${what}: it's the question, not what the comment opens with`,
      /\bwhich\b.*\?/i.test(await box.locator(".composer-asked").innerText()) &&
        (what !== "options" ||
          (await box.locator(".composer-asked").innerText()).includes(
            "How the moon could be printed",
          )) &&
        !(await box.locator(".composer-asked").innerText()).includes(
          "What I understood",
        ),
    );
    // The page as it is without the question said again, to tell what the box adds.
    const twice = (): Promise<string[]> =>
      page.evaluate<string[]>(
        "(() => { const all = [...document.querySelectorAll('[id]')].map((e) => e.id); return [...new Set(all.filter((id, i) => all.indexOf(id) !== i))]; })()",
      );
    const withBox = await twice();
    await page.goto(`${base}/mara/tides/issues/${at}`);
    const without = await twice();
    check(
      `${what}: the box puts no id on the page twice`,
      withBox.every((x) => without.includes(x)),
      { withBox, without },
    );
  }
  // From Notifications, where another of them waits, not opened yet.
  const fromNews = async (words: string): Promise<string> => {
    await page.goto(`${base}/notifications`);
    await page
      .locator(".nt-row", { hasText: words })
      .locator("a.n-title")
      .first()
      .click();
    await page.waitForURL(/\/(?:issues|pull)\/\d+/);
    return page.url();
  };
  const news = await fromNews("Which twelve harbors the first tables cover");
  check(
    "Notifications leads to the same box",
    /\?answer=\d+#issuecomment-\d+$/.test(news) &&
      (await buttons()) === "Answer",
    news,
  );
  // A pull request has the same box. The team's agent-page wrote to her on one.
  const pull = await fromNews("An agent's page: what it's on");
  await page.goto(
    pull.replace(
      /(?:\?[^#]*)?#issuecomment-(\d+)$/,
      "?answer=$1#issuecomment-$1",
    ),
  );
  check(
    "a pull request's box answers too, with nothing beside it that closes it",
    pull.includes("/pull/") && (await buttons()) === "Answer",
    { pull, buttons: await buttons() },
  );
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator('.answer-to a[href="#comment-body"]').click();
    // The review form is between the two there, so the box says the question again.
    const said = await box.locator(".composer-asked").boundingBox();
    check(
      `the question is in the box, in sight, at ${String(width)}`,
      said !== null && said.y >= 40 && said.y < 844,
      said,
    );
    const fills = await page.evaluate<{ says: string; fill: string }[]>(
      `[...document.querySelectorAll("main .btn-primary, main .btn-merge")]
        .filter((b) => b.checkVisibility())
        .map((b) => ({ says: b.textContent.trim(), fill: getComputedStyle(b).backgroundColor }))`,
    );
    const answer = fills.find((b) => b.says === "Answer");
    check(
      `Answer is the one filled button at ${String(width)}`,
      answer !== undefined &&
        fills.every((b) => b === answer || b.fill !== answer.fill),
      fills,
    );
    await shot(`on-a-pull-${String(width)}`);
  }
  await page.goto(bare);
  check(
    "come to any other way, the box is as ever",
    (await buttons()) === "Close as completed, Close as not planned, Comment",
    await buttons(),
  );
  await page.goto(asks);
  await page.locator("#comment-body").fill("Keep both.");
  await box.getByRole("button", { name: "Answer" }).click();
  await page.waitForURL(/done=/);
  await page
    .locator("section.composer h2", { hasText: "Add a comment" })
    .waitFor();
  check(
    "answered, closing is back",
    (await buttons()).includes("Close as completed"),
    await buttons(),
  );
  await shot("answered-on-the-issue");
  await page.goto(asks);
  check(
    "and the same link has nothing left to answer",
    (await box.locator("h2").innerText()) === "Add a comment",
  );
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1440, height: 1300 });
  // It never takes the message: answered is answered, whether or not it has read that.
  const took = await until(
    "answered, and not read yet, it leaves the list",
    ({ rows: r, also: a }) =>
      ours([...r, ...a]) === "harbor-surveyor-north moon-keeper wind-watcher",
  );
  check("within ten seconds", took < 10_000, took);
  await page.goto(`${base}/agents`);
  const row = page.locator('[data-agent="mara/kelp-reader"]');
  const says = (await row.innerText()).replace(/\s+/g, " ");
  check(
    "Agents says that she answered, and what comes next",
    /You wrote back .*, and kelp-reader goes on by itself, unless its computer is off\./.test(
      says,
    ) && !says.includes("Waiting for you"),
    says,
  );
  await row.scrollIntoViewIfNeeded();
  await shot("answered-on-agents");
  await page.goto(`${base}/agents/mara/kelp-reader`);
  const own = (await page.locator("main").innerText()).replace(/\s+/g, " ");
  check(
    "and its own page doesn't wait for her either",
    !own.includes("has a question for you") && !own.includes("Waiting for you"),
    own.slice(0, 600),
  );
  await shot("answered-on-its-page");
  await started[0]?.take("Keep both.");
}
