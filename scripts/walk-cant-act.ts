// What an issue and a pull request say when the agent whose move it is was retired or revoked, or is stopped
// (githost#842): on the page, in both lists, and beside an assignee and a reviewer. Only made-up agents and words.
import type { Walk } from "./look.ts";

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
    const r = await fetch(`${base}/api/v3${path}`, {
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
  const DRAFT = "gull was retired, so somebody else has to finish this draft";
  const COMMENTS =
    "heron was revoked, so somebody else has to address the review comments";
  const STOPPED = "tern is stopped. Started again, tern can finish this draft";
  const REVIEW = "plover was revoked, so somebody else has to review this";
  const at = (n: number): string => `/${REPO}/pull/${String(n)}`;
  await says("draft", at(draft), [DRAFT], ["still working on it"]);
  await says("reviewed", at(reviewed), [COMMENTS], ["is addressing"]);
  await says("stopped", at(stopped), [STOPPED], ["still working on it"]);
  await says(
    "reviewer",
    at(waiting),
    [REVIEW, "It was revoked, so somebody else has to review this."],
    ["Ready for plover"],
  );
  await says("owed", at(owed), [
    "Your review is requested. scout is addressing review comments.",
  ]);
  await says("list", `/${REPO}/pulls`, [
    DRAFT,
    COMMENTS,
    STOPPED,
    REVIEW,
    "Review requested from you",
  ]);
  await says("across", "/pulls", [DRAFT, COMMENTS, STOPPED, REVIEW]);
  await says("issue", `/${REPO}/issues/${String(issue.number)}`, [
    "It was revoked, so somebody else has to take this on.",
    "is stopped",
  ]);
}
