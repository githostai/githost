// A branch rule set whole on its settings page (githost#401), in harbor/lamps, made for this walk: each part saved
// from the page and read back over REST, the parts a form doesn't hold left as the API set them, a team renamed since
// it was added, and the rule deleted once its page has said what that lets people do. Made-up words throughout.
//
//   node scripts/look.ts --walk scripts/walk-branch-rule.ts
import type { Walk } from "./look.ts";

const REPO = "harbor/lamps";

interface Protection {
  readonly required_pull_request_reviews?: {
    readonly dismiss_stale_reviews: boolean;
    readonly require_code_owner_reviews: boolean;
    readonly require_last_push_approval: boolean;
    readonly required_approving_review_count: number;
    readonly bypass_pull_request_allowances?: {
      readonly users: readonly { readonly login: string }[];
      readonly teams: readonly { readonly slug: string }[];
    };
  };
  readonly enforce_admins: { readonly enabled: boolean };
  readonly required_linear_history: { readonly enabled: boolean };
  readonly allow_force_pushes: { readonly enabled: boolean };
  readonly allow_deletions: { readonly enabled: boolean };
  readonly lock_branch: { readonly enabled: boolean };
  readonly required_conversation_resolution: { readonly enabled: boolean };
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const ask = (method: string, path: string, body?: unknown) =>
    fetch(`${base}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const send = async (method: string, path: string, body?: unknown) => {
    const r = await ask(method, path, body);
    if (!r.ok)
      throw new Error(
        `${method} ${path}: ${String(r.status)} ${await r.text()}`,
      );
    return r;
  };
  const rule = async (): Promise<Protection> =>
    (await (
      await send("GET", `/v3/repos/${REPO}/branches/main/protection`)
    ).json()) as Protection;
  const four = async (name: string): Promise<void> => {
    for (const [width, colorScheme] of [
      [390, "light"],
      [390, "dark"],
      [1440, "dark"],
      [1440, "light"],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      check(
        `${name} fits ${String(width)}`,
        await page.evaluate<boolean>(
          "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
        ),
      );
      await shot(`${name}-${String(width)}-${colorScheme}`, true);
    }
  };
  const list = `${base}/${REPO}/settings/branches`;
  const words = async (): Promise<string> =>
    (await page.locator("main").innerText()).replaceAll(/\s+/g, " ");
  const save = async (value: string): Promise<void> => {
    await page.locator(`button[name="action"][value="${value}"]`).click();
    await page.waitForURL(/[?&]done=/);
  };

  await send("POST", "/v3/orgs/harbor/repos", {
    name: "lamps",
    description: "Every lamp in the harbor, and who sees to it.",
    private: false,
    auto_init: true,
  });
  await send("PUT", "/admin/accounts/ines", { token: false });
  await send("PUT", "/admin/orgs/harbor/members/ines", { role: "member" });
  await send("PUT", `/v3/repos/${REPO}/collaborators/ines`, {
    permission: "push",
  });
  await send("POST", "/v3/orgs/harbor/teams", { name: "Lamplighters" });

  // A new rule, from the list: how a change gets in, and its approvals.
  await page.goto(list);
  await page.fill("#bp-pattern", "main");
  await page.getByRole("button", { name: "Add rule" }).click();
  await page.waitForURL(/branches\/main$/);
  await page.check('[name="codeOwners"]');
  await page.check('[name="conversations"]');
  await save("lands");
  let now = await rule();
  check(
    "the approvals' parts are saved, the default ones kept",
    now.required_pull_request_reviews?.require_code_owner_reviews === true &&
      now.required_pull_request_reviews.dismiss_stale_reviews &&
      now.required_conversation_resolution.enabled &&
      now.enforce_admins.enabled &&
      !now.allow_force_pushes.enabled,
    now,
  );

  // Pushes: what the first form set stays.
  await page.check('[name="linearHistory"]');
  await page.uncheck('[name="refuseForce"]');
  // Another part's button first: it stops at what isn't saved, and says so.
  await page.locator('button[name="action"][value="admins"]').click();
  await page.getByText("Your changes here aren't saved.").waitFor();
  check(
    "a button elsewhere stops at changes that aren't saved, and keeps them",
    (await page.isChecked('[name="linearHistory"]')) &&
      !(await rule()).required_linear_history.enabled,
  );
  await shot("rule-unsaved-1440-light", false);
  await save("lands");
  now = await rule();
  check(
    "pushing's parts are saved, and the approvals' stay",
    now.required_linear_history.enabled &&
      now.allow_force_pushes.enabled &&
      !now.lock_branch.enabled &&
      now.required_pull_request_reviews?.require_code_owner_reviews === true,
    now,
  );

  // Who can skip it.
  await page.uncheck('[name="enforceAdmins"]');
  await save("admins");
  await page.fill("#skip-login", "nobody-here");
  await page.locator('button[value="skip-account"]').click();
  await page.locator("#skip-login-why").waitFor();
  const why = await page.locator("#skip-login-why").boundingBox();
  check(
    "the reason is on the screen, beside the box",
    why !== null && why.y >= 0 && why.y + why.height <= 900,
    why,
  );
  await shot("skip-refused-1440");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('button[value="skip-account"]').click();
  await page.waitForLoadState();
  const phone = await page.locator("#skip-login-why").boundingBox();
  check(
    "and on a phone's",
    phone !== null && phone.y >= 0 && phone.y + phone.height <= 844,
    phone,
  );
  await shot("skip-refused-390");
  await page.setViewportSize({ width: 1440, height: 900 });
  const refused = await words();
  check(
    "a login nobody has is refused by name, and kept in its box",
    refused.includes("nobody-here") &&
      (await page.inputValue("#skip-login")) === "nobody-here",
    refused.slice(0, 300),
  );
  await page.fill("#skip-login", "ines");
  await save("skip-account");
  await page.selectOption("#skip-team", { label: "Lamplighters" });
  await save("skip-team");
  now = await rule();
  const skips =
    now.required_pull_request_reviews?.bypass_pull_request_allowances;
  check(
    "a person and a team can skip it, administrators too",
    !now.enforce_admins.enabled &&
      skips?.users[0]?.login === "ines" &&
      skips.teams[0]?.slug === "lamplighters",
    now,
  );
  await four("rule");

  // The team's name changes, and the rule still saves.
  await send("PATCH", "/v3/orgs/harbor/teams/lamplighters", {
    name: "Lamp keepers",
  });
  await page.goto(`${list}/main`);
  await page.check('[name="lastPush"]');
  await save("lands");
  now = await rule();
  check(
    "a team renamed since keeps its place through a save",
    now.required_pull_request_reviews?.require_last_push_approval === true &&
      now.required_pull_request_reviews.bypass_pull_request_allowances?.teams
        .length === 1,
    now,
  );
  await page.getByRole("button", { name: "Remove ines" }).click();
  await page.waitForURL(/anymore/);
  now = await rule();
  check(
    "taking one off leaves the other",
    now.required_pull_request_reviews?.bypass_pull_request_allowances?.users
      .length === 0 &&
      now.required_pull_request_reviews.bypass_pull_request_allowances.teams
        .length === 1,
    now,
  );

  // A push allowed: the approvals' boxes have nothing to say.
  await page.selectOption("#lands", "push");
  check(
    "with a push allowed, nothing is asked about approvals",
    !(await page.locator('[name="codeOwners"]').isVisible()),
  );

  // The list says the rest of it.
  await page.goto(list);
  const listed = await words();
  check(
    "the list says what else the rule holds",
    listed.includes("Also asks for code owners' approval") &&
      listed.includes("Allows force pushes.") &&
      listed.includes("Administrators and 1 other can skip it."),
    listed,
  );
  await four("rules-list");

  // Deleted, once it has said what that lets people do.
  await page.goto(`${list}/main`);
  await page.getByRole("link", { name: "Delete this rule…" }).click();
  await page.waitForURL(/confirm=delete/);
  const asked = await words();
  check(
    "deleting says what anyone who can write could then do",
    asked.includes(
      "Anyone who can write here, agents included, can then push straight to main, without a pull request or an approval.",
    ),
    asked.slice(-600),
  );
  await four("rule-delete");
  await page
    .locator("#delete")
    .getByRole("button", { name: "Delete this rule" })
    .click();
  await page.waitForURL(/done=/);
  check(
    "the rule is gone",
    (await ask("GET", `/v3/repos/${REPO}/branches/main/protection`)).status ===
      404,
  );
}
