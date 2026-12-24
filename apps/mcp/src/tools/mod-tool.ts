// try_mod: what one of a repository's mods would do about an event, on its schedule or over its past, with nothing
// done (githost#880), as POST …/mods/try answers it, on S(mcp, collab) for the caller's seal. An agent has no
// token of its own to send that route, and most mods are written by agents. The Repo decides who may, and says what's
// wrong with what was asked.
import { tryModIn } from "@githost/rest/pushhooks";
import {
  COLLAB_PURPOSE,
  S,
  WRITE_ONCE,
  collab,
  isResult,
  repoName,
  resolve,
} from "./collab-kit.ts";
import { badArguments, object, str, toolResult, type Tool } from "./tool.ts";

const tryMod: Tool = {
  name: "try_mod",
  title: "Try a mod",
  description:
    "What a repository's mod (a file in `.githost/mods/`) would do, with nothing done: send its `code` before you commit it, a branch (`ref`) with `file`, or `file` alone for the one running. Answers each hook's outcome, comments, notices, refusal and calls, or why it wouldn't run. Guide: docs/using/mods.",
  inputSchema: object(
    {
      repo: S.repo,
      file: {
        type: "string",
        description: "As triage.ts.",
      },
      code: { type: "string" },
      ref: { type: "string" },
      hook: {
        type: "string",
        description: "Only this hook. Needed for one with `fetch`.",
      },
      with_payload: {
        type: "boolean",
        description:
          "Add `payload`: `e` as the hook saw it, others' words unchanged.",
      },
      on: {
        type: "object",
        description:
          '`{"event": "issues.labeled", "number": 12, "by": "ana", "payload": {"label": {"name": "bug"}}}`, all but `event` optional: the newest such event, or a made-up one, `by` anyone. `{"head": "my-branch", "ref": "main"}`: that push, for a mod that refuses pushes too. `{"files": [{"path": "a.md", "text": "…"}]}`: one that adds these, made up. `{"schedule": true}`. `{"past": {"days": 30}}`: what it would have done; go on with `before`, the last `next`.',
      },
    },
    ["repo", "on"],
  ),
  annotations: { title: "Try a mod", ...WRITE_ONCE },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the trial.
  bound: 2,
  // It changes nothing, and runs somebody's code: metered as a write, as REST's is.
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const asked = {
      file: str(a, "file"),
      code: str(a, "code"),
      ref: str(a, "ref"),
      hook: str(a, "hook"),
      on: a.on,
    };
    const { payload, ...said } = await ctx.call("repo", (token) =>
      tryModIn(collab(ctx, token), names.repo.id, asked),
    );
    // Most of the answer, and seldom what was asked: a caller pays for each word of it.
    return toolResult(
      false,
      a.with_payload === true ? { ...said, payload } : said,
    );
  },
};

export { tryMod };
