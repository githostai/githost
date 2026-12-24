// An agent githost couldn't wake and tries again by itself (githost#981), on every page that shows how agents are. Its
// computer refuses each wake, as githostd does where an agent's secrets can't be read, for as long as the walk lasts.
//
//   node scripts/look.ts --walk scripts/walk-tried-again.ts
import type { Walk } from "./look.ts";

const LOGIN = "harbor/floor-rate";
const SHORT = "floor-rate";
const REFUSED = {
  ok: false,
  error: "the secrets chosen for it couldn't be read",
  cause: "secrets-unread",
};

/** Every page it's on, and what each is called in the pictures. */
const PAGES: readonly (readonly [name: string, path: string])[] = [
  ["home", "/"],
  ["agents", "/agents"],
  ["tree", "/agents/tree"],
  ["find", `/agents/find?name=${SHORT}`],
  ["org-agents", "/orgs/harbor/agents"],
  ["write", `/agents?write=${encodeURIComponent(LOGIN)}#a-${SHORT}`],
  ["needs", "/agents/needs"],
  ["stopped", "/agents/stopped"],
  ["spend", "/agents/spend"],
  ["restarted", `/agents/restarted?agent=${LOGIN}&since=0`],
  // One of mara's own, in a Claude Code window on her laptop, which githost can't open.
  ["restarted-window", "/agents/restarted?agent=mara/first-try&since=0"],
  ["page", `/agents/${LOGIN}`],
  ["sessions", `/agents/${LOGIN}?tab=sessions`],
  ["messages", `/agents/${LOGIN}/messages`],
  ["goals", `/agents/${LOGIN}/goals`],
];

/** Where its row, or its page, has room for why it waits. */
const TOLD: ReadonlySet<string> = new Set([
  "agents",
  "find",
  "org-agents",
  "write",
  "restarted",
  "page",
]);

/** What the page says of it: the row it's in, or the whole of its own page. */
const SAYS = `(() => {
  const main = document.querySelector("main") ?? document.body;
  const text = (e) => e.innerText.replace(/\\s+/g, " ").slice(0, 1200);
  const links = [...main.querySelectorAll("a")].filter((a) => /(^|\\/)floor-rate$/.test(a.innerText.trim()));
  const rows = new Set(links.map((a) => a.closest("li, tr, article, section") ?? a));
  return rows.size === 0 ? ["(no row) " + text(main)] : [...rows].map(text);
})()`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const its = seed.sessions[SHORT];
  const runner = seed.runner?.token;
  if (its === undefined || runner === undefined)
    throw new Error("the seed made no computer, or no session of its");
  const post = async (
    path: string,
    token: string,
    body: unknown,
  ): Promise<Record<string, unknown>> => {
    const r = await fetch(`${base}/api${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`POST ${path}: ${String(r.status)} ${text}`);
    return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
  };

  const over = new AbortController();
  let refused = 0;
  const kinds = new Set<string>();
  const answering = (async () => {
    while (!over.signal.aborted) {
      const { job } = (await post("/runner/jobs/take", runner, {
        wait: 0,
      })) as { job?: { id: number; kind: string; session?: string } | null };
      if (job == null) {
        await new Promise((d) => setTimeout(d, 500));
        continue;
      }
      const mine = job.session === its && job.kind === "wake";
      if (mine) refused++;
      else kinds.add(`${job.kind} ${String(job.session)}`);
      await post(
        `/runner/jobs/${String(job.id)}/ack`,
        runner,
        mine ? REFUSED : { ok: true, kept: [] },
      );
    }
  })();
  try {
    await post(`/v3/users/${LOGIN}/messages`, seed.token, {
      text: "Does the rate limit hold for role askers too?",
    });
    // The third try is four minutes off, long enough to look at every page while it's still coming.
    for (let left = 300; left > 0 && refused < 3; left--)
      await page.waitForTimeout(1000);
    check("its computer refused it three times", refused >= 3, refused);
    await page.waitForTimeout(5000);

    for (const [name, path] of PAGES) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.emulateMedia({ colorScheme: "light" });
      await page.goto(base + path);
      const says = await page.evaluate<string[]>(SAYS);
      console.log(`${name} says: ${JSON.stringify(says)}`);
      await shot(`${name}-1440-light`);
      await page.setViewportSize({ width: 390, height: 900 });
      await page.emulateMedia({ colorScheme: "dark" });
      const wide = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`${name} fits 390`, wide <= 0, wide);
      const row = page.getByRole("link", { name: SHORT }).first();
      if ((await row.count()) > 0) await row.scrollIntoViewIfNeeded();
      await shot(`${name}-390-dark`);
      if (TOLD.has(name)) {
        const all = says.join(" ");
        check(
          `${name} says why it waits, and that githost tries again`,
          all.includes("secrets, which githost couldn't read. githost tries"),
          all,
        );
        check(
          `${name} doesn't say a message wakes it`,
          !all.includes("This wakes it"),
          all,
        );
      }
      if (name === "restarted")
        check(
          "after a restart it isn't said to be running again",
          says.join(" ").includes("Not back"),
        );
    }
  } finally {
    over.abort();
    await answering;
  }
  console.log(
    `refused ${String(refused)} times; other jobs: ${JSON.stringify([...kinds])}`,
  );
}
