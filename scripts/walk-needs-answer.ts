// Ready for you, where an agent has asked something and can't go on until it's answered (githost#793): its line says
// so, where a mention in passing says only that; and on a phone the chosen repository is in sight. Only made-up
// words, on the seeded team, as mara.
import type { Walk } from "./look.ts";

const REPOS = ["alder", "birch", "cedar", "willow"] as const;
const LAST = "harbor/willow";
const WITHIN_MS = 60_000;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const send = async <T>(
    path: string,
    token: string,
    body: unknown,
    session?: string,
  ): Promise<{ readonly json: T; readonly session: string | undefined }> => {
    const r = await fetch(base + path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(session === undefined ? {} : { "mcp-session-id": session }),
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${path}: ${String(r.status)} ${text}`);
    return {
      json: (r.headers.get("content-type")?.includes("json") === true
        ? JSON.parse(text)
        : null) as T,
      session: r.headers.get("mcp-session-id") ?? undefined,
    };
  };
  for (const name of REPOS)
    await send("/api/v3/orgs/harbor/repos", seed.token, {
      name,
      private: true,
      auto_init: true,
    });
  const { token } = (
    await send<{ token: string }>("/api/v3/user/agents", seed.token, {
      name: "gauge-reader",
      repositories: REPOS.map((r) => `harbor/${r}`),
      role: "write",
    })
  ).json;
  const from = Date.now();
  while (
    !(
      await fetch(`${base}/api/v3/repos/${LAST}`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).ok &&
    Date.now() - from < WITHIN_MS
  )
    await new Promise((d) => setTimeout(d, 1000));
  const { session } = await send("/mcp", token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "walk", version: "1" },
    },
  });
  let id = 2;
  const say = async (
    repo: string,
    title: string,
    markdown: string,
    asks: boolean,
    assignees: readonly string[] = [],
  ): Promise<void> => {
    const issue = await send<{ number: number }>(
      `/api/v3/repos/${repo}/issues`,
      token,
      { title, body: "From the made-up harbor.", assignees },
    );
    await send(
      "/mcp",
      token,
      {
        jsonrpc: "2.0",
        id: id++,
        method: "tools/call",
        params: {
          name: "comment",
          arguments: {
            repo,
            number: issue.json.number,
            markdown,
            ...(asks ? { asks: true } : {}),
          },
        },
      },
      session,
    );
  };
  for (const r of REPOS.slice(0, 3))
    await say(
      `harbor/${r}`,
      `Paint the ${r} post`,
      "@mara it's dry now.",
      false,
    );
  await say(LAST, "The slip is swept", "@mara the slip is swept.", false);
  await say(
    LAST,
    "Which gauge do we trust?",
    "@mara, the two readings disagree by 4 cm. Shall we go by the older one?",
    true,
  );
  // Assigned to her, everything that happens there comes as an assignment.
  await say(LAST, "Choose the slip's color", "@mara, red or green?", true, [
    "mara",
  ]);

  const at = `${base}/notifications?repo=${encodeURIComponent(LAST)}`;
  const row = (title: string) =>
    page.locator(".nt-ready .nt-row").filter({ hasText: title });
  const asked = row("Which gauge do we trust?");
  const passing = row("The slip is swept");
  const hers = row("Choose the slip's color").filter({
    hasText: "Red or green?",
  });
  const start = Date.now();
  do {
    await page.goto(at);
    if (
      (await asked.count()) + (await passing.count()) + (await hers.count()) ===
      3
    )
      break;
    await page.waitForTimeout(1000);
  } while (Date.now() - start < WITHIN_MS);
  const others = (
    await page.locator(".nt-ready .nt-row").allInnerTexts()
  ).filter((t) => !t.includes("harbor/willow"));
  check("one repository's list has only its own", others.length === 0, others);
  const words = async (l: typeof asked): Promise<string> =>
    (await l.innerText()).replaceAll(/\s+/g, " ");
  const question = await words(asked);
  check(
    "a question says it needs an answer",
    question.includes("needs your answer on Which gauge do we trust?"),
    question,
  );
  check(
    "its words start without her name",
    question.includes("The two readings disagree") &&
      !question.includes("@mara"),
    question,
  );
  const assigned = await words(hers);
  check(
    "a question where she's assigned says who asks",
    assigned.includes(
      "gauge-reader (agent) needs your answer on Choose the slip's color",
    ),
    assigned,
  );
  const mention = await words(passing);
  check(
    "a mention in passing says only that",
    mention.includes("mentioned you on The slip is swept"),
    mention,
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.goto(at);
      const seen = await page.evaluate<[number, number, number]>(
        `(() => { const a = document.querySelector(".nt-repos [aria-current=page]").getBoundingClientRect(); return [a.left, a.right, document.documentElement.scrollWidth - innerWidth]; })()`,
      );
      check(
        `the chosen repository shows at ${String(width)}`,
        seen[0] >= 0 && seen[1] <= width && seen[2] <= 0,
        seen,
      );
      await shot(`asked-${String(width)}-${colorScheme}`);
    }
  // Read, it still needs one.
  await page.setViewportSize({ width: 1440, height: 900 });
  await asked.locator("a.n-title").click();
  await page.waitForTimeout(3000);
  await page.goto(at);
  const after = await words(asked);
  check(
    "read, it says so still",
    after.includes("needs your answer on") &&
      after.includes("The two readings disagree"),
    after,
  );
  await shot("read-1440-dark");
}
