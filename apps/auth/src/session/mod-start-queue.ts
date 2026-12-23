// The session aspect's consumer of githost-mod-start (backend-queue): a repository's mod asked to
// start an agent (register.ts's `$.start`; lib's Inbound, since repo never calls auth). Per message,
// 2 calls: the agent's Account starts it or says why not (POST /session/mod), and the answer goes to
// the repository, which records it on the hook's run (POST /push-hooks/start-answer). Acked once the
// answer has gone; a repeat is answered as the first was, so a retry starts nothing twice. Retried
// for over two hours (queue-retry.ts startDelay), then dead-lettered, and whoever asked is told (repo's dead-queue.ts). An assign-start (program#393 J4) is 1: the
// agent's Account starts it or tells the assigner why not (POST /session/assign), answering no one. A
// message-start (githost#813) is 1 too (POST /session/first), and so is an asked-start (githost#870; POST
// /session/asked).
import type { MessageBatch } from "@cloudflare/workers-types";
import * as Inbound from "@githost/lib/inbound";
import * as PushHooksClient from "@githost/repo/pushhooks-client";
import type { Env } from "../cloudflare.ts";
import { startDelay } from "../queue-retry.ts";
import { signService } from "../sign.ts";
import { consume } from "./session-queue.ts";
import * as SessionClient from "./session-client.ts";

/** One githost-mod-start message: started or refused at the agent, then answered on the run. */
async function modStartOne(
  env: Env,
  message: Inbound.ModStartMessage,
): Promise<void> {
  const rid = crypto.randomUUID();
  const asked = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "mod-start",
    aud: ["auth"],
    acting: { for: message.agentId },
    rid,
  });
  const answer = await SessionClient.startByMod(
    { AccountDomain: env.AccountDomain, token: asked },
    { accountId: message.agentId },
    message,
  );
  const told = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "pushhooks/start",
    aud: ["repo"],
    acting: { for: message.agentId },
    rid,
  });
  await PushHooksClient.startAnswer(
    { RepoDomain: env.RepoDomain, token: told },
    message.repo.repoId,
    answer,
  );
}

/** One assign-start: started or refused at the agent, which tells the assigner if it can't (program#393 J4). */
async function assignStartOne(
  env: Env,
  message: Inbound.AssignStartMessage,
): Promise<void> {
  const asked = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "assign-start",
    aud: ["auth"],
    acting: { for: message.agentId },
    rid: crypto.randomUUID(),
  });
  await SessionClient.startByAssign(
    { AccountDomain: env.AccountDomain, token: asked },
    { accountId: message.agentId },
    message,
  );
}

/** One message-start: started at the agent if it has never been at work, else left as it is (githost#813). */
async function messageStartOne(
  env: Env,
  message: Inbound.MessageStartMessage,
): Promise<void> {
  const asked = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "message-start",
    aud: ["auth"],
    acting: { for: message.agentId },
    rid: crypto.randomUUID(),
  });
  await SessionClient.startByMessage(
    { AccountDomain: env.AccountDomain, token: asked },
    { accountId: message.agentId },
    message,
  );
}

/** One asked-start: a start by hand that waited, tried again at the agent (githost#870). */
async function askedStartOne(
  env: Env,
  message: Inbound.AskedStartMessage,
): Promise<void> {
  const asked = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "asked-start",
    aud: ["auth"],
    acting: { for: message.agentId },
    rid: crypto.randomUUID(),
  });
  await SessionClient.startAsked(
    { AccountDomain: env.AccountDomain, token: asked },
    { accountId: message.agentId },
    message,
  );
}

type StartMessage =
  | Inbound.AskedStartMessage
  | Inbound.ModStartMessage
  | Inbound.AssignStartMessage
  | Inbound.MessageStartMessage;

function startOne(env: Env, m: StartMessage): Promise<void> {
  switch (m.kind) {
    case "mod-start":
      return modStartOne(env, m);
    case "assign-start":
      return assignStartOne(env, m);
    case "message-start":
      return messageStartOne(env, m);
    case "asked-start":
      return askedStartOne(env, m);
  }
}

/** githost-mod-start's batch. */
async function consumeModStarts(
  env: Env,
  batch: MessageBatch<unknown>,
): Promise<void> {
  await consume(
    env,
    batch,
    (v): v is StartMessage =>
      Inbound.isModStartMessage(v) ||
      Inbound.isAssignStartMessage(v) ||
      Inbound.isMessageStartMessage(v) ||
      Inbound.isAskedStartMessage(v),
    startOne,
    undefined,
    startDelay,
  );
}

export {
  askedStartOne,
  assignStartOne,
  consumeModStarts,
  messageStartOne,
  modStartOne,
};
