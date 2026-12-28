// What an issue and a pull request say when the agent whose move it is was retired or revoked, or is stopped
// (githost#842), or is out of budget, waiting on a Claude usage limit or on a computer that's off: on the page, in both lists, and beside an assignee and a reviewer. Only made-up agents and words.
import { joinComputer } from "../tests/runner/join.ts";
import type { Walk } from "./look.ts";
import { turnId } from "../packages/lib/test/turn-id.ts";

const REPO = "harbor/slips";
const WITHIN_MS = 60_000;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const send = async <T>(
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(
      `${base}/api${path.startsWith("/runner/") ? "" : "/v3"}${path}`,
      {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return (text === "" ? null : JSON.parse(text)) as T;
  };
  await send("POST", "/orgs/harbor/repos", seed.token, {
    name: "slips",
    private: true,
    auto_init: true,
  });
  const main = await send<{ object: { sha: string } }>(
    "GET",
    `/repos/${REPO}/git/ref/heads/main`,
    seed.token,
  );
  interface Made {
    readonly login: string;
    readonly token: string;
  }
  const agent = async (name: string): Promise<Made> => {
    const made = await send<Made>("POST", "/user/agents", seed.token, {
      name,
      repositories: [REPO],
      role: "write",
    });
    const from = Date.now();
    while (
      !(
        await fetch(`${base}/api/v3/repos/${REPO}`, {
          headers: { authorization: `Bearer ${made.token}` },
        })
      ).ok &&
      Date.now() - from < WITHIN_MS
    )
      await new Promise((d) => setTimeout(d, 1000));
    return made;
  };
  const opens = async (
    who: Made,
    title: string,
    draft: boolean,
  ): Promise<number> => {
    const branch = title.toLowerCase().replaceAll(/[^a-z]+/g, "-");
    await send("POST", `/repos/${REPO}/git/refs`, who.token, {
      ref: `refs/heads/${branch}`,
      sha: main.object.sha,
    });
    await send("PUT", `/repos/${REPO}/contents/${branch}.md`, who.token, {
      message: title,
      content: Buffer.from(`# ${title}\n`).toString("base64"),
      branch,
    });
    return (
      await send<{ number: number }>(
        "POST",
        `/repos/${REPO}/pulls`,
        who.token,
        {
          title,
          head: branch,
          base: "main",
          draft,
        },
      )
    ).number;
  };
  const gull = await agent("gull");
  const heron = await agent("heron");
  const tern = await agent("tern");
  const scout = await agent("scout");
  const plover = await agent("plover");
  const draft = await opens(gull, "Draft the slip rota", true);
  const reviewed = await opens(heron, "Paint the north slip", false);
  await send(
    "POST",
    `/repos/${REPO}/issues/${String(reviewed)}/comments`,
    seed.token,
    { body: "Which paint is it?" },
  );
  const stopped = await opens(tern, "Mend the south slip", true);
  const waiting = await opens(scout, "Light the slips", false);
  await send(
    "POST",
    `/repos/${REPO}/pulls/${String(waiting)}/requested_reviewers`,
    scout.token,
    { reviewers: [plover.login] },
  );
  // Asked for her review, she only comments: the author's answer and her review are both to come.
  const owed = await opens(scout, "Sweep the slips", false);
  await send(
    "POST",
    `/repos/${REPO}/pulls/${String(owed)}/requested_reviewers`,
    scout.token,
    { reviewers: ["mara"] },
  );
  await send(
    "POST",
    `/repos/${REPO}/issues/${String(owed)}/comments`,
    seed.token,
    { body: "Both of them?" },
  );
  const issue = await send<{ number: number }>(
    "POST",
    `/repos/${REPO}/issues`,
    seed.token,
    { title: "Count the cleats", assignees: [heron.login, tern.login] },
  );
  // Three that can't go on for now, each with a draft: spent, on a usage limit, and on a computer that's off.
  const attic = await joinComputer(base, {
    session: seed.session,
    name: "attic",
    capacity: 4,
  });
  const loft = await joinComputer(base, {
    session: seed.session,
    name: "loft",
    capacity: 4,
  });
  const starts = async (who: Made, runner: string): Promise<string> =>
    (
      await send<{ id: string }>(
        "POST",
        `/users/${who.login}/sessions`,
        seed.token,
        { runner },
      )
    ).id;
  const running = new Map<string, string>();
  const inTouch = (): Promise<unknown> =>
    send("POST", "/runner/report", attic.token, {
      sessions: [...running].map(([session, agent]) => ({
        session,
        agent,
        state: "running",
      })),
      folders: [],
      budgets: true,
    });
  const runs = async (session: string, agent: string): Promise<void> => {
    for (let n = 0; n < 20; n++) {
      const { job } = (await send<{
        job?: { id: string; session: string } | null;
      } | null>("POST", "/runner/jobs/take", attic.token)) ?? { job: null };
      if (job?.session === session) {
        await send("POST", `/runner/jobs/${job.id}/ack`, attic.token, {
          ok: true,
          native_id: crypto.randomUUID(),
          workdir: "/srv/harbor/agents",
        });
        running.set(session, agent);
        return;
      }
      await page.waitForTimeout(500);
    }
    throw new Error(`${agent} never started on attic`);
  };
  const wren = await agent("wren");
  const lark = await agent("lark");
  const finch = await agent("finch");
  const spent = await opens(wren, "Price the new rope", true);
  const limited = await opens(lark, "Chart the shallows", true);
  const held = await opens(finch, "Oil the winches", true);
  await send("POST", `/users/${wren.login}/budget`, seed.token, {
    amount_usd: 0.5,
  });
  await inTouch();
  const spends = await starts(wren, attic.id);
  await runs(spends, wren.login);
  const { token: its } = await send<{ token: string }>(
    "POST",
    `/runner/sessions/${spends}/token`,
    attic.token,
  );
  await send("POST", `/users/${wren.login}/sessions/${spends}/usage`, its, {
    turns: [
      {
        turn: turnId("wren"),
        state: "idle",
        at: new Date().toISOString(),
        usage: [
          {
            model: "claude-opus-5-5",
            input_tokens: 90_000,
            output_tokens: 90_000,
            cache_creation_input_tokens: 80_000,
            cache_read_input_tokens: 400_000,
          },
        ],
      },
    ],
  });
  const limits = await starts(lark, attic.id);
  await runs(limits, lark.login);
  await send("POST", `/runner/sessions/${limits}/state`, attic.token, {
    state: "asleep",
    status: "waiting",
    cause: "limit",
    until: Date.now() + 2 * 3_600_000,
  });
  running.delete(limits);
  await starts(finch, loft.id);

  await send(
    "POST",
    `/users/${encodeURIComponent(gull.login)}/retire`,
    seed.token,
  );
  for (const a of [heron, plover])
    await send("POST", `/agents/${a.login}/revoke`, seed.token);
  await send(
    "PUT",
    `/users/${encodeURIComponent(tern.login)}/suspended`,
    seed.token,
    {},
  );

  const says = async (
    name: string,
    path: string,
    words: readonly string[],
    never: readonly string[] = [],
  ): Promise<void> => {
    let text = "";
    const from = Date.now();
    // An agent's standing reaches the directory a moment after the act.
    do {
      await page.goto(`${base}${path}`);
      // How an agent stands is asked once the page is up.
      await page.waitForTimeout(1500);
      text = (await page.locator("main").innerText()).replaceAll(/\s+/g, " ");
      if (words.every((x) => text.includes(x))) break;
      await page.waitForTimeout(1500);
    } while (Date.now() - from < WITHIN_MS);
    for (const x of words) check(`${name}: "${x}"`, text.includes(x), text);
    for (const x of never) check(`${name}, never "${x}"`, !text.includes(x));
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  // Retired, its draft was handed to its person: mara.
  const DRAFT = "gull was retired, so this draft is yours to finish";
  const COMMENTS =
    "heron was revoked, so somebody else has to address the review comments";
  const STOPPED = "tern is stopped. Started again, tern can finish this draft";
  const REVIEW = "plover was revoked, so somebody else has to review this";
  const at = (n: number): string => `/${REPO}/pull/${String(n)}`;
  await says("draft", at(draft), [DRAFT]);
  await page.emulateMedia({ colorScheme: "light" });
  // From there, somebody else takes it on: the menu is open, and an agent assigned it is under Assignees.
  await page.goto(`${base}${at(draft)}`);
  await page.getByRole("link", { name: "Assign somebody…" }).click();
  await page.waitForURL(/assign=1/);
  const apply = page.getByRole("button", { name: "Apply assignees" }).first();
  check("the menu is open where she lands", await apply.isVisible());
  await shot("assign-1440-light");
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${base}${at(draft)}?assign=1#side-assignees`);
  await page.waitForTimeout(800);
  const box = await page.locator("#side-assignees").boundingBox();
  check(
    "it's in sight on a phone",
    box !== null && box.y >= 0 && box.y < 900,
    box,
  );
  await shot("assign-390-light");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('input[name="assignee"][value="mara"]').first().uncheck();
  await page
    .locator(`input[name="assignee"][value="${scout.login}"]`)
    .first()
    .check();
  await apply.click();
  await page.waitForLoadState("load");
  const given = await send<{ assignees: { login: string }[] }>(
    "GET",
    `/repos/${REPO}/issues/${String(draft)}`,
    seed.token,
  );
  check(
    "scout is assigned it",
    given.assignees.some((a) => a.login === scout.login),
    given.assignees,
  );
  await says(
    "taken",
    at(draft),
    ["gull was retired, so this draft is scout's to finish"],
    ["Assign somebody…"],
  );
  // The comment box says it of an agent she names, as Next does.
  await page.goto(`${base}${at(limited)}`);
  await page
    .locator('textarea[name="body"]:visible')
    .last()
    .pressSequentially(`@${lark.login} is the chart done? `);
  const told = page.locator(".reach-told").first();
  await told.waitFor();
  const line = (await told.innerText()).replaceAll(/\s+/g, " ");
  check(
    "the comment box says when its limit resets",
    line.includes(
      "is waiting for its Claude usage limit, which resets in 2 hours. It reads this then.",
    ),
    line,
  );
  await shot("comment-1440-light");
  await says("reviewed", at(reviewed), [COMMENTS], ["'s to address"]);
  await says(
    "stopped",
    at(stopped),
    [
      "tern is stopped. Once you start it again, tern can finish this draft. Start it…",
    ],
    ["'s to finish"],
  );
  await says(
    "reviewer",
    at(waiting),
    [REVIEW, "It was revoked, so somebody else has to review this."],
    ["Ready for plover"],
  );
  await says(
    "spent",
    at(spent),
    [
      "wren is out of budget. Once you fund it, wren can finish this draft. Fund it…",
    ],
    ["'s to finish"],
  );
  await says(
    "limited",
    at(limited),
    [
      "lark is waiting for its Claude usage limit, which resets in 2 hours. Then lark can finish this draft.",
    ],
    ["'s to finish"],
  );
  await says(
    "held",
    at(held),
    ["finch isn't running yet. Waiting for you to start loft"],
    ["'s to finish"],
  );
  await says("owed", at(owed), [
    "Your review is requested. The review comments are scout's to address.",
  ]);
  await says("list", `/${REPO}/pulls`, [
    "gull was retired, so this draft is scout's to finish",
    COMMENTS,
    STOPPED,
    REVIEW,
    "Review requested from you",
    // Not told that wren is out of budget, a list never says it's at work.
    "This draft is wren's to finish",
  ]);
  await says("across", "/pulls", [
    "gull was retired and can't finish this draft",
    COMMENTS,
    STOPPED,
    REVIEW,
  ]);
  await says("issue", `/${REPO}/issues/${String(issue.number)}`, [
    "It was revoked, so somebody else has to take this on.",
    "is stopped",
  ]);
}
