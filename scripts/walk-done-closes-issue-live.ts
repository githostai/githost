// An agent answered on its issue, with no pull request, and says it's done (githost#1109). Its person presses Done on its
// page, and then Close it, for the issue that's still open. No model runs: the agent's own calls are made here.
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-done-closes-issue-live.ts
//
// Everything it makes is named walk-close-…, and goes at the end.
import type { LiveWalk } from "./live.ts";

export const minutes = 10;

const TAG = `walk-close-${Date.now().toString(36).slice(-5)}`;
const SUMS = `${TAG}-sums`;

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, api, step, check, shot } = w;
  page.setDefaultTimeout(60_000);
  const must = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await api(method, path, body);
    if (r.status >= 300)
      throw new Error(`${method} ${path}: ${String(r.status)}`);
    return r.body;
  };
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
  };
  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${TAG}`;
  const goal = page.locator("#goal");
  let made = false;
  let agent = false;
  try {
    step("an agent answers on its issue, and says it's done");
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    const number = Number(
      field(
        await must("POST", `/repos/${repo}/issues`, {
          title: "What did the boats take in July?",
        }),
        "number",
      ),
    );
    const issue = `${repo}#${String(number)}`;
    const token = String(
      field(
        await must("POST", "/user/agents", {
          name: SUMS,
          repositories: [repo],
          role: "write",
        }),
        "token",
      ),
    );
    agent = true;
    const asAgent = async (path: string, body: unknown): Promise<void> => {
      const r = await fetch(`${base}/api/v3${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error(`the agent's ${path}: ${String(r.status)}`);
    };
    const at = `/users/${me}/${SUMS}/goal`;
    await must("PUT", at, {
      sentence: issue,
      issue: { repository: repo, number },
    });
    await asAgent(`/repos/${repo}/issues/${String(number)}/comments`, {
      body: "The boats took 1,240 euros in July.",
    });
    await asAgent(`${at}/claim`, { evidence: [] });

    step("Done, on its page");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/agents/${me}/${SUMS}`);
    await goal.locator("summary", { hasText: "Done…" }).click();
    await goal.locator("textarea").first().fill("That's the sum I needed.");
    // The box that closes it with Done is ticked; without it, closing is a press of its own.
    await goal.getByRole("checkbox", { name: `Close ${issue} too` }).uncheck();
    await goal.getByRole("button", { name: "Mark the goal met" }).click();
    const close = goal.getByRole("button", { name: "Close it" });
    await close.waitFor();
    const said = flat(await goal.innerText());
    check(
      "it says that the issue is still open, and whose move that is",
      said.includes(
        `The issue it was for, ${issue}, is still open. Close it, or leave it open if there's more to do.`,
      ),
      said,
    );
    await page.waitForTimeout(1_500);
    await four("done");

    step("Close it");
    await close.click();
    await goal.getByText("is closed.").waitFor();
    const after = flat(await goal.innerText());
    check(
      "it says that the issue is closed, with nothing left to press for it",
      after.includes(`The issue it was for, ${issue}, is closed.`) &&
        (await close.count()) === 0,
      after,
    );
    const heard = flat(
      await page.evaluate<string>("document.activeElement.innerText"),
    );
    check(
      "that line has the focus, so it's what a screen reader says",
      heard === `The issue it was for, ${issue}, is closed.`,
      heard,
    );
    const now = await must("GET", `/repos/${repo}/issues/${String(number)}`);
    check(
      "the issue is closed as completed",
      field(now, "state") === "closed" &&
        field(now, "state_reason") === "completed",
    );
    await page.waitForTimeout(1_500);
    await four("closed");

    step("another day");
    await page.goto(`${base}/agents/${me}/${SUMS}`);
    check(
      "its page says nothing more of the issue",
      !flat(await goal.innerText()).includes("The issue it was for"),
    );
    await four("later");
  } finally {
    step("takes away what was made");
    if (agent) {
      const r = await api("POST", `/users/${me}/${SUMS}/retire`);
      check("the agent is retired", r.status < 300, r.status);
    }
    if (made)
      check(
        "the repository is deleted",
        (await api("DELETE", `/repos/${repo}`)).status < 300,
      );
  }
}
