// A comment on the pull request your own agent opened is read by that agent though it names nobody (githost#1062): the box
// says so as it's written, and the comment says whether it has been read. One that names somebody else is theirs.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-comment-says-who.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 10;
const AGENT = "tide-tables";
const LOGIN = `harbor/${AGENT}`;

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
    reviewers: ["mara"],
  });
  const at = `${base}/harbor/host/pull/${String(opened["number"])}`;
  const flat = (text: string): string => text.replace(/\s+/g, " ");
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
        await page.locator(on).last().scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };
  await page.goto(at);
  const text = page.locator("#comment-body");
  const rows = page.locator("form:has(#comment-body) .reach-told");
  check("an empty box says nothing", (await rows.count()) === 0);
  await text.fill("How do I open this on the till to try it?");
  const row = rows.filter({ hasText: LOGIN });
  await row.waitFor();
  check(
    "a comment that names nobody: the box says who reads it",
    (await rows.count()) === 1,
    flat(await row.innerText()),
  );
  await four("writing", "form:has(#comment-body) .reach-told");
  await text.fill("@mara, is this the zone you meant? ");
  await row.waitFor({ state: "detached" });
  check("one that names somebody else: it doesn't", true);

  await text.fill("How do I open this on the till to try it?");
  await row.waitFor();
  await page.locator('form:has(#comment-body) button[value="comment"]').click();
  const heard = page.locator(".comment-heard").last();
  const came = await heard.waitFor().then(
    () => true,
    () => false,
  );
  const said = came ? flat(await heard.innerText()) : "nothing";
  check("the comment says whether it's read", said.includes(AGENT), said);
  const head = flat(await page.locator(".comment-who").last().innerText());
  check(
    "and it isn't said to have asked anyone",
    !head.includes("asked"),
    head,
  );
  if (came) await four("posted", ".comment-heard");
}
