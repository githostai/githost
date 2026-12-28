// Answering an agent from its row on /agents, on a phone (githost/githost#388): as soon as Send comes back the row says
// what became of the answer, and never asks again. Three made-up agents have each asked mara something and stopped.
import { joinComputer } from "../tests/runner/join.ts";
import type { Walk } from "./look.ts";
import { turnId } from "../packages/lib/test/turn-id.ts";

const ASKS = [
  ["kelp-count", "Count bed 4 again tonight, or wait for the weekend?"],
  ["tide-table", "Shall I publish the table with last year's times in it?"],
  ["mooring-map", "Two buoys share a name. May I rename the northern one?"],
] as const;
const ANSWER = "Wait for the weekend, please.";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const post = async (
    path: string,
    token: string,
    body: unknown,
  ): Promise<Record<string, unknown>> => {
    const r = await fetch(base + path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${path}: ${String(r.status)} ${text.slice(0, 300)}`);
    return r.headers.get("content-type")?.includes("json") === true
      ? (JSON.parse(text) as Record<string, unknown>)
      : {};
  };
  const joined = await joinComputer(base, {
    session: seed.session,
    name: "cedar",
    capacity: 4,
  });
  const runner = (path: string, body: unknown) =>
    post(`/api/runner${path}`, joined.token, body);
  await runner("/report", {
    sessions: [],
    folders: [],
    disk_free: 182_400_000_000,
    budgets: true,
  });
  const asks = new Map<string, (text: string) => Promise<void>>();
  const says = new Map<string, (text: string) => Promise<void>>();
  for (const [name, question] of ASKS) {
    await post("/api/v3/user/agents", seed.token, { name });
    const { id } = await post(
      `/api/v3/users/mara/${name}/sessions`,
      seed.token,
      { runner: joined.id, message: "Look after the harbor." },
    );
    let job = "";
    for (let i = 0; i < 120 && job === ""; i++) {
      const taken = (await runner("/jobs/take", { wait: 0 }))["job"];
      if (typeof taken === "object" && taken !== null && "id" in taken)
        job = String(taken.id);
      else await page.waitForTimeout(500);
    }
    await runner(`/jobs/${job}/ack`, {
      ok: true,
      native_id: crypto.randomUUID(),
      workdir: `/srv/githostd/agents/${name}`,
    });
    const its = String(
      (await runner(`/sessions/${String(id)}/token`, {}))["token"],
    );
    let turns = 0;
    const turn = (state: "working" | "idle") =>
      post(`/api/v3/user/sessions/${String(id)}/usage`, its, {
        turns: [
          {
            turn: turnId("walk", state === "working" ? ++turns : turns),
            state,
            at: new Date().toISOString(),
            usage: [],
          },
        ],
      });
    // As githost's plugin does when a session starts: its Inbox learns there whom it answers to.
    await post("/mcp", its, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "notifications", arguments: {} },
    });
    const ask = async (text: string): Promise<void> => {
      await turn("working");
      await post("/mcp", its, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "send", arguments: { to: "mara", text, asks: true } },
      });
      await turn("idle");
    };
    await ask(question);
    asks.set(name, ask);
    says.set(name, async (text) => {
      await post("/mcp", its, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "send", arguments: { to: "mara", text } },
      });
    });
  }

  await page.setViewportSize({ width: 390, height: 844 });
  const who = `mara/${ASKS[1][0]}`;
  const row = page.locator(`li[data-agent="${who}"]`);
  const answer = page
    .locator('[data-live-key="asking"] li[data-agent^="mara/"]')
    .getByRole("link", { name: /^Answer / });
  for (let i = 0; i < 30; i++) {
    await page.goto(`${base}/agents`);
    if ((await answer.count()) >= ASKS.length) break;
    await page.waitForTimeout(1_000);
  }
  check("all three ask her", (await answer.count()) === 3, {
    asking: await answer.count(),
  });
  await row.getByRole("link", { name: /^Answer / }).click();
  await row.locator("textarea").fill(ANSWER);
  await shot("answer-row-1-writing");
  await row.getByRole("button", { name: "Send", exact: true }).click();
  await page.waitForURL(/sent=/);
  const rowSays = async (): Promise<string> =>
    (await row.innerText()).replace(/\s+/g, " ");
  const first = await rowSays();
  check(
    "as Send comes back, it says the answer isn't read yet",
    /You (just now|\d+ seconds ago)\. Not read yet\./.test(first),
    first,
  );
  check(
    "and doesn't ask again, or say there's no status",
    !/Waiting for you|Answer|No status yet/.test(first),
    first,
  );
  const inList = () =>
    page.locator('[data-live-key="asking"]').locator(row).count();
  check("among those that ask", (await inList()) === 1);
  await shot("answer-row-2-sent");

  // Every half second for the half minute in which it used to change under her.
  const from = Date.now();
  const saw: string[] = [];
  let wordsAt: number | null = null;
  while (Date.now() - from < 30_000) {
    const now = await rowSays();
    if (now !== saw.at(-1)) saw.push(now);
    if (wordsAt === null && now.includes(ANSWER)) wordsAt = Date.now() - from;
    await page.waitForTimeout(500);
  }
  check(
    "for half a minute on, it never asks again",
    saw.every((s) => !/Waiting for you|Answer|No status yet/.test(s)),
    saw,
  );
  check("her words came", wordsAt !== null, { ms: wordsAt });
  check("and it's still among them", (await inList()) === 1);
  const held = await page.locator(".live-held").allInnerTexts();
  check(
    "nothing tells her that something changed, when all that did is her answer",
    held.every((t) => !/changed|tide-table/.test(t)),
    held,
  );
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await row.scrollIntoViewIfNeeded();
      await shot(`answer-row-3-${String(width)}-${colorScheme}`);
      const over = Number(
        await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        ),
      );
      check(`fits ${String(width)}`, over <= 0, over);
    }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 390, height: 844 });

  // It asks something else: that's a new question, on the page her answer came back to as well.
  const AGAIN = "Which weekend: this one, or the next?";
  await asks.get(ASKS[1][0])?.(AGAIN);
  let again = "";
  for (let i = 0; i < 20 && !again.includes(AGAIN); i++) {
    await page.waitForTimeout(1_000);
    await page.reload();
    again = await rowSays();
  }
  check(
    "what it asks next has its own Answer",
    page.url().includes("sent=") &&
      again.includes(AGAIN) &&
      /Answer/.test(again) &&
      again.split(AGAIN).length === 2,
    again,
  );
  await shot("answer-row-4-asks-again");
  await page.goto(`${base}/agents`);
  check(
    "opened afresh, all three ask",
    (await answer.count()) === 3,
    await answer.count(),
  );

  // Answering reads the question it answers, and not what the agent wrote her since (githost/githost#730).
  const [other, question] = ASKS[0];
  const LATER = "Bed 5 is counted as well.";
  const unread = async (words: string): Promise<boolean[]> => {
    const r = await fetch(`${base}/api/v3/user/notices?all=true&per_page=100`, {
      headers: { authorization: `Bearer ${seed.token}` },
    });
    const all = (await r.json()) as readonly { readonly unread: boolean }[];
    return all
      .filter((n) => JSON.stringify(n).includes(words))
      .map((n) => n.unread);
  };
  const until = async (
    words: string,
    want: boolean,
  ): Promise<readonly boolean[]> => {
    let now: readonly boolean[] = [];
    for (let i = 0; i < 20; i++) {
      now = await unread(words);
      if (now.length > 0 && now.every((u) => u === want)) break;
      await page.waitForTimeout(1_000);
    }
    return now;
  };
  const its = page.locator(`li[data-agent="mara/${other}"]`);
  await its.getByRole("link", { name: /^Answer / }).click();
  await its.locator("textarea").fill("Count it tonight.");
  const before = await until(question, true);
  check("before she answers, its question is unread", before[0] === true, {
    before,
  });
  await says.get(other)?.(LATER);
  check(
    "something newer from it has come",
    (await until(LATER, true))[0] === true,
  );
  await its.getByRole("button", { name: "Send", exact: true }).click();
  await page.waitForURL(/sent=/);
  const answered = await until(question, false);
  check("her answer reads the question", answered[0] === false, { answered });
  const later = await unread(LATER);
  check("and leaves what's newer unread", later[0] === true, { later });
}
