// Whether a branch rule set on its settings page holds against real pushes and merges on a deployed githost (githost#401),
// and what Collaborators shows of who can reach it. Two test accounts, each in its own run, at the
// same time: the one named in WALK_OWNER makes the repository and its rule, and the other works in it.
//
//   WALK_MEET=<a new folder> WALK_OWNER=<login> WALK_OTHER=<login> GITHOST_WALK_TOKEN="$(cat <file>)" \
//     node scripts/live.ts --stand-in <login> scripts/walk-rule-holds.ts
//
// They wait for each other through files in WALK_MEET. The repository is public, and is deleted at the end with both
// push tokens. It starts no agent.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "./env.ts";
import type { LiveWalk } from "./live.ts";

export const minutes = 20;

const NAME = "walk-58-rules";

function field(body: unknown, key: string): string {
  const v: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, key)
      : undefined;
  if (typeof v === "string" || typeof v === "number") return String(v);
  throw new Error("no " + key);
}

const need = (name: string): string => {
  const v = env(name);
  if (v === undefined) throw new Error(`${name} isn't set`);
  return v;
};

/** What a refusal said. */
const message = (body: unknown): unknown => {
  const said: unknown = Reflect.get(Object(body), "message");
  return said;
};

interface Push {
  readonly ok: boolean;
  /** git's words, for what githost said. */
  readonly said: string;
}

/** A clone of its own, and pushes from it with a token no argument holds. */
async function clone(
  w: LiveWalk,
  repo: string,
  who: string,
): Promise<{
  git: (...args: string[]) => Promise<Push>;
  change: (text: string) => Promise<void>;
  push: (...args: string[]) => Promise<Push>;
  end: () => Promise<void>;
}> {
  const made = await w.api("POST", "/user/tokens", {
    name: "walk 58 rules",
    permissions: { contents: "write" },
    repositories: [repo],
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  });
  w.check(`${who} has a token to push with`, made.status === 201, made.status);
  const id = field(made.body, "id");
  const secret = field(made.body, "token");
  const at = await mkdtemp(join(tmpdir(), "rule-walk-"));
  const git = (...args: string[]): Promise<Push> =>
    new Promise((done) => {
      execFile(
        "git",
        [
          "-C",
          at,
          "-c",
          `user.name=${who}`,
          "-c",
          "user.email=walk@example.com",
          "-c",
          "credential.helper=",
          "-c",
          'credential.helper=!f() { echo username=x; echo "password=$RULE_WALK_TOKEN"; }; f',
          ...args,
        ],
        {
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_TERMINAL_PROMPT: "0",
            RULE_WALK_TOKEN: secret,
          },
          timeout: 90_000,
        },
        (error, stdout, stderr) => {
          done({ ok: error === null, said: stdout + stderr });
        },
      );
    });
  const got = await git("clone", "-q", `${w.base}/${repo}.git`, ".");
  w.check(`${who} clones it`, got.ok, got.said.slice(0, 300));
  let n = 0;
  return {
    git,
    change: async (text) => {
      n++;
      await writeFile(join(at, `${text.replace(/\W+/g, "-")}.md`), text + "\n");
      await git("add", "-A");
      await git("commit", "-qm", `${text} (${String(n)})`);
    },
    push: (...args) => git("push", "origin", ...args),
    end: async () => {
      await rm(at, { recursive: true, force: true });
      const gone = await w.api("DELETE", `/user/tokens/${id}`);
      w.check(`${who}'s push token is ended`, gone.status < 300, gone.status);
    },
  };
}

/** What githost told git: its own lines and the refusal. */
const told = (p: Push): string[] =>
  p.said
    .split("\n")
    .filter((l) => /^remote:|rejected|error:/.test(l))
    .map((l) => l.trim());

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, api, shot } = w;
  const meet = need("WALK_MEET");
  const owner = need("WALK_OWNER");
  const other = need("WALK_OTHER");
  const repo = `${owner}/${NAME}`;
  const main = `/repos/${repo}/git/refs/heads/main`;
  const isOwner = field((await api("GET", "/user")).body, "login") === owner;
  const who = isOwner ? "the owner" : "the other";

  /** Says a part is done, with what the other needs of it. */
  const say = (what: string, value = ""): Promise<void> =>
    writeFile(join(meet, what), value);
  /** Waits for a part of the other's. Theirs failing ends this one too. */
  const hear = async (what: string): Promise<string> => {
    for (let left = 480; left > 0; left--) {
      if (existsSync(join(meet, what)))
        return await readFile(join(meet, what), "utf8");
      if (existsSync(join(meet, "over")))
        throw new Error("the other run ended early");
      await new Promise((r) => setTimeout(r, 1_000));
    }
    throw new Error("the other run never came to it");
  };
  const words = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const tip = async (): Promise<string> => {
    const r = await api("GET", `/repos/${repo}/commits/main`);
    return field(r.body, "sha");
  };
  const merge = (number: string) =>
    api("PUT", `/repos/${repo}/pulls/${number}/merge`, {
      merge_method: "merge",
    });

  let clones: Awaited<ReturnType<typeof clone>> | undefined;
  let made = false;
  let whole = false;
  try {
    if (isOwner) {
      step("makes the repository");
      const r = await api("POST", "/user/repos", {
        name: NAME,
        description: "A scratch repository for trying branch rules.",
        private: false,
        auto_init: true,
      });
      made = r.status === 201;
      check("the repository is made", made, r.status);
      const asked = await api("PUT", `/repos/${repo}/collaborators/${other}`, {
        permission: "push",
      });
      check("the other is asked in", asked.status < 300, asked.status);
      await say("asked");
      await hear("joined");

      step("reads who can reach it, on Collaborators");
      const people = `${base}/${repo}/settings/access`;
      await page.goto(people);
      const reach = await words();
      check(
        "both are listed, whatever way they came by it",
        reach.includes(owner) && reach.includes(other),
        reach.slice(0, 900),
      );
      for (const [width, colorScheme] of [
        [1440, "light"],
        [1440, "dark"],
        [390, "light"],
        [390, "dark"],
      ] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`collaborators-${String(width)}-${colorScheme}`, true);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.emulateMedia({ colorScheme: "light" });
      await page.goto(`${people}?find=${other.slice(0, 9)}`);
      const list = page.locator("section[aria-labelledby=direct-h]");
      check(
        "Find by login lists only those it's in",
        (await list.getByRole("link", { name: other, exact: true }).count()) >
          0 &&
          (await list
            .getByRole("link", { name: owner, exact: true })
            .count()) === 0,
      );
      await page.goto(`${people}?add=1&login=walk-58-nobody-has-this`);
      await page.locator('#grant button[value="add"]').click();
      await page.getByText("Couldn't save.").waitFor();
      check(
        "a login nobody has is refused by name, and kept in its form",
        (await page.inputValue("#grant-login")) === "walk-58-nobody-has-this",
        (await words()).slice(0, 500),
      );

      step("adds a rule on main from the settings page");
      const rules = `${base}/${repo}/settings/branches`;
      await page.goto(rules);
      await page.fill("#bp-pattern", "main");
      await page.getByRole("button", { name: "Add rule" }).click();
      await page.waitForURL(/branches\/main$/);
      check(
        "force pushes and taking back approvals are on from the start",
        (await page.isChecked('[name="refuseForce"]')) &&
          (await page.isChecked('[name="dismissStale"]')),
      );
      await page.locator('button[name="action"][value="lands"]').click();
      await page.waitForURL(/[?&]done=/);

      step("leaves a change unsaved and presses another part's button");
      await page.goto(`${rules}/main`);
      await page.check('[name="linearHistory"]');
      await page.locator('button[name="action"][value="admins"]').click();
      await page.getByText("Your changes here aren't saved.").waitFor();
      check(
        "it stops, and keeps the tick",
        await page.isChecked('[name="linearHistory"]'),
      );
      await shot("unsaved-1440");
      await page.setViewportSize({ width: 390, height: 844 });
      await shot("unsaved-390");
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.uncheck('[name="linearHistory"]');

      step("saves a login nobody has");
      await page.goto(`${rules}/main`);
      await page.fill("#skip-login", "walk-58-nobody-has-this");
      await page.locator('button[value="skip-account"]').click();
      await page.getByText("Couldn't save.").waitFor();
      check(
        "a refused save says why, by name, and keeps what was typed",
        (await words()).includes("walk-58-nobody-has-this") &&
          (await page.inputValue("#skip-login")) === "walk-58-nobody-has-this",
      );
      await shot("refused-1440");
      await page.goto(`${rules}/main`);
      check(
        "administrators follow the rule to begin with",
        await page.isChecked('[name="enforceAdmins"]'),
      );
      await say("ruled");

      step("pushes as an administrator who follows the rule");
      clones = await clone(w, repo, who);
      const before = await tip();
      await clones.change("An administrator's change");
      const held = await clones.push("main");
      check(
        "following it, an administrator's push to main is refused",
        !held.ok && (await tip()) === before,
        told(held),
      );
      await clones.git("commit", "-q", "--amend", "-m", "Rewritten");
      const forcedHeld = await clones.push("--force", "main");
      check(
        "and a force push",
        !forcedHeld.ok && (await tip()) === before,
        told(forcedHeld),
      );

      step("approves the pull request");
      const pull = await hear("pull");
      const approve = () =>
        api("POST", `/repos/${repo}/pulls/${pull}/reviews`, {
          event: "APPROVE",
          body: "Looks right.",
        });
      const first = await approve();
      check("the owner approves it", first.status === 200, first.status);
      await say("approved");
      await hear("pushed-again");

      step("merges with an approval from before the last push");
      const old = await merge(pull);
      check(
        "a merge on an approval from before a new push is refused",
        old.status >= 400 && old.status < 500,
        { status: old.status, said: message(old.body) },
      );
      await page.goto(`${base}/${repo}/pull/${pull}`);
      console.log("the pull request's page:", (await words()).slice(0, 2_500));
      await shot("stale-approval-1440", true);

      step("approves again and merges");
      await approve();
      const landed = await merge(pull);
      check("approved again, it merges", landed.status === 200, landed.status);
      await say("merged");

      step("lets administrators skip the rule, on its page");
      await page.goto(`${rules}/main`);
      await page.uncheck('[name="enforceAdmins"]');
      await page.locator('button[name="action"][value="admins"]').click();
      await page.waitForURL(/[?&]done=/);
      await clones.git("fetch", "-q", "origin");
      await clones.git("reset", "-q", "--hard", "origin/main");
      await clones.change("An administrator skipping the rule");
      const skipped = await clones.push("main");
      check(
        "with the box off, an administrator's push lands",
        skipped.ok,
        told(skipped),
      );
      await clones.git("commit", "-q", "--amend", "-m", "Rewritten, skipping");
      const forced = await clones.push("--force", "main");
      check("and a force push, as the page says", forced.ok, told(forced));
      await say("skipping");
      await hear("still-held");

      step("has administrators follow it again");
      await page.goto(`${rules}/main`);
      await page.check('[name="enforceAdmins"]');
      await page.locator('button[name="action"][value="admins"]').click();
      await page.waitForURL(/[?&]done=/);
      await clones.change("Once more");
      const again = await clones.push("main");
      check("the box on again, refused again", !again.ok, told(again));
    } else {
      step("joins the repository");
      await hear("asked");
      const list = await api("GET", "/user/repository_invitations");
      const mine: unknown = Array.isArray(list.body)
        ? list.body.find(
            (i: unknown) =>
              Reflect.get(
                Object(Reflect.get(Object(i), "repository")),
                "full_name",
              ) === repo,
          )
        : undefined;
      const joined = await api(
        "PATCH",
        `/user/repository_invitations/${field(mine, "id")}`,
      );
      check("the other joins", joined.status === 204, joined.status);
      await say("joined");
      await hear("ruled");

      step("pushes straight to main, and by force");
      clones = await clone(w, repo, who);
      const before = await tip();
      await clones.change("Straight to main");
      const plain = await clones.push("main");
      check(
        "somebody who writes can't push to main",
        !plain.ok && (await tip()) === before,
        told(plain),
      );
      await clones.git("commit", "-q", "--amend", "-m", "By force");
      const forced = await clones.push("--force", "main");
      check(
        "nor by force",
        !forced.ok && (await tip()) === before,
        told(forced),
      );
      const rest = await api("PATCH", main, { sha: before, force: true });
      check("nor over REST", rest.status >= 400, rest.status);

      step("opens a pull request");
      await clones.git("checkout", "-q", "-b", "lamp");
      const up = await clones.push("lamp");
      check("another branch takes the push", up.ok, told(up));
      const pull = await api("POST", `/repos/${repo}/pulls`, {
        title: "Mend the lamp",
        body: "The lamp by the door.",
        head: "lamp",
        base: "main",
      });
      const number = field(pull.body, "number");
      const early = await merge(number);
      check(
        "it can't merge without an approval",
        early.status >= 400 && early.status < 500,
        early.status,
      );
      await say("pull", number);
      await hear("approved");
      await clones.change("One more thing after the approval");
      const later = await clones.push("lamp");
      check("a push after the approval lands on it", later.ok, told(later));
      await say("pushed-again");
      await hear("skipping");

      step("pushes to main while administrators may skip the rule");
      await clones.git("fetch", "-q", "origin");
      await clones.git("checkout", "-q", "-B", "main", "origin/main");
      await clones.change("Not an administrator");
      const held = await clones.push("main");
      check(
        "administrators skipping it lets nobody else push",
        !held.ok,
        told(held),
      );
      await say("still-held");
    }
    whole = true;
  } finally {
    step("deletes what it made");
    if (!whole) await say("over");
    await clones?.end();
    if (made) {
      const gone = await api("DELETE", `/repos/${repo}`);
      check("the repository is deleted", gone.status === 204, gone.status);
    }
  }
}
