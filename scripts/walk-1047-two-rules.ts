// Two branch rules over one branch, as an administrator meets them (githost#1047), signed in as mara on the seeded
// team (scripts/look.ts --walk): each rule's page says the other counts too, a rule leaves branches out, a pull
// request is held by both, and a merge past one names that one. Only made-up people and repositories.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const must = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await fetch(`${base}/api/v3/repos/harbor/host${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (r.status >= 300)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return text === "" ? null : (JSON.parse(text) as unknown);
  };
  const rule = {
    required_status_checks: null,
    enforce_admins: false,
    required_pull_request_reviews: null,
    restrictions: null,
  };
  // main's own holds administrators and asks for nothing this merge lacks; the one for every branch asks for more.
  await must("PUT", "/branches/main/protection", {
    ...rule,
    enforce_admins: true,
  });
  await must("PUT", "/branches/%2A%2A/protection", {
    ...rule,
    required_pull_request_reviews: { required_approving_review_count: 3 },
  });
  const views = async (name: string): Promise<void> => {
    for (const [width, theme] of [
      [1440, "light"],
      [390, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      await page.emulateMedia({ colorScheme: theme });
      const wide = await page.evaluate("document.documentElement.scrollWidth");
      check(`${name} fits ${String(width)}`, Number(wide) <= width, wide);
      await shot(`${name}-${String(width)}-${theme}`, true);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const settings = `${base}/harbor/host/settings/branches`;
  const says = async (what: string, words: string): Promise<void> => {
    const text = (await page.locator("main").innerText()).replace(/\s+/g, " ");
    check(what, text.includes(words), text.slice(0, 600));
  };

  await page.goto(settings);
  await views("rules");
  await page.goto(`${settings}/main`);
  await says(
    "main's page says another rule counts",
    "Another rule counts here too.",
  );
  await views("rule-main");
  await page.goto(`${settings}/**`);
  await says("the other's page says so too", "counts here too.");
  await page.locator("#except").fill("experiments/**\nscratch");
  await page.locator('button[name="action"][value="except"]').click();
  await page.waitForURL(/done=/);
  check(
    "what it leaves out is kept",
    (await page.locator("#except").inputValue()) === "experiments/**\nscratch",
    await page.locator("#except").inputValue(),
  );
  await views("rule-every-branch");

  const number = String(seed.pulls["listing"]);
  await page.goto(`${base}/harbor/host/pull/${number}`);
  await views("pull-held");
  const done = (await must("PUT", `/pulls/${number}/merge`, {})) as {
    message: string;
    bypass: { pattern: string } | null;
  };
  check(
    "a merge past it names the rule it skipped",
    done.bypass?.pattern === "refs/heads/**" &&
      done.message.includes("bypassing the rule on `**`"),
    done,
  );
  await page.goto(`${base}/harbor/host/pull/${number}`);
  await says("the timeline names it too", "bypassing the rule on **");
  await views("pull-merged");
}
