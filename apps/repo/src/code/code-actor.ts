// The code aspect's queued work: `code/front`, the front page's answers worked out for the default
// branch's latest commit (code-front.ts).
import { failureLine } from "@githost/lib/failure-line";
import type * as Queue from "@githost/lib/queue";
import { LISTED_MOST } from "../packs/jobs-table.ts";
import type * as Repo from "../repo/repo.ts";
import * as CodeFront from "./code-front.ts";
import { codeGrant, headTip } from "./code-ops.ts";

type CodeMessage = CodeFront.Message;

/**
 * code/front: each of the page's reads that isn't kept, asked of the engine at the branch's latest
 * commit. One try: a failure is logged, and whoever reads next fills what's missing.
 */
async function front(context: Repo.Context): Promise<void> {
  const { sql } = context;
  const commit = context.entity.state === "live" ? headTip(context) : undefined;
  if (commit === undefined) return;
  const wanted = CodeFront.missing(sql, commit);
  if (wanted.length === 0) return;
  try {
    const grant = await codeGrant(context, null, "code", null, [commit]);
    for (const asked of wanted)
      await CodeFront.fill(
        sql,
        asked,
        () => headTip(context),
        (params) =>
          context.ports.engine.code<unknown>(grant, asked.action, params),
      );
  } catch (error) {
    console.warn(
      failureLine(
        `code: r${String(context.entity.repoId)} front page not worked out`,
        error,
      ),
    );
  }
}

/** `code/front`: the aspect's one message. */
async function receiveCodeMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  _message: CodeMessage,
): Promise<void> {
  await front(access.context);
}

const codePolicies: Queue.Policies<CodeMessage> = {
  "code/front": {
    kind: "may-be-dropped",
    why: "The front page's answers for the default branch's latest commit, so opening the repository needs no engine. Queued to wait until the branch is quiet. Lost or failed, it isn't tried again, which would keep an engine awake for nobody: the next read asks the engine and fills it. One engine call for each of the page's 4 reads.",
    cost: 4,
    // Its 4 rows read, the branch, and the packs the grant names. Written: the 4 rows, each with its key's
    // index entry the first time (8), and this message off the queue.
    rows: { read: 40 + LISTED_MOST, written: 9 },
  },
};

export type { CodeMessage as Message };
export { codePolicies as policies, receiveCodeMessage as receive };
