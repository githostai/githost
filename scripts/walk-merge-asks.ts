// What an agent asks of whoever merges its work is by the merge button, as boxes to tick, and what's left for them is on
// the merged card (githost#1057). A tick edits the description: the page stays where it is, and so does an approval.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-merge-asks.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 15;
const AGENT = "tide-tables";
const BEFORE = [
  "Open the page on the old till at the counter, and press both column headings to see that they sort",
  "Set `TIDE_KEY` on the shop's server: ask Maja for it, since only she has the harbor office's login",
  "Tell the Saturday crew that the times now follow the harbor's own clock",
];
const AFTER = [
  "Run `node export.ts` again, and throw away the printed copies that still have the old times",
  "Build the site and put it online: merging doesn't",
];

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const token = await sessionToken(team, AGENT);
  const opened = await tool(team, token, "open_pull_request", {
    repo: "harbor/host",
    head: "agents/tide-tables",
    base: "main",
    title: "The tide table reads in the harbor's own zone",
    body: "High water is said in the harbor's time, wherever it's read.",
    before_merge: BEFORE,
    after_merge: AFTER,
    reviewers: ["mara"],
  });
  const n = String(opened["number"]);
  const at = `${base}/harbor/host/pull/${n}`;
  const api = async <T>(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(`${base}/api/v3/repos/harbor/host/${path}`, {
      method,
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
  const described = async (): Promise<string> =>
    (await api<{ body: string }>(`pulls/${n}`)).body;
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
  const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
  const asks = page.locator("#merge .asks");
  const box = (i: number) => asks.locator("button.asks-b").nth(i);
  const says = async (): Promise<string> =>
    flat(await page.locator("#merge .mb-sub").innerText());
  /** Waits for the page to say it, in place. */
  const until = async (name: string, ok: () => Promise<boolean>) => {
    let came = false;
    for (let i = 0; i < 40 && !came; i++) {
      came = await ok();
      if (!came) await page.waitForTimeout(250);
    }
    check(name, came);
  };

  await page.goto(at);
  // Until githost has looked for conflicts there's no button, and the list stands under what holds it.
  await page.locator("#merge .btn-merge").waitFor();
  check(
    "it says who asks, and when",
    flat(await asks.locator(".asks-h").innerText()) ===
      `${AGENT} asks you to, before you merge:`,
  );
  check(
    "all three are there, and what's for later isn't",
    (await asks.locator(".asks-i").count()) === 3,
  );
  check(
    "the box says that something's asked first",
    (await says()).endsWith(`${AGENT} asks three things of you first.`),
    await says(),
  );
  await four("asked", "#merge .mb-go");
  const list = await asks.boundingBox();
  const merge = await page.locator("#merge .btn-merge").boundingBox();
  const tall =
    list === null || merge === null
      ? Infinity
      : merge.y + merge.height - list.y;
  check(
    "on a phone, the list and the button are in one view",
    tall < 700,
    tall,
  );

  // Ticked where it stands.
  await box(0).focus();
  const top = await page.evaluate<number>("scrollY");
  await page.keyboard.press("Space");
  await until("a tick changes the line in the box's head", async () =>
    (await says()).endsWith("asks two things of you first."),
  );
  check(
    "the description has it",
    (await described()).includes(`- [x] ${BEFORE[0] ?? ""}`),
  );
  check(
    "it's still the page it was, at the same place, on the same box",
    page.url() === at &&
      (await page.evaluate<number>("scrollY")) === top &&
      (await page.evaluate<boolean>(
        "document.activeElement === document.querySelector('#merge button.asks-b')",
      )),
    page.url(),
  );
  check(
    "the description on the page is ticked too",
    (await page.locator('#issue-body .tick[aria-checked="true"]').count()) ===
      1,
  );
  await asks
    .locator(".asks-t")
    .nth(1)
    .click({ position: { x: 5, y: 12 } });
  await until("its words tick it as well", async () =>
    (await says()).endsWith("asks one thing of you first."),
  );
  await box(1).click();
  await until("and a second press takes it back", async () =>
    (await says()).endsWith("asks two things of you first."),
  );
  await four("one-done", "#merge .mb-go");

  // An approval belongs to the commit, not to the description.
  await api(`pulls/${n}/reviews`, "POST", { event: "APPROVE" });
  await page.goto(at);
  await box(1).click();
  await until("ticked again", async () =>
    (await says()).endsWith("asks one thing of you first."),
  );
  check(
    "a tick leaves the approval standing",
    (await api<{ state: string }[]>(`pulls/${n}/reviews`)).every(
      (r) => r.state === "APPROVED",
    ),
  );

  // The agent writes its description again, and never read the ticks.
  await tool(team, token, "update_pull_request", {
    repo: "harbor/host",
    number: Number(n),
    body: "High water is said in the harbor's time, wherever it's read. Low water too.",
  });
  await page.goto(at);
  await asks.waitFor();
  check(
    "its rewrite keeps the list and the ticks",
    (await asks.locator('[aria-checked="true"]').count()) === 2 &&
      (await described()).includes("Low water too."),
  );

  // And one taken back stays open, though the agent sends the text it read while it was ticked.
  const read = await described();
  await box(1).click();
  await until("taken back again", async () =>
    (await says()).endsWith("asks two things of you first."),
  );
  await tool(team, token, "update_pull_request", {
    repo: "harbor/host",
    number: Number(n),
    body: read,
  });
  await page.goto(at);
  await asks.waitFor();
  check(
    "its rewrite doesn't tick what was taken back",
    (await box(1).getAttribute("aria-checked")) === "false",
  );
  await box(1).click();
  await until("and it's ticked once more", async () =>
    (await says()).endsWith("asks one thing of you first."),
  );

  // A line it has changed under the reader isn't ticked for them.
  await page.evaluate(
    "document.querySelectorAll('#merge button.asks-b')[2].setAttribute('value', 'on:4:Something it asked before')",
  );
  await box(2).click();
  const refused = page.locator("#merge .mb-note");
  await refused.waitFor();
  check(
    "a line that's no longer there is refused, in the merge box",
    flat(await refused.innerText()).includes(
      "has changed since, so nothing was ticked",
    ),
    flat(await refused.innerText()),
  );
  check(
    "and nothing else was ticked",
    (await asks.locator('[aria-checked="true"]').count()) === 2,
  );
  await shot("refused-390");

  // Merged with one still open: that one leads, then what's for after.
  await page.goto(at);
  await page.locator("#merge .btn-merge").click();
  await page.locator(".merge-box.merged").waitFor();
  check(
    "the merged card says what's left",
    flat(await asks.locator(".asks-h").innerText()) ===
      `Still yours to do, says ${AGENT}:`,
  );
  const left = (await asks.locator(".asks-t").allInnerTexts()).map(flat);
  check(
    "what wasn't done comes first, then what's for after, and nothing that's done",
    left.length === 3 && left[0] === BEFORE[2],
    left.join(" | "),
  );
  await four("merged", "#merge .asks");
  // Online since: the list is from before, and doesn't ask her to put it there again (githost#1136).
  const { id } = await api<{ id: number }>("deployments", "POST", {
    ref: "main",
    environment: "production",
    required_contexts: [],
    auto_merge: false,
  });
  await api(`deployments/${String(id)}/statuses`, "POST", {
    state: "success",
    environment_url: "https://harbor.example/tides",
  });
  const beforeLive = `${AGENT} listed this before the change went live:`;
  await until(
    "once it's live, the card says that the list is from before",
    async () => {
      await page.goto(at);
      return flat(await asks.locator(".asks-h").innerText()) === beforeLive;
    },
  );
  await four("merged-live", "#merge .asks");
  await page.goto(at);
  await box(0).click();
  await until(
    "done after all, it goes",
    async () => (await asks.locator(".asks-i").count()) === 2,
  );
  await box(0).click();
  await box(1).click();
  await until("with everything done, it says so", async () =>
    flat(await asks.locator(".asks-h").innerText()).startsWith(
      "You've done all",
    ),
  );
  await four("all-done", "#merge .asks");
}
