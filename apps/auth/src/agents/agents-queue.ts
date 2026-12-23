// The agents aspect's Workers Queue consumer (backend-queue): githost-member-left, what repo's Tenant
// tells Account when a member leaves an organization or an owner becomes a member (lib's Inbound; repo
// tells auth by queue). Per
// message the organization's Account starts its walk (POST /agents/member-left or /agents/owner-demoted, 1 call), which
// ends the tokens the member made for its agents on its own queue. A lost message would leave them working, so a
// failed one is tried for days (session-queue.ts's Kept).
import type { MessageBatch } from "@cloudflare/workers-types";
import * as Inbound from "@githost/lib/inbound";
import type { Env } from "../cloudflare.ts";
import { consume } from "../session/session-queue.ts";
import { signService } from "../sign.ts";
import { lookOne } from "../codespace/codespace-queue.ts";
import * as AgentsClient from "./agents-client.ts";

/** One githost-member-left message, a leaving or a demotion: the organization's Account starts the walk. */
async function memberLeftOne(
  env: Env,
  message: Inbound.MemberLeftMessage | Inbound.OwnerDemotedMessage,
): Promise<void> {
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "member-left",
    aud: ["auth"],
    acting: { for: message.memberId },
    rid: crypto.randomUUID(),
  });
  await AgentsClient.memberLeft(
    { AccountDomain: env.AccountDomain, token },
    { accountId: message.orgId },
    message.kind === "member-left" ? "left" : "demoted",
    { memberId: message.memberId, at: message.at },
  );
}

/** What a message is, by its ids. */
const names = (
  m:
    | Inbound.MemberLeftMessage
    | Inbound.OwnerDemotedMessage
    | Inbound.CodespaceLookMessage,
): string =>
  m.kind === "codespace-look"
    ? `who may use a codespace not asked yet: account ${String(m.accountId)}, codespace ${m.codespaceId}`
    : `${m.kind} not told yet: organization ${String(m.orgId)}, member ${String(m.memberId)}`;

/** Any of the queue's messages, by its kind. */
async function handleOne(
  env: Env,
  message:
    | Inbound.MemberLeftMessage
    | Inbound.OwnerDemotedMessage
    | Inbound.CodespaceLookMessage,
): Promise<void> {
  if (message.kind === "codespace-look") await lookOne(env, message);
  else await memberLeftOne(env, message);
}

/** githost-member-left's batch. */
async function consumeMemberLeft(
  env: Env,
  batch: MessageBatch<unknown>,
): Promise<void> {
  await consume(env, batch, Inbound.isMemberLeftMessage, handleOne, {
    names,
    what: (m) => ({
      kind: m.kind,
      accountId: m.kind === "codespace-look" ? m.accountId : m.orgId,
      again: m.again === true,
    }),
  });
}

export { consumeMemberLeft, memberLeftOne };
