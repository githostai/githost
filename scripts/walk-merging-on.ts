// `node scripts/look.ts --walk scripts/walk-merging-on.ts`: a pull request somebody turned merging on for says so, who
// did, and what it waits for: a draft, and one that needs an approval (githost#972). Only made-up words.
import type { Walk } from "./look.ts";

const REPO = "harbor/slips";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const send = async <T>(
    method: string,
    path: string,
    body?: unknown,
    token = seed.token,
  ): Promise<T> => {
    const r = await fetch(`${base}/api${path}`, {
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
  const four = async (name: string, path: string) => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(base + path);
        await page.evaluate(
          `document.querySelector("#merge")?.scrollIntoView({ block: "center" })`,
        );
        await page.waitForTimeout(300);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(base + path);
  };
  const said = async () =>
    (await page.locator("#merge").innerText()).replace(/\s+/g, " ");

  await send("POST", "/v3/orgs/harbor/repos", {
    name: "slips",
    private: true,
    auto_init: true,
  });
  await send("PATCH", `/v3/repos/${REPO}`, { allow_auto_merge: true });
  const main = await send<{ object: { sha: string } }>(
    "GET",
    `/v3/repos/${REPO}/git/ref/heads/main`,
  );
  /** A pull request of one file, a draft first where asked for. */
  const open = async (branch: string, title: string) => {
    await send("POST", `/v3/repos/${REPO}/git/refs`, {
      ref: `refs/heads/${branch}`,
      sha: main.object.sha,
    });
    await send("PUT", `/v3/repos/${REPO}/contents/${branch}.md`, {
      message: title,
      content: Buffer.from(`${title}.\n`).toString("base64"),
      branch,
    });
    return send<{ number: number; node_id: string }>(
      "POST",
      `/v3/repos/${REPO}/pulls`,
      { title, head: branch, base: "main", draft: true },
    );
  };
  // Merging is turned on for a draft as gh does it.
  const turnOn = async (id: string) => {
    const r = await send<{ errors?: unknown }>("POST", "/graphql", {
      query:
        "mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH }) { clientMutationId } }",
      variables: { id },
    });
    if (r.errors !== undefined) throw new Error(JSON.stringify(r.errors));
  };

  const paint = await open("paint", "Paint the north slip");
  await turnOn(paint.node_id);
  const at = `/${REPO}/pull/${String(paint.number)}`;
  await four("draft", at);
  const draft = await said();
  check(
    "a draft says merging is on, and what it waits for",
    draft.includes("It merges by itself once it's marked ready for review.") &&
      draft.includes("You turned it on") &&
      draft.includes("Marking it ready merges it"),
    draft.slice(0, 400),
  );

  await page.getByRole("button", { name: "Turn off" }).click();
  await page.waitForLoadState();
  await page.waitForFunction(`!document.querySelector('[data-merging="on"]')`);
  const off = await said();
  check(
    "turned off, it says so and that it won't merge by itself",
    off.includes("Merging is off. It won't merge by itself."),
    off.slice(0, 300),
  );
  await shot("turned-off");

  // The same with an approval still to come: main asks for one.
  await send("PUT", `/v3/repos/${REPO}/branches/main/protection`, {
    required_status_checks: null,
    enforce_admins: true,
    required_pull_request_reviews: { required_approving_review_count: 1 },
    restrictions: null,
  });
  await turnOn(paint.node_id);
  await page.goto(base + at);
  const both = await said();
  check(
    "a draft that needs an approval too doesn't say that marking it ready merges it",
    both.includes("It then merges by itself once nothing else holds it.") &&
      !both.includes("Marking it ready merges it"),
    both.slice(0, 500),
  );
  await page.getByRole("button", { name: "Ready for review" }).click();
  await page.waitForLoadState();
  await four("unapproved", at);
  const unapproved = await said();
  check(
    "one that needs an approval says it merges by itself once it has it",
    unapproved.includes(
      "It merges by itself once it has the approval it needs.",
    ),
    unapproved.slice(0, 400),
  );
}
