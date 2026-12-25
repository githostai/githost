// Merging the pull request an agent gave to show its goal is done is its person's Done (githost#1038). The page says so
// by the button before the merge, and on the merged card after it, with Not yet for what they find later. The card also
// says whether what was merged is live yet, where something reports its deployments (githost#1056).
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-merge-is-done.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 15;
const AGENT = "tide-tables";
const LOGIN = `harbor/${AGENT}`;
const GOAL = "High water is said in the harbor's own time";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const set = await fetch(`${base}/api/v3/users/${LOGIN}/goal`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${seed.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ sentence: GOAL }),
  });
  check("mara sets its goal", set.ok, set.status);
  const token = await sessionToken(team, AGENT);
  const opened = await tool(team, token, "open_pull_request", {
    repo: "harbor/host",
    head: "agents/tide-tables",
    base: "main",
    title: "The tide table reads in the harbor's own zone",
    body: "High water is said in the harbor's time, wherever it's read.",
    reviewers: ["mara"],
  });
  const n = String(opened["number"]);
  const at = `${base}/harbor/host/pull/${n}`;
  const four = async (name: string, on: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await page.locator(on).first().scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };
  const flat = (text: string): string => text.replace(/\s+/g, " ");
  const go = page.locator("#merge .mb-go + .hint");

  await page.goto(at);
  await page.locator("#merge .btn-merge").waitFor();
  const before = flat(await go.innerText());
  check(
    "it hasn't said it's done: merging tells it, and it goes on",
    before.endsWith(
      `in your name. ${AGENT} is told, and finishes what's left or says it's done.`,
    ),
    before,
  );

  await tool(team, token, "goal_done", {
    evidence: [{ kind: "pull_request", ref: `harbor/host#${n}` }],
  });
  await page.goto(at);
  await page.locator("#merge .btn-merge").waitFor();
  const says = flat(await go.innerText());
  check(
    "once it has, the button's line says that merging tells it so",
    says.endsWith(`in your name, and tells ${AGENT} it's done.`),
    says,
  );
  await four("tells", "#merge .mb-go");

  await page.locator("#merge .btn-merge").click();
  await page.locator(".merge-box.merged").waitFor();
  const told = page.locator(".mb-told");
  // The repository tells the agent's account a moment later.
  for (let i = 0; i < 20 && (await told.count()) === 0; i++) {
    await page.waitForTimeout(1_000);
    await page.goto(at);
  }
  const card = flat(await told.innerText());
  check(
    "the merged card says that its goal is done, by this merge",
    card.includes(`You merged this, so ${AGENT}'s goal is done: “${GOAL}”`),
    card,
  );
  await four("told", ".mb-told");

  // Whether it's on the website yet (githost#1056), as a deploy reports it; the open page follows by itself.
  const api = async <T>(path: string, body?: unknown): Promise<T> => {
    const r = await fetch(`${base}/api/v3/repos/harbor/host/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${path}: ${String(r.status)} ${text}`);
    return JSON.parse(text) as T;
  };
  const out = page.locator(".mb-out");
  check("with nothing deployed, it says nothing", (await out.count()) === 0);
  const { merge_commit_sha } = await api<{ merge_commit_sha: string }>(
    `pulls/${n}`,
  );
  const deploy = async (environment: string): Promise<number> =>
    (
      await api<{ id: number }>("deployments", {
        ref: merge_commit_sha,
        environment,
        required_contexts: [],
        auto_merge: false,
      })
    ).id;
  const stands = (id: number, state: string): Promise<unknown> =>
    api(`deployments/${String(id)}/statuses`, {
      state,
      environment_url: "https://tides.example/today",
      log_url: `${base}/harbor/host/actions`,
    });
  const hears = async (name: string, words: string): Promise<void> => {
    const line = out.locator("li", { hasText: words });
    const came = await line.waitFor({ timeout: 90_000 }).then(
      () => true,
      () => false,
    );
    check(
      `${name}: the open page says so by itself`,
      came,
      (await out.count()) === 0 ? "" : flat(await out.innerText()),
    );
    await four(name, ".mb-out");
  };
  const first = await deploy("production");
  await stands(first, "in_progress");
  await hears("going", "It's going out to production now.");
  await stands(first, "failure");
  await hears(
    "failed",
    "It's merged, but it isn't live: putting it on production failed.",
  );
  const live = await deploy("production");
  await stands(live, "success");
  await hears("live", "It's live on production. Open tides.example");
  check(
    "and opens it where it's served",
    (await out.getByRole("link", { name: "Open" }).getAttribute("href")) ===
      "https://tides.example/today",
  );
  const other = await deploy("staging");
  await stands(other, "failure");
  await hears(
    "one-failed",
    "It didn't get to staging: putting it there failed.",
  );

  // The next merge goes out in its place, and brings it along. Then somebody goes back to how it was before both.
  const main = await fetch(
    `${base}/api/v3/repos/harbor/host/contents/next.md`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message: "The next change",
        branch: "main",
        content: Buffer.from("Next.\n").toString("base64"),
      }),
    },
  );
  const next = (await main.json()) as { commit: { sha: string } };
  check("something newer is on main", main.ok, main.status);
  const { parents } = await api<{ parents: { sha: string }[] }>(
    `commits/${merge_commit_sha}`,
  );
  const deployAt = async (ref: string): Promise<number> =>
    (
      await api<{ id: number }>("deployments", {
        ref,
        environment: "production",
        required_contexts: [],
        auto_merge: false,
      })
    ).id;
  await stands(await deployAt(next.commit.sha), "success");
  await page.goto(at);
  await hears("still-live", "It's live on production. Open tides.example");
  await stands(await deployAt(parents[0]?.sha ?? ""), "success");
  await hears(
    "gone-back",
    "It went out to production, and isn't what's there now.",
  );

  const notYet = told.locator("summary", { hasText: "Not yet…" });
  await notYet.click();
  await told.locator("textarea").fill("The table for the north pier is empty.");
  await four("not-yet", ".mb-told");
  await told.getByRole("button", { name: "Send it back" }).click();
  await page.waitForURL(new RegExp(`/agents/${LOGIN}`));
  const back = flat(await page.locator("main").innerText());
  check(
    "Not yet sends it back, and its page says why",
    back.includes("The table for the north pier is empty."),
    page.url(),
  );
  await shot("sent-back", true);

  await page.goto(at);
  await page.locator(".merge-box.merged").waitFor();
  check("and the card no longer says it's done", (await told.count()) === 0);
}
