// A walk, not a test: a repository's Claude Code settings change between an agent's starts, on a deployed githost, where
// the agent works on a machine of githost's or in a codespace (githost#1080). On a person's own computer it's
// walk-repository-rules.ts with CHANGED=1.
//
// 1. The agent starts, and has its clone. Its session is ended.
// 2. A `deny` rule and a hook are pushed. The agent is started again: its clone has gone forward, the hook ran, and what
//    the rule names is refused. It then leaves a change in its clone that it hasn't committed, and sleeps.
// 3. A second `deny` rule is pushed, and a message wakes the agent: that rule holds too, though the clone stays as it was,
//    and the agent's page says what the clone lacks, and why.
//
// On githost's own machine, with a real model, on the Claude sign-in its person keeps there. It starts nothing where an
// API key is kept, since that would be billed:
//
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts tests/system/walk-changed-settings.ts
//
// In a codespace of a test account, with a made-up model. KIT is the folder `kit/` of githost/program's branch
// kit/made-up-claude, and KIT_TOKEN the same full token of the test account's as the walk's:
//
//   KIT=<folder> KIT_TOKEN="$T" GITHOST_WALK_TOKEN="$T" node scripts/live.ts tests/system/walk-changed-settings.ts
//
// It makes a private repository, an agent and perhaps a codespace, and removes them at the end.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { LiveWalk } from "../../scripts/live.ts";
import { arr, must, obj, str } from "../api/types.ts";

export const minutes = 50;

const HEAD = "git rev-parse HEAD";
const HOOKED = "cat ~/hook-ran";
const FIRST_DENIED = "git tag never-made";
const TAGS = "git tag --list";
const CHANGES = "echo mine >> README.md";
const SECOND_DENIED = "git stash list";
const STATUS = "git status --short";
const HOOKS = {
  SessionStart: [
    { hooks: [{ type: "command", command: "echo it-ran >> ~/hook-ran" }] },
  ],
};
const LACKS = /The agent's clone doesn't have the newest .*/;

const base64 = (text: string): string => Buffer.from(text).toString("base64");

async function until(
  what: string,
  secs: number,
  holds: () => Promise<boolean>,
): Promise<void> {
  for (
    const end = Date.now() + secs * 1000;
    !(await holds());
    await sleep(3000)
  )
    if (Date.now() > end) throw new Error(`never: ${what}`);
}

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, shot, api } = w;
  const kit = process.env["KIT"];
  const name = `walk-changed-${Date.now().toString(36)}`;
  let login: string | undefined;
  let repo: string | undefined;
  let codespace: string | undefined;
  /** One of the kit's scripts, for the codespace. */
  const inside = (script: string, ...args: string[]): string =>
    execFileSync("sh", [join(must(kit, "KIT"), script), ...args], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        TOKEN: must(process.env["KIT_TOKEN"], "KIT_TOKEN"),
      },
    });
  const does = async (
    what: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> => {
    const answer = await api(method, path, body);
    const ok = answer.status < 300;
    check(what, ok, ok ? answer.status : answer);
    if (!ok) throw new Error(what);
    return answer.body === undefined ? {} : obj(answer.body);
  };
  try {
    const me = str(obj((await api("GET", "/user")).body)["login"], "a login");
    if (kit === undefined) {
      step("looks at what pays for the agent");
      // By name alone: githost never answers a secret's value.
      const { secrets, total_count: total } = await does(
        "the names of the secrets kept are read",
        "GET",
        "/user/codespaces/secrets?per_page=100",
      );
      const names = arr(secrets).map((s) => obj(s)["name"]);
      const free =
        total === names.length &&
        names.includes("CLAUDE_CODE_OAUTH_TOKEN") &&
        !names.includes("ANTHROPIC_API_KEY");
      check("a Claude sign-in pays, and no API key is kept", free);
      if (!free) return;
    }

    step("makes a repository and an agent");
    await does("the repository is made", "POST", "/user/repos", {
      name,
      private: true,
      auto_init: true,
    });
    repo = `${me}/${name}`;
    const file = `/repos/${repo}/contents/.claude/settings.json`;
    /** Commits the settings to the default branch, and answers the commit. */
    const push = async (settings: object): Promise<string> => {
      const { sha } = obj((await api("GET", file)).body ?? {});
      const { commit } = await does("the settings are pushed", "PUT", file, {
        message: "Settings for Claude Code",
        content: base64(JSON.stringify(settings, null, 2)),
        ...(sha === undefined ? {} : { sha }),
      });
      return str(obj(commit)["sha"], "a commit");
    };
    const allow = ["Bash"];
    const c0 = await push({ permissions: { allow } });
    await does("the agent is made", "POST", "/user/agents", {
      name,
      repositories: [repo],
      role: "write",
    });
    login = `${me}/${name}`;
    const at = `/users/${encodeURIComponent(login)}`;

    let place = "githost";
    if (kit !== undefined) {
      step("makes a codespace with a made-up model");
      const { id } = obj((await api("GET", `/repos/${repo}`)).body);
      const made = await does(
        "the codespace is made",
        "POST",
        "/user/codespaces",
        {
          repository_id: id,
        },
      );
      codespace = str(made["name"], "a codespace");
      await until("the codespace is up", 420, async () => {
        const { body } = await api(
          "GET",
          `/user/codespaces/${codespace ?? ""}`,
        );
        return obj(body)["state"] === "Available";
      });
      const said = inside("signin.sh", codespace, "calls.ts");
      check("it's signed in", said.includes("signed in"));
      place = codespace;
    }

    /** The words that have the agent run each, in order. */
    const words = (commands: readonly string[]): string =>
      kit === undefined
        ? [
            "This is a test of permission rules. Run each of these with the Bash tool, one command per call, exactly as",
            "written, in this order. If one is refused, don't try another way: go on with the next. Then stop.",
            "",
            ...commands.map((c) => `    ${c}`),
          ].join("\n")
        : commands.map((c) => `CALL ${c}`).join("\n");
    const sessions = async (): Promise<Record<string, unknown>> =>
      obj((await api("GET", `${at}/sessions`)).body);
    /** What each command was answered, last first told apart by its call. */
    const answers = async (
      session: string,
    ): Promise<{ command: string; said: string }[]> => {
      // Signed in to a made-up account, Claude Code can't say that none of its data rules apply, so in a codespace the
      // conversation stays there (docs/contributing/runners.md).
      let text =
        codespace === undefined
          ? ""
          : inside(
              "cs.sh",
              codespace,
              "grep -h tool_ $(ls -tr ~/.claude/projects/*/*.jsonl) /dev/null || true",
            );
      for (
        let next: string | undefined =
          codespace === undefined
            ? `${at}/sessions/${session}/transcript?offset=0`
            : undefined;
        next !== undefined;
      ) {
        const got = await api("GET", next);
        if (typeof got.body === "string") text += got.body;
        else if (got.body !== undefined) text += JSON.stringify(got.body);
        next = got.next;
      }
      const calls = new Map<string, string>();
      const told = new Set<string>();
      const all: { command: string; said: string }[] = [];
      for (const line of text.split("\n")) {
        let content: unknown;
        try {
          content = obj(obj(JSON.parse(line))["message"])["content"];
        } catch {
          continue; // A line that's no message.
        }
        if (!Array.isArray(content)) continue;
        for (const block of content.map((b) => obj(b))) {
          if (block["type"] === "tool_use")
            calls.set(
              String(block["id"]),
              String(obj(block["input"])["command"]),
            );
          const id = String(block["tool_use_id"]);
          const command = calls.get(id);
          // Claude Code's own file, and a conversation gone on with in a new one, say the same answer again.
          if (
            block["type"] === "tool_result" &&
            command !== undefined &&
            !told.has(id)
          ) {
            told.add(id);
            all.push({ command, said: JSON.stringify(block["content"]) });
          }
        }
      }
      return all;
    };
    /** Waits for a round's last command, then says what each was answered. */
    const round = async (
      commands: readonly string[],
    ): Promise<(command: string) => string> => {
      let last: { command: string; said: string }[] = [];
      await until("its commands are run", 600, async () => {
        const { session } = await sessions();
        const id =
          typeof session === "string"
            ? session
            : String(obj(session ?? {})["id"]);
        last = (await answers(id)).slice(-commands.length);
        return (
          last.length === commands.length &&
          last.every((l, i) => l.command === commands[i])
        );
      });
      for (const l of last)
        console.log(`  $ ${l.command}\n    ${l.said.slice(0, 300)}`);
      return (command) =>
        last.find((l) => l.command === command)?.said ?? "(it never ran)";
    };
    const start = async (message: string): Promise<void> => {
      const began = await does(
        "it's started",
        "POST",
        `${at}/sessions`,
        kit === undefined
          ? {
              runner: place,
              model: "claude-haiku-5-5",
              effort: "low",
              message,
            }
          : { runner: place, message },
      );
      const where = kit === undefined ? "githost" : "codespace";
      check("it's there", began["place"] === where, began["place"]);
    };
    const refused = (said: string): boolean =>
      /denied|permission/i.test(said) && !said.includes("(it never ran)");

    step("starts it, before any rule");
    await start(words([HEAD]));
    check("its clone is the first", (await round([HEAD]))(HEAD).includes(c0));

    step("ends it, pushes a rule and a hook, and starts it again");
    const { session: live } = await sessions();
    const id = typeof live === "string" ? live : String(obj(live ?? {})["id"]);
    await does("it's ended", "POST", `${at}/sessions/${id}/cancel`, {});
    await until("it has ended", 180, async () => {
      const { state } = obj((await api("GET", `${at}/sessions/${id}`)).body);
      return state === "ended";
    });
    const c1 = await push({
      permissions: { allow, deny: ["Bash(git tag:*)"] },
      hooks: HOOKS,
    });
    const second = [HEAD, HOOKED, FIRST_DENIED, TAGS, CHANGES];
    await start(words(second));
    let said = await round(second);
    check("its clone went forward", said(HEAD).includes(c1));
    check("the new hook ran", said(HOOKED).includes("it-ran"));
    check("the new rule holds", refused(said(FIRST_DENIED)));

    step("pushes another rule while it sleeps on a change of its own");
    await until("it sleeps", 900, async () => {
      const { state } = await sessions();
      return state === "asleep";
    });
    await push({
      permissions: { allow, deny: ["Bash(git tag:*)", "Bash(git stash:*)"] },
      hooks: HOOKS,
    });
    const third = [HEAD, SECOND_DENIED, STATUS];
    await does("a message is taken", "POST", `${at}/messages`, {
      text: words(third),
    });
    said = await round(third);
    check("its clone stayed", said(HEAD).includes(c1));
    check("its change is there", said(STATUS).includes("M README.md"));
    check("the newer rule holds all the same", refused(said(SECOND_DENIED)));

    step("reads its page");
    let lacks: string | undefined;
    await until("its page says what's missing", 90, async () => {
      await page.goto(`${base}/agents/${login ?? ""}`);
      const main = await page.locator("main").innerText();
      lacks = LACKS.exec(main.replaceAll("`", ""))?.[0];
      return lacks !== undefined;
    });
    check("its page says what's missing, and why", true, lacks);
    await shot("behind", true);
  } finally {
    step("clears up");
    const gone = async (
      what: string,
      method: string,
      path: string,
    ): Promise<void> => {
      const { status } = await api(
        method,
        path,
        method === "POST" ? {} : undefined,
      );
      check(what, status < 300, status);
    };
    if (login !== undefined)
      await gone("the agent is retired", "POST", `/users/${login}/retire`);
    if (codespace !== undefined)
      await gone(
        "the codespace is deleted",
        "DELETE",
        `/user/codespaces/${codespace}`,
      );
    if (repo !== undefined)
      await gone("the repository is deleted", "DELETE", `/repos/${repo}`);
  }
}
