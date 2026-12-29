// On a phone, on a deployed githost: an issue and a pull request you have open while others change who's assigned and the labels
// (githost/githost#1170), then the list after an @ on a team of forty, and what a comment says it asked (githost/githost#1122).
//
//   node scripts/live-here.ts scripts/walk-sidebar-keeps-up-live.ts
//   GITHOST_WALK_TOKEN=… node scripts/live.ts --webkit --stand-in <login> scripts/walk-sidebar-keeps-up-live.ts
//
// Everything it makes is named reef-…, and goes at the end. No model runs.
import type { Locator } from "playwright-core";
import type { LiveWalk } from "./live.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 12;
const RUN = Date.now().toString(36);
const SITE = `reef-site-${RUN}`;
/** More than the list after an @ holds, with few enough changes to stay under the 80 a minute. */
const TEAM = 14;
const nameOf = (i: number): string => `reef-${String(i)}-${RUN}`;
const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
/** A tap, as Safari's engine needs; a click where the window has no touch. */
const press = async (it: Locator): Promise<void> => {
  await it.tap().catch(async (e: unknown) => {
    if (!String(e).includes("does not support tap")) throw e;
    await it.click();
  });
};

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, api, step, check, shot } = w;
  page.setDefaultTimeout(45_000);
  const must = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await api(method, path, body);
    if (r.status >= 300) {
      check(`${method} ${path}`, false, r.status);
      throw new Error(`${method} ${path}: ${String(r.status)}`);
    }
    return r.body;
  };
  const both = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      await shot(`${name}-${colorScheme}`);
    }
    await page.emulateMedia({ colorScheme: "light" });
  };
  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${SITE}`;
  const agent = (i: number): string => `${me}/${nameOf(i)}`;
  const agents: string[] = [];
  let computer: PlayedComputer | undefined;
  let made = false;

  /** `kind` number `n` open on a phone while somebody else changes it. */
  const keepsUp = async (kind: "issues" | "pull", n: string): Promise<void> => {
    const at = `/repos/${repo}/issues/${n}`;
    await page.goto(`${base}/${repo}/${kind}/${n}`);
    // A phone folds the sidebar behind its one-line summary.
    const details = page.getByRole("link", { name: "Details" }).first();
    if (await details.isVisible().catch(() => false)) await press(details);
    const labels = page.locator("[data-live-part=side-labels]");
    const assignees = page.locator("[data-live-part=side-assignees]");
    await page.waitForTimeout(3_000);
    await must("POST", `${at}/labels`, { labels: ["bug"] });
    await must("POST", `${at}/assignees`, { assignees: [agent(1)] });
    await labels.locator(".side-labels").waitFor({ timeout: 60_000 });
    await assignees.locator(".side-list").waitFor({ timeout: 60_000 });
    check(
      `${kind}: the open page shows the label and who's assigned`,
      (await labels.innerText()).includes("bug") &&
        (await assignees.innerText()).includes(nameOf(1)),
      await assignees.innerText(),
    );
    await assignees.scrollIntoViewIfNeeded();
    await both(`${kind}-kept-up`);
    await press(assignees.locator("summary").first());
    const input = page.locator(`input[type=checkbox][value='${agent(2)}']`);
    const box = assignees.locator(input);
    // By its label: a mouse press lands nowhere in Safari's engine here.
    await press(assignees.locator("label.choice", { has: input }));
    check(`${kind}: another is ticked`, await box.isChecked());
    await must("POST", `${at}/assignees`, { assignees: [agent(3)] });
    await page.waitForTimeout(12_000);
    check(`${kind}: what's being filled in stays`, await box.isChecked());
    await press(assignees.getByRole("button", { name: "Apply assignees" }));
    let names = "";
    const want = [agent(1), agent(2), agent(3)].sort().join(" ");
    for (let i = 0; i < 10 && names !== want; i++) {
      await page.waitForTimeout(1_000);
      const all = field(await must("GET", at), "assignees");
      names = (Array.isArray(all) ? all : [])
        .map((a: unknown) => String(field(a, "login")))
        .sort()
        .join(" ");
    }
    check(
      `${kind}: whoever was assigned meanwhile still is`,
      names === want,
      names,
    );
    await both(`${kind}-applied`);
  };

  try {
    await page.setViewportSize({ width: 390, height: 844 });
    step("makes a repository, a team, an issue and a pull request");
    await must("POST", "/user/repos", {
      name: SITE,
      private: true,
      auto_init: true,
    });
    made = true;
    for (let i = 1; i <= TEAM; i += 1) {
      await must("POST", "/user/agents", {
        name: nameOf(i),
        repositories: [repo],
        role: "write",
        token: false,
      });
      agents.push(nameOf(i));
    }
    const issue = String(
      field(
        await must("POST", `/repos/${repo}/issues`, {
          title: "The gate sticks",
        }),
        "number",
      ),
    );
    const head = await must("GET", `/repos/${repo}/git/ref/heads/main`);
    await must("POST", `/repos/${repo}/git/refs`, {
      ref: "refs/heads/gate",
      sha: field(field(head, "object"), "sha"),
    });
    await must("PUT", `/repos/${repo}/contents/gate.txt`, {
      message: "Oil the gate",
      branch: "gate",
      content: Buffer.from("Oil it monthly.\n").toString("base64"),
    });
    const pull = String(
      field(
        await must("POST", `/repos/${repo}/pulls`, {
          title: "Oil the gate",
          head: "gate",
          base: "main",
        }),
        "number",
      ),
    );
    step("keeps an issue open while others change it");
    await keepsUp("issues", issue);
    step("keeps a pull request open while others change it");
    await keepsUp("pull", pull);

    step("types an @");
    await page.goto(`${base}/${repo}/issues/${issue}`);
    const text = page.locator("[data-md-people] textarea").last();
    const list = page.locator(".suggest-first:not([hidden])");
    for (const [name, word, words] of [
      ["more", "@", "Type to find more"],
      ["nobody", "@photo", "Nobody found here for “photo”"],
    ] as const) {
      await text.fill("");
      await press(text);
      await page.keyboard.type(word, { delay: 30 });
      await list.getByText(words).waitFor({ timeout: 15_000 });
      check(`after ${word}, it says ${words}`, true);
      await list.getByText(words).scrollIntoViewIfNeeded();
      await both(`at-${name}`);
    }
    step("asks an agent at work to look");
    computer = await playComputer(w, me, "reef-desk");
    await computer.start(nameOf(1));
    await page.goto(`${base}/${repo}/issues/${issue}`);
    await text.fill(`@${agent(1)} The gate sticks at low tide.`);
    await press(page.getByRole("button", { name: "Comment", exact: true }));
    const heard = page.locator(".comment-heard").last();
    await heard.waitFor({ timeout: 60_000 });
    const said = await page.locator(".comment-who").last().innerText();
    check(
      "the comment says whom it asked, without a now",
      said.includes("to look") && !said.includes("to look now"),
      said,
    );
    await heard.scrollIntoViewIfNeeded();
    await both("comment-sent");
  } finally {
    step("takes away what was made");
    for (const name of agents) {
      const r = await api("POST", `/users/${me}/${name}/retire`);
      check(`${name} is retired`, r.status < 300, r.status);
    }
    if (made) {
      const r = await api("DELETE", `/repos/${repo}`);
      check("the repository is deleted", r.status < 300, r.status);
    }
    await computer?.remove();
  }
}
