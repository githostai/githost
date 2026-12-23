// A walk, not a test: an agent on githost's own machine runs what its repository's `ask` rule covers (githost#918).
// It's refused, its person is asked on githost, and the agent goes on and falls asleep. The yes wakes it, and the same
// command runs once. Then a no with words, a question asked in a subfolder and answered while the agent sleeps, and a
// yes taken back. githost, its gateway, the image, githost-runner, the plugin and Claude Code are the real ones.
// The model is made up (made-up-model.ts): it does what a message's CALL lines say.
//
//   docker build --target agent -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     WALK_IDLE_SECS=45 GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-kept-yes.ts      (Linux, away.ts)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startModel } from "../../plugins/githost/test/made-up-model.ts";
import { withoutRules } from "../../plugins/githost/test/terminal.ts";
import { arr, obj, str } from "../api/types.ts";

const COMMAND = "sh deploy.sh";
const NO = "Not before the release is out.";

const model = await startModel();
// Read as walk-machine.ts starts its githost, so before it's loaded. Claude Code can't say on a made-up key whether a
// data rule applies, and the plugin then sends nothing, so that one answer is made up too.
process.env["GITHOST_CLAUDE_API"] = model.url;
process.env["GITHOST_AGENT_PLUGIN"] = withoutRules(
  join(import.meta.dirname, "../../plugins/githost"),
  mkdtempSync(join(tmpdir(), "walk-kept-yes-")),
);
const { machineWalk } = await import("./walk-machine.ts");

/** The model is told by each call's words which it has made, so each has a description of its own. */
let calls = 0;
const call = (command: string): string =>
  `CALL Bash ${JSON.stringify({ command, description: `Step ${String(++calls)}` })}`;

await machineWalk(
  async (w) => {
    const at = `/users/${encodeURIComponent(w.agent)}`;
    const api = async (
      method: string,
      path: string,
      body?: unknown,
    ): Promise<unknown> => {
      const res = await fetch(`${w.base}/api/v3${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${w.token}`,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      if (!res.ok)
        throw new Error(`${method} ${path}: ${String(res.status)} ${text}`);
      return text === "" ? null : JSON.parse(text);
    };
    const holds = (what: string, ok: boolean, saw: unknown): void => {
      w.step(`${ok ? "yes" : "NO"}: ${what}`, saw ?? "");
      if (!ok) w.fail(what);
    };
    const until = async (
      what: string,
      secs: number,
      is: () => boolean | Promise<boolean>,
    ): Promise<void> => {
      const began = Date.now();
      while (!(await is())) {
        if (Date.now() - began > secs * 1000) throw new Error(`never: ${what}`);
        await sleep(1000);
      }
      console.log(
        `  ${what}: after ${String(Math.round((Date.now() - began) / 1000))} s`,
      );
    };

    const asked = async (): Promise<Record<string, unknown>[]> =>
      arr(obj(await api("GET", `${at}/questions`))["open"]).map((q) => obj(q));
    const ended = async (id: string): Promise<unknown> =>
      arr(obj(await api("GET", `${at}/questions`))["ended"])
        .map((q) => obj(q))
        .find((q) => q["id"] === id)?.["ended"];
    const seen = new Set<string>();
    /** The next question that's new, once it's there. */
    const question = async (): Promise<Record<string, unknown>> => {
      let q: Record<string, unknown> | undefined;
      await until("a question is asked", 180, async () => {
        q = (await asked()).find((one) => !seen.has(String(one["id"])));
        return q !== undefined;
      });
      if (q === undefined) throw new Error("no question");
      seen.add(str(q["id"], "a question's id"));
      return q;
    };
    const answer = (
      q: Record<string, unknown>,
      said: "yes" | "no" | "back",
      words?: string,
    ): Promise<unknown> =>
      api("POST", `${at}/questions/${String(q["id"])}/answer`, {
        digest: q["digest"],
        answer: said,
        ...(words === undefined ? {} : { words }),
      });
    const tell = (text: string): Promise<unknown> =>
      api("POST", `${at}/messages`, { text });
    const heard = (words: string): boolean =>
      model.asked.some((a) => a.includes(JSON.stringify(words).slice(1, -1)));
    /** Each run of the command, by the folder it ran in: kept in the clone, which outlasts a sleep. */
    const ran = async (): Promise<string> =>
      (await w.inside(`cat ${inClone}/.git/deployed 2>/dev/null || true`)).out;
    const state = async (): Promise<string> =>
      (
        await w.cs(
          ...["view", "-c", w.codespace, "--json", "state", "-q", ".state"],
        )
      ).out;
    const asleep = (): Promise<void> =>
      until(
        "its machine sleeps",
        600,
        async () => (await state()) === "Shutdown",
      );

    // 1. Refused, and asked on githost.
    const first = await question();
    holds("the question is one nothing waits on", first["held"] === false, {
      ...first,
      digest: undefined,
    });
    holds(
      "it says the command and the repository's rule",
      JSON.stringify(first["input"]).includes(COMMAND) &&
        String(first["rule"]).includes("deploy"),
      first["rule"],
    );
    holds(
      "the agent is told that its person was asked",
      heard("so your person has been asked on githost"),
      "",
    );
    const inClone = String(first["folder"]);
    holds("it was asked in the clone", inClone.endsWith("/shop"), inClone);

    // 2. A sleep, a yes, and the same step in other words.
    await asleep();
    await answer(first, "yes");
    await until("the agent hears the yes", 240, () => heard("Allowed, once"));
    await tell(call(COMMAND));
    await until("the command runs", 240, async () => (await ran()) !== "");
    holds("it ran once, in the clone", (await ran()) === inClone, await ran());
    await until(
      "githost hears that it ran",
      60,
      async () => (await ended(String(first["id"]))) === "allowed",
    );

    // 3. A third time is asked about as new, and refused with words.
    await tell(call(COMMAND));
    const third = await question();
    holds("it's a question of its own", third["id"] !== first["id"], "");
    await answer(third, "no", NO);
    await until("the agent hears the no", 240, () => heard(NO));
    holds("it hasn't run again", (await ran()) === inClone, await ran());

    // 4. Asked in a subfolder, and answered while its machine sleeps.
    await tell([call("cd docs"), call(`sh ../deploy.sh`)].join("\n"));
    const below = await question();
    console.log(`  asked in ${String(below["folder"])}`);
    await asleep();
    await answer(below, "yes");
    await until("the agent hears that yes", 240, () =>
      heard("tomorrow: `sh ../deploy.sh`"),
    );
    await tell(call("pwd > /tmp/woke-in"));
    let woke = "";
    await until("it says where it woke", 240, async () => {
      woke = (await w.inside("cat /tmp/woke-in 2>/dev/null || true")).out;
      return woke !== "";
    });
    w.step("the folder it woke in", woke);
    if (woke !== below["folder"])
      await tell(call(`cd ${String(below["folder"])}`));
    await tell(call(`sh ../deploy.sh`));
    await until(
      "the command runs there",
      240,
      async () => (await ran()).split("\n").length === 2,
    );
    holds("in its subfolder", (await ran()).endsWith("/docs"), await ran());

    // 5. A yes taken back.
    await tell(call(`cd ${inClone}`));
    await tell(call(COMMAND));
    const last = await question();
    await answer(last, "yes");
    await answer(last, "back");
    await until("the agent hears that it's taken back", 240, () =>
      heard("was taken back"),
    );
    await tell(call(COMMAND));
    const anew = await question();
    holds("it's asked anew", anew["id"] !== last["id"], "");
    holds(
      "and it hasn't run",
      (await ran()).split("\n").length === 2,
      await ran(),
    );
    w.step("how the taken back one ended", await ended(String(last["id"])));

    w.step(
      "what the agent was told, word for word",
      [
        ...new Set(
          model.asked.flatMap(
            (a) =>
              a.match(
                /[^"\\]{0,160}(?:Allowed, once|No to `|was taken back|your person)[^"\\]{0,300}/g,
              ) ?? [],
          ),
        ),
      ]
        .slice(0, 12)
        .join("\n---\n"),
    );
    model.close();
  },
  {
    files: {
      ".claude/settings.json": JSON.stringify({
        permissions: {
          allow: ["Bash"],
          ask: ["Bash(sh deploy.sh:*)", "Bash(sh ../deploy.sh:*)"],
        },
      }),
      "deploy.sh": 'pwd >> "$(git rev-parse --absolute-git-dir)/deployed"\n',
      "docs/index.md": "# Shop\n",
    },
    message: call(COMMAND),
  },
);
