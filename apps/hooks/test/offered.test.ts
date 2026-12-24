// What the mods a repository is offered do (apps/web/src/content/mods), each run as githost runs it: the ones on an
// event. The one on a schedule reads githost as it runs, and two judge a push, so tests/system/hooks.test.ts has them.
import { deepStrictEqual, ok } from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { pathToFileURL } from "node:url";
import { sandboxRuntime, type ProgramModule } from "../src/sandbox.ts";
import { EVENTS } from "../src/types.ts";

const FOLDER = join(import.meta.dirname, "../../../apps/web/src/content/mods");

/** What the offered mod `name` asks for on `event`, with `payload`. */
async function on(
  name: string,
  event: string,
  payload: Record<string, unknown>,
): Promise<unknown> {
  const page = readFileSync(join(FOLDER, `${name}.md`), "utf8");
  const code = /^```ts\n([\s\S]*?)^```$/m.exec(page)?.[1];
  ok(code !== undefined, name);
  const file = join(mkdtempSync(join(tmpdir(), "offered-")), `${name}.ts`);
  writeFileSync(file, code.replace("your-agent", "mona/fixer"));
  const mod = (await import(pathToFileURL(file).href)) as ProgramModule;
  const runtime = sandboxRuntime(EVENTS);
  const made = (await runtime.register(mod)) as { hooks?: unknown[] };
  ok(made.hooks?.length === 1, JSON.stringify(made));
  const did = (await runtime.event(mod, {
    event,
    key: "k",
    payload,
    hooks: [0],
  })) as { runs: { outcome: string; effects?: unknown }[] };
  ok(did.runs[0]?.outcome === "pass", JSON.stringify(did));
  return did.runs[0].effects ?? [];
}

void it("asks for more only of somebody outside who said too little", async () => {
  const issue = (
    body: string | null,
    author_association = "NONE",
    title = "It stops",
  ) => ({
    action: "opened",
    issue: { number: 4, title, body, author_association },
  });
  const asked = (effects: unknown): number =>
    Array.isArray(effects) ? effects.length : -1;
  const said =
    "I ran it twice on a new laptop, and both times it stopped after the second step with no error at all.";
  deepStrictEqual(
    await Promise.all(
      [
        issue(null),
        issue("help"),
        issue(`## What happened\n\n<!-- ${said} -->\n`),
        issue(said),
        issue(null, "MEMBER"),
        // Somebody who said it all in the title isn't asked again (githost#881).
        issue(null, "NONE", "Does this run on Windows?"),
        issue("", "NONE", "Windows でも動きますか？"),
        issue(
          "It leads to a page that isn't there.",
          "NONE",
          "The guide's link to the API",
        ),
      ].map(async (p) => asked(await on("ask-for-more", "issues.opened", p))),
    ),
    [1, 1, 1, 0, 0, 0, 0, 0],
  );
});

void it("starts the agent for a build that failed on the default branch, and no other", async () => {
  const run = (conclusion: string, head_branch: string) => ({
    action: "completed",
    repository: { default_branch: "main" },
    workflow_run: {
      name: "Tests",
      conclusion,
      head_branch,
      html_url: "https://githost.ai/a/b/actions/runs/1",
    },
  });
  const [broke, topic, passed] = await Promise.all(
    [
      run("failure", "main"),
      run("failure", "topic"),
      run("success", "main"),
    ].map((p) => on("fix-the-build", "workflow_run.completed", p)),
  );
  ok(
    JSON.stringify(broke).includes(
      "Tests failed on main: https://githost.ai/a/b/actions/runs/1",
    ),
    JSON.stringify(broke),
  );
  deepStrictEqual([topic, passed], [[], []]);
});
