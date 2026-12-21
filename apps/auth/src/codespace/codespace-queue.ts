// `codespace-look` on githost-member-left (agents-queue.ts has the batch): what repo's Tenant says when
// somebody's access to a repository may have changed. The person's Account asks the rule again (1 call).
import type * as Inbound from "@githost/lib/inbound";
import { HttpError } from "@githost/lib/http-error";
import type { Env } from "../cloudflare.ts";
import { signService } from "../sign.ts";
import * as CodespaceClient from "./codespace-client.ts";

async function lookOne(
  env: Env,
  message: Inbound.CodespaceLookMessage,
): Promise<void> {
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "codespace-look",
    aud: ["auth"],
    acting: { for: message.accountId },
    rid: crypto.randomUUID(),
  });
  try {
    await CodespaceClient.look(
      { AccountDomain: env.AccountDomain, token },
      { accountId: message.accountId },
      message.codespaceId,
    );
  } catch (error) {
    // Deleted since: nothing is left to ask about.
    if (!(error instanceof HttpError && error.status === 404)) throw error;
  }
}

export { lookOne };
