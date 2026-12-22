// Answering an agent that says its goal is done, by keyboard, from its own page and from the Agents list: the
// page comes back with the focus on the line that says it (githost/githost#666). Then the pages whose shared pieces
// draw something only around a filled slot (apps/web/src/lib/slots.ts), swept for a wrapper drawn around nothing.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-goal-answer.ts
import type { Walk } from "./look.ts";

/** What a shared piece draws around a slot. */
const WRAPPERS =
  ".auth-sub, .auth-foot, .blankslate > p, .blankslate-action, .box-actions, .box-footer, .confirm-facts, .err-actions, .flash-actions, .page-header-actions, .page-header-desc, .refbar-act, .on-why, .on-box, .item-head-acts, .lr-desc, .lr-why > *, .lsheet-pick, .lsheet-filters, .mb-checkrow, .pl-acts, .profile-facts";

const EMPTY = `[...document.querySelectorAll(${JSON.stringify(WRAPPERS)})]
  .filter((e) => e.localName !== "svg" && e.textContent.trim() === "" && e.querySelector("img, svg, input, button, a") === null)
  .map((e) => e.outerHTML.slice(0, 120))`;
const FOCUSED = `(() => {
  const e = document.activeElement;
  const at = e.getBoundingClientRect();
  return { said: e === document.body ? "nothing" : e.textContent.trim().replace(/\\s+/g, " "), seen: at.top >= 0 && at.bottom <= innerHeight };
})()`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  const swept = async (path: string): Promise<void> => {
    const answer = await page.goto(`${base}${path}`);
    const empty = (await page.evaluate(EMPTY)) as string[];
    check(
      `${path} answers, with no wrapper around nothing`,
      answer?.ok() === true && empty.length === 0,
      `${String(answer?.status())} ${empty.join(" ")}`,
    );
  };
  for (const path of [
    "/agents",
    "/agents/harbor/agents-routes",
    "/agents/harbor/ledger-check",
    "/agents/harbor/tide-tables",
    "/agents/harbor/harbor-notes",
    "/agents/harbor/keys-door",
    "/orgs/harbor",
    "/orgs/harbor/projects",
    "/orgs/harbor/people",
    "/harbor/host",
    "/harbor/host/issues",
    "/harbor/host/issues?q=nothing-says-this",
    "/harbor/host/pulls",
    "/harbor/host/branches",
    "/harbor/host/tags",
    "/harbor/host/labels",
    "/harbor/host/milestones",
    "/harbor/host/actions",
    "/harbor/host/projects",
    "/harbor/host/wiki",
    "/repos",
    "/codespaces",
    "/notifications",
    "/settings/watching",
    ...Object.values(seed.pulls).map((n) => `/harbor/host/pull/${String(n)}`),
  ])
    await swept(path);

  // A menu whose button and list both came through slots still opens.
  await page.goto(`${base}/orgs/harbor/projects`);
  const sort = page.locator(".pl-sort button").first();
  if ((await sort.count()) > 0) {
    await sort.click();
    check(
      "the Sort menu opens",
      await page.locator(".pl-sort .menu-list").first().isVisible(),
    );
  }

  const answerIt = async (what: string, words: string): Promise<void> => {
    const form = page
      .locator("details.gf-open", { hasText: what })
      .locator("visible=true")
      .first();
    await form.locator("summary").focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await page.keyboard.type(words);
    await page.keyboard.press("Tab");
    await Promise.all([
      page.waitForLoadState("load"),
      page.keyboard.press("Enter"),
    ]);
    await page.waitForURL(/answered=/);
    await page.waitForTimeout(1200);
  };
  const landed = async (where: string, says: RegExp): Promise<void> => {
    const at = (await page.evaluate(FOCUSED)) as {
      said: string;
      seen: boolean;
    };
    check(`${where}: the focus is on what came of it`, says.test(at.said), at);
    check(`${where}: and in view`, at.seen, at);
  };
  await page.goto(`${base}/agents/harbor/agents-routes`);
  await answerIt("Not yet…", "The empty path is still missing.");
  await landed("Not yet, on its page", /^You said not yet .*empty path/);
  await shot("not-yet-page");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.waitForTimeout(1200);
  await landed("Not yet, on its page at 390", /^You said not yet/);
  await shot("not-yet-page-390");
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.goto(`${base}/agents/harbor/agents-routes?goal=1#goal`);
  await page.locator("textarea[name=sentence]").first().focus();
  await page.keyboard.type(" and the empty path");
  await page
    .locator("button", { hasText: /^Change goal$/ })
    .first()
    .focus();
  await page.keyboard.press("Enter");
  await page.waitForURL(/answered=/);
  await page.waitForTimeout(1200);
  await landed("A changed goal, on its page", /^You asked for/);
}
