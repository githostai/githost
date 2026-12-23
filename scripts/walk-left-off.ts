// Coming back to a long conversation (githost#901): how many comments are new, one press to the first of them, and a
// place kept by how far somebody got. Signed in as mara on the seeded team (scripts/look.ts --walk), on an issue of
// 160 comments and a pull request, with ines and an agent writing. Only made-up people and words.
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

const HOST = "harbor/host";

/** What agents write on a long issue: findings of several paragraphs, tables and code, and short answers between. */
const SAID: readonly string[] = [
  "I ran it three times against the copy from this morning. The list opens in **180 ms** at 2,000 rows and **1.9 s** at 40,000, so it grows with the table and not with the page.\n\nThe read asks for every row and keeps the first fifty. An index on `(repo_id, updated_at)` would let it stop at fifty.\n\n**Not checked:** whether the older rows have the column filled in.",
  "Agreed. I'll take the index.",
  "| Rows | Before | After |\n|---|---|---|\n| 2,000 | 180 ms | 34 ms |\n| 40,000 | 1,900 ms | 36 ms |\n\nThe second column was measured on the branch, with the same copy.",
  "That fixes the list. The count above it still reads the whole table:\n\n```sql\nSELECT COUNT(*) FROM reviews WHERE repo_id = ? AND state = 'open';\n```\n\nWe could keep the number beside the repository and change it with each write. I'd do that only if the count shows up in what people wait for, and so far it doesn't.",
  "Looked at it on a phone. The dates wrap under the names below 360 px, and nothing else moves.",
  "Two things came out of reading the rows:\n\n- 14 of them have no date, all from the first import.\n- One has a date in 2031. I think the clock on that machine was wrong.\n\nI've left both alone, since changing what somebody imported isn't ours to do. The list puts undated ones last.",
  "Landed on main, and the slow query is gone from the log since.",
];

export default async function walk(w: Walk): Promise<void> {
  const { page, context, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const send = async <T>(
    method: string,
    path: string,
    token: string,
    body?: unknown,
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
    return (text === "" ? null : JSON.parse(text)) as T;
  };
  /** At both widths, light and dark; `to`: what to bring to the top of the window first. */
  const four = async (name: string, to?: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        if (to !== undefined)
          await page.evaluate(
            `document.querySelector(${JSON.stringify(to)}).scrollIntoView()`,
          );
        const wide = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  await send("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await send<{ url: string }>(
    "POST",
    "/api/admin/signin/links",
    seed.session,
    { login: "ines" },
  );
  const ines = (await signInByLink(base, link.url, "ines", "ines")).token;
  await send("PUT", "/api/admin/orgs/harbor/members/ines", seed.token, {
    role: "owner",
  });
  const agent = seed.agents["harbor/lead"] ?? ines;
  // Many write, as on a real one, and no one account writes faster than it may.
  const writers = [ines, ...Object.values(seed.agents).slice(0, 8)];
  let said = 0;
  const comment = (number: number, token: string, body?: string) =>
    send<{ id: number }>(
      "POST",
      `/api/v3/repos/${HOST}/issues/${String(number)}/comments`,
      token,
      { body: body ?? SAID[said++ % SAID.length] },
    );
  const many = async (number: number, n: number): Promise<void> => {
    for (let i = 0; i < n; i++)
      await comment(number, writers[i % writers.length] ?? ines);
  };

  const issue = await send<{ number: number }>(
    "POST",
    `/api/v3/repos/${HOST}/issues`,
    ines,
    {
      title: "The review list is slow once a repository has a few thousand",
      body: "Opening it takes two seconds on our largest repository. It should be under 200 ms however many there are.",
    },
  );
  await many(issue.number, 110);
  const at = `${base}/${HOST}/issues/${String(issue.number)}`;
  const says = () => page.locator(".left-off-says");
  const line = () => page.locator("#left-off");
  const words = async (): Promise<string> =>
    (await says().count()) === 0
      ? ""
      : (await says().innerText()).replace(/\s+/g, " ").trim();
  /** Leaves the page as somebody does, and gives what it says on its way out a moment to arrive. */
  const leave = async (): Promise<void> => {
    await page.goto(`${base}/${HOST}/issues`);
    await page.waitForTimeout(500);
  };
  const settle = () => page.waitForTimeout(400);

  const calls = async (): Promise<string | undefined> =>
    (await page.request.get(at)).headers()["x-githost-web-subrequests"];
  await page.goto(at);
  check("a first visit says nothing is new", (await words()) === "");
  const first = await calls();
  // To the end, as somebody reading it all does.
  await page.locator("#new-comment").scrollIntoViewIfNeeded();
  await settle();
  await leave();
  await page.goto(at);
  check("read to the end, nothing is new", (await words()) === "");
  await leave();

  // 50 more arrive: more than the page's last 20, so the first new one would be folded away.
  await many(issue.number, 50);
  await page.goto(at);
  check(
    "50 new comments",
    (await words()) === "50 new comments since you left off",
    await words(),
  );
  check("no more calls with 160 comments", first === (await calls()), first);
  await four("back-top");
  // Looked at the top and left: they haven't got to any of it.
  await leave();
  await page.goto(at);
  check(
    "seeing only the top reads nothing",
    (await words()) === "50 new comments since you left off",
    await words(),
  );
  // Sent to the last comment, as a notification does.
  const last = await comment(issue.number, ines, "Last word from me.");
  await page.goto(`${base}/${HOST}/issues`);
  await page.goto(`${at}#issuecomment-${String(last.id)}`);
  await settle();
  await leave();
  await page.goto(at);
  check(
    "sent to the last comment, the ones above are still new",
    (await words()) === "51 new comments since you left off",
    await words(),
  );

  // One press, with the keyboard.
  await says().getByRole("link").first().focus();
  await page.keyboard.press("Enter");
  await settle();
  const seen = await page.evaluate<{ line: number; focus: string }>(
    `({ line: document.getElementById("left-off").getBoundingClientRect().top, focus: document.activeElement.id })`,
  );
  check(
    "one press puts the line on screen, and the keyboard there",
    seen.line >= 0 && seen.line < 300 && seen.focus === "left-off",
    seen,
  );
  await four("back-line", "#left-off");
  // Reads a few and leaves: the place is where they got to.
  await line().scrollIntoViewIfNeeded();
  for (let i = 0; i < 4; i++) {
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(150);
  }
  await leave();
  await page.goto(at);
  const left = /^(\d+) new comments/.exec(await words())?.[1];
  check(
    "part of it read, the rest is still new",
    left !== undefined && Number(left) < 51 && Number(left) > 25,
    await words(),
  );
  // Their own comment isn't news to them.
  await comment(issue.number, seed.token, "Thank you, that explains it.");
  await page.goto(at);
  check(
    "their own comment isn't new",
    (await words()).startsWith(`${left ?? ""} new`),
    await words(),
  );
  // Without JavaScript, the link still lands on the line.
  const plain = await context.browser()?.newContext({
    javaScriptEnabled: false,
    storageState: await context.storageState(),
  });
  if (plain !== undefined) {
    const p = await plain.newPage();
    await p.goto(at);
    check(
      "without JavaScript the link is a plain one",
      (await p.locator('.left-off-says a[href="#left-off"]').count()) === 1 &&
        (await p.locator("#left-off").count()) === 1,
    );
    await plain.close();
  }

  // A pull request: a reply in an older thread is counted and marked, wherever it is.
  const pull = seed.pulls["agentpage"] ?? 0;
  const pr = `${base}/${HOST}/pull/${String(pull)}`;
  const files = await send<{ filename: string }[]>(
    "GET",
    `/api/v3/repos/${HOST}/pulls/${String(pull)}/files`,
    seed.token,
  );
  const head = await send<{ head: { sha: string } }>(
    "GET",
    `/api/v3/repos/${HOST}/pulls/${String(pull)}`,
    seed.token,
  );
  const root = await send<{ id: number }>(
    "POST",
    `/api/v3/repos/${HOST}/pulls/${String(pull)}/comments`,
    ines,
    {
      body: "Does this hold when there's no session?",
      commit_id: head.head.sha,
      path: files[0]?.filename,
      line: 1,
      side: "RIGHT",
    },
  );
  await page.goto(pr);
  await page.locator(".station").scrollIntoViewIfNeeded();
  await settle();
  await leave();
  await send(
    "POST",
    `/api/v3/repos/${HOST}/pulls/${String(pull)}/comments/${String(root.id)}/replies`,
    agent,
    { body: "It does: without one, the row says when it last ran." },
  );
  await many(pull, 3);
  await send(
    "POST",
    `/api/v3/repos/${HOST}/pulls/${String(pull)}/reviews`,
    ines,
    { event: "COMMENT", body: "Reads well now." },
  );
  await page.goto(pr);
  check(
    "a pull request's new comments, review and reply",
    (await words()) ===
      "3 new comments and 1 review, and 1 new comment on a line since you left off",
    await words(),
  );
  await four("pull-top");
  await says().getByRole("link").last().click();
  await settle();
  const marked = page.locator(".thread-comment").filter({ hasText: "New" });
  check("the reply is marked New", (await marked.count()) === 1);
  await four("pull-reply", `.thread:has(.thread-comment:target)`);
}
