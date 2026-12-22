// What giving a key says, for a repository's keys (repo-keys-ops.ts) and an account's (account-keys-ops.ts).
import { agentsByLogins } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "@githost/rest/deps";

/** The live agent `login`: 422 when there's none, as the key's page says it. */
async function agentOf(
  deps: Deps,
  login: string,
): Promise<{ readonly id: number; readonly ownerId: number }> {
  const agent = (await agentsByLogins(deps.directory, [login])).get(
    login.toLowerCase(),
  );
  if (agent === undefined)
    throw new HttpError({
      status: 422,
      type: "no-agent",
      message: "There's no agent called " + login,
    });
  return agent;
}

/** `until` as a give's body may say it: ms since the epoch, or null for until it's taken away. */
function untilOf(body: unknown): number | null {
  const until =
    typeof body === "object" && body !== null
      ? (Reflect.get(body, "until") as unknown)
      : undefined;
  if (until === undefined || until === null) return null;
  if (typeof until === "number" && Number.isSafeInteger(until)) return until;
  throw new HttpError({
    status: 422,
    type: "validation",
    message: "until: a time in ms, or null",
  });
}

/** Whether an agent given it may pass it to the agents below it: yes unless the body says not. */
function mayPassOnOf(body: unknown): boolean {
  const may =
    typeof body === "object" && body !== null
      ? (Reflect.get(body, "mayPassOn") as unknown)
      : undefined;
  if (may === undefined) return true;
  if (typeof may === "boolean") return may;
  throw new HttpError({
    status: 422,
    type: "validation",
    message: "mayPassOn: true or false",
  });
}

export { agentOf, mayPassOnOf, untilOf };
