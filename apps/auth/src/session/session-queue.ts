// The session aspect's Workers Queue consumers (backend-queue): what repo tells Account by queue
// (lib's Inbound).
//
// githost-wake: the agent's Inbox has a delivery waiting and nothing takes it (`wake`), something
// took again after one (`took`), nothing has listened for a while (`gone`), or lines only others
// asked for wait (`cover`: let in when a budget covers the agent, POST /session/covered then the
// Inbox's POST /let-in, or else only the messages an owner of its organization wrote, POST /let-in/messages), or a pull request it opened was merged or needs changes (`pull`: 1, POST /goal/pull). Per wake: the agent's Account says whether its session wakes (POST
// /session/wake-check), whoever caused it; then the runner's RunnerQueue gets the wake. ≤ 2 calls a
// message; a took or a gone is 1 (POST /session/heard).
//
// githost-session-moved: a runner moved a session; the agent's Account applies it if its seq is
// newer (POST /session/moved, which tells the agent's Inbox of a move to asleep). A computer whose
// going stopped the agent is back (POST /session/back). A Claude secret was saved, and the agent sleeps for want
// of one (POST /session/claude-saved). 1 call a message.
//
// Each message is acked or retried on its own. A refusal that will answer the same next time (a 4xx: the agent is gone,
// the runner refused) is acked and logged. Anything else (a 408 or 429 among them) is retried after 2, 10, then 30 s, and
// past the queue's max_retries goes to githost-dead (resources.ts), which logs it. So is a message this code can't read:
// in a deploy repo's Worker goes up some seconds before auth's, and what it sends that's new waits for the auth that knows it.
// Work that ends somebody's access is tried for days instead (`Kept`).
//
// The auth Worker's queue() (src/index.ts) routes each batch here by its queue.
import { failureLine } from "@githost/lib/failure-line";
import type { MessageBatch } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import * as InboxClient from "@githost/repo/inbox";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import type { Env } from "../cloudflare.ts";
import { STUCK_FROM, keptDelay, retryDelay } from "../queue-retry.ts";
import { signService } from "../sign.ts";
import * as CodespaceClient from "../codespace/codespace-client.ts";
import * as GoalClient from "../goal/goal-client.ts";
import * as RunnerClient from "../runner/runner-client.ts";
import * as RepoStandsClient from "../repo-stands/repo-stands-client.ts";
import { tellStuckMessage } from "../stuck/stuck-queue.ts";
import * as SessionClient from "./session-client.ts";

/** What one wake message came to (tests read it). */
type WakeOutcome =
  | { readonly woke: string; readonly job: string }
  | { readonly heard: true }
  | { readonly letIn: true }
  | { readonly skipped: string };

/**
 * A refusal that answers the same however often it's asked: acked, not retried. A timeout (408) or
 * a throttle (429) is a 4xx that may pass later, so it's retried.
 */
const isFinal = (error: unknown): error is HttpError =>
  error instanceof HttpError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

/** auth's service seal for a consumer's call, acting for the agent. */
async function sealFor(
  env: Env,
  purpose: string,
  aud: "auth" | "repo",
  agentId: number,
): Promise<string> {
  return await signService({
    keys: env.SERVICE_KEYS,
    purpose,
    aud: [aud],
    acting: { for: agentId },
    rid: crypto.randomUUID(),
  });
}

/** One githost-wake message: judged at the agent, and the wake queued on its runner. */
async function wakeOne(
  env: Env,
  message: Inbound.WakeQueueMessage,
): Promise<WakeOutcome> {
  const ref = { accountId: message.agentId };
  const access = {
    AccountDomain: env.AccountDomain,
    token: await sealFor(env, "inbox/wake", "auth", message.agentId),
  };
  if (
    message.kind === "took" ||
    message.kind === "gone" ||
    message.kind === "gave-up"
  ) {
    await SessionClient.sessionHeard(access, ref, {
      at: message.at,
      ...(message.kind === "gone" ? { gone: true } : {}),
      ...(message.kind === "took" && message.window === true
        ? { window: true }
        : {}),
      ...(message.kind === "gave-up" ? { gaveUp: true } : {}),
    });
    return { heard: true };
  }
  if (message.kind === "pull") {
    const { what, by, repoId, repo, number, at } = message;
    await GoalClient.pullOnGoal(access, ref, {
      what,
      by,
      repoId,
      repo,
      number,
      at,
    });
    return { heard: true };
  }
  if (message.kind === "cover") {
    const { wrote } = message;
    const { covered, messages } = await SessionClient.covered(access, ref, {
      wrote,
    });
    if (!covered && messages === undefined) return { skipped: "no budget" };
    const inbox = {
      InboxDomain: env.InboxDomain,
      token: await sealFor(env, "let-in", "repo", message.agentId),
    };
    if (messages === undefined) await InboxClient.letIn(inbox, ref);
    else await InboxClient.letInMessages(inbox, ref, { messages });
    return { letIn: true };
  }
  const check = await SessionClient.wakeCheck(access, ref, {
    authors: message.authors,
    from: message.from,
    also: message.also,
    count: message.count,
    asked: message.asked,
    wrote: message.wrote,
    newest: message.newest,
    again: message.again,
    at: message.at,
  });
  // One line per wake judged, so what woke a session (githost#480) can be read back from the logs, and how long it took to
  // get here (githost#995): since what it's for happened, and since it was queued.
  const ago = (at: number): string => String(Date.now() - at) + "ms";
  console.log(
    "wake",
    message.agentId,
    check.wake ? "woke " + check.session : "skipped " + check.why,
    "from=" + (message.from?.what ?? "none"),
    "authors=" + message.authors.join(","),
    "happened=" +
      (message.newest === undefined ? "unknown" : ago(message.newest)),
    "queued=" + ago(message.at),
  );
  if (!check.wake) return { skipped: check.why };
  const queue = {
    RunnerQueueDomain: env.RunnerQueueDomain,
    token: await sealFor(env, "wake", "repo", message.agentId),
  };
  try {
    const queued = await RunnerQueueClient.enqueue(
      queue,
      { runnerId: check.runner },
      {
        spec: { kind: "wake", agent: check.agent, session: check.session },
        agentId: message.agentId,
        ownerId: check.ownerId,
        ...(message.asked === undefined ? {} : { asked: message.asked }),
      },
    );
    return { woke: check.session, job: queued.jobId };
  } catch (error) {
    if (error instanceof HttpError && error.status === 409)
      return { skipped: "the runner refused: " + (error.type ?? "refused") };
    throw error;
  }
}

/** One githost-session-moved message: its agent's Account applies it, a move, a disk's mark, its machine's state or a remove's answer; its owner's, a computer's connection and what it says of itself. */
async function moveOne(env: Env, message: RunnerMessage): Promise<void> {
  // A computer's socket, and what it says of itself, are its owner's to know, and a codespace its person's;
  // the rest is the agent's.
  const account =
    message.kind === "runner/link" ||
    message.kind === "runner/said" ||
    message.kind === "runner/codespace" ||
    message.kind === "runner/codespace-held" ||
    message.kind === "runner/codespace-unsaved"
      ? message.ownerId
      : message.agentId;
  const access = {
    AccountDomain: env.AccountDomain,
    token: await sealFor(env, "runner-queue/moved", "auth", account),
  };
  if (message.kind === "runner/link") {
    await RunnerClient.linkRunner(access, { accountId: account }, message);
    // How long after the computer connected or left its owner's list says so (githost#229).
    console.log(
      "runner " +
        message.runner +
        " told " +
        (message.online === true ? "online" : "offline") +
        " " +
        String(Date.now() - message.at) +
        " ms after",
    );
    return;
  }
  if (
    message.kind === "runner/codespace" ||
    message.kind === "runner/codespace-held" ||
    message.kind === "runner/codespace-unsaved"
  ) {
    await CodespaceClient.told(access, { accountId: account }, message);
    return;
  }
  if (message.kind === "runner/said") {
    await RunnerClient.runnerSaid(access, { accountId: account }, message);
    return;
  }
  const ref = { accountId: message.agentId };
  if (message.kind === "runner/disk")
    await SessionClient.runnerDisk(access, ref, message);
  else if (message.kind === "runner/machine")
    await SessionClient.runnerMachine(access, ref, message);
  else if (message.kind === "runner/removed")
    await SessionClient.runnerRemoved(access, ref, message);
  else if (message.kind === "key/given")
    await SessionClient.keyGiven(access, ref, message);
  else if (message.kind === "key/declined")
    await SessionClient.keyDeclined(access, ref, message);
  else if (message.kind === "runner/key")
    await SessionClient.runnerKey(access, ref, message);
  else if (message.kind === "runner/back")
    await SessionClient.runnerBack(access, ref, message);
  else if (message.kind === "claude/saved")
    await SessionClient.claudeSaved(access, ref, message);
  else if (message.kind === "limit/passed")
    await SessionClient.limitPassed(access, ref, message);
  else if (message.kind === "repo/stands")
    await RepoStandsClient.tell(access, ref, message);
  else if (message.kind === "runner/stands")
    await SessionClient.runnerStands(access, ref, message);
  else if (message.kind === "runner/held")
    await SessionClient.setMachineAsk(access, ref, message.ask);
  else await SessionClient.sessionMoved(access, ref, message);
}

/** What a runner's queue puts on githost-session-moved, and an agent's home (`claude/saved`, `limit/passed`, `key/given`), the keys an agent asked for one of (`key/declined`), or a repository's (`repo/stands`). */
type RunnerMessage =
  | Inbound.SessionMovedMessage
  | Inbound.RunnerDiskMessage
  | Inbound.RunnerMachineMessage
  | Inbound.RunnerLinkMessage
  | Inbound.RunnerCodespaceMessage
  | Inbound.RunnerCodespaceHeldMessage
  | Inbound.RunnerCodespaceUnsavedMessage
  | Inbound.RunnerSaidMessage
  | Inbound.RunnerRemovedMessage
  | Inbound.RunnerBackMessage
  | Inbound.ClaudeSavedMessage
  | Inbound.LimitPassedMessage
  | Inbound.KeyGivenMessage
  | Inbound.KeyDeclinedMessage
  | Inbound.RunnerKeyMessage
  | Inbound.RepoStandsMessage
  | Inbound.RunnerStandsMessage
  | Inbound.RunnerHeldMessage;

const isRunnerMessage = (v: unknown): v is RunnerMessage =>
  Inbound.isSessionMovedMessage(v) ||
  Inbound.isRunnerDiskMessage(v) ||
  Inbound.isRunnerMachineMessage(v) ||
  Inbound.isRunnerLinkMessage(v) ||
  Inbound.isRunnerCodespaceMessage(v) ||
  Inbound.isRunnerCodespaceHeldMessage(v) ||
  Inbound.isRunnerCodespaceUnsavedMessage(v) ||
  Inbound.isRunnerSaidMessage(v) ||
  Inbound.isRunnerRemovedMessage(v) ||
  Inbound.isRunnerBackMessage(v) ||
  Inbound.isClaudeSavedMessage(v) ||
  Inbound.isLimitPassedMessage(v) ||
  Inbound.isKeyGivenMessage(v) ||
  Inbound.isKeyDeclinedMessage(v) ||
  Inbound.isRunnerKeyMessage(v) ||
  Inbound.isRunnerStandsMessage(v) ||
  Inbound.isRepoStandsMessage(v) ||
  Inbound.isRunnerHeldMessage(v);

/** What a consumer does with one accepted message. */
type Handle<M> = (env: Env, message: M) => Promise<unknown>;

/**
 * For work that ends somebody's access: what a message is, in ids and hashes alone, for the log. It's tried for
 * days (queue-retry.ts), and logged as STUCK once that's gone on for a while, when whoever runs the instance is
 * told too (stuck-queue.ts), and told once it's over. A 401 or 403 is about
 * the seal this Worker just signed, not about the work, so it's no reason to let the work go.
 */
interface Kept<M> {
  readonly names: (message: M) => string;
  /** Its kind, whose work it is, and whether githost-dead has put it back, every try before having failed. */
  readonly what: (message: M) => {
    readonly kind: string;
    readonly accountId: number;
    readonly again: boolean;
  };
}

const isAboutSeal = (error: HttpError): boolean =>
  error.status === 401 || error.status === 403;

/** A batch: each message on its own, acked when done or refused for good, else retried. */
async function consume<M extends object>(
  env: Env,
  batch: MessageBatch<unknown>,
  accepts: (body: unknown) => body is M,
  handle: Handle<M>,
  kept?: Kept<M>,
  waits: (attempts: number) => number = kept === undefined
    ? retryDelay
    : keptDelay,
): Promise<void> {
  for (const message of batch.messages) {
    const { attempts, body } = message;
    if (!accepts(body)) {
      const late = kept !== undefined && attempts >= STUCK_FROM;
      console.error(
        `${late ? "STUCK " : ""}${batch.queue}: a message this code can't read (attempt ${String(attempts)})`,
      );
      message.retry({ delaySeconds: waits(attempts) });
      continue;
    }
    const what = kept?.what(body);
    // Told from the try it's called stuck at, so any after that may have to say it's over.
    const stuck = what !== undefined && (what.again || attempts >= STUCK_FROM);
    const told = what !== undefined && (what.again || attempts > STUCK_FROM);
    const say = async (next: number | undefined): Promise<void> => {
      if (what !== undefined)
        await tellStuckMessage(
          env,
          { queue: batch.queue, body, ...what },
          next === undefined
            ? undefined
            : { since: message.timestamp.getTime(), next },
          Date.now(),
        );
    };
    try {
      await handle(env, body);
      message.ack();
      if (told) await say(undefined);
    } catch (error) {
      if (isFinal(error) && (kept === undefined || !isAboutSeal(error))) {
        // The status and type, which an HttpError's message alone leaves out: a refusal names itself.
        console.error(
          failureLine(
            `${batch.queue}: refused ${
              error instanceof HttpError
                ? String(error.status) + " " + (error.type ?? "-")
                : ""
            }`,
            error,
          ),
        );
        message.ack();
        if (told) await say(undefined);
      } else {
        console.error(
          failureLine(
            kept !== undefined && stuck
              ? `STUCK ${batch.queue}: ${kept.names(body)} (attempt ${String(attempts)}, tried again within the hour)`
              : batch.queue + ": failed",
            error,
          ),
        );
        message.retry({ delaySeconds: waits(attempts) });
        if (stuck) await say(Date.now() + waits(attempts) * 1000);
      }
    }
  }
}

/** githost-wake's batch. */
async function consumeWakes(
  env: Env,
  batch: MessageBatch<unknown>,
): Promise<void> {
  await consume(env, batch, Inbound.isWakeQueueMessage, wakeOne);
}

/** githost-session-moved's batch. */
async function consumeSessionMoves(
  env: Env,
  batch: MessageBatch<unknown>,
): Promise<void> {
  await consume(env, batch, isRunnerMessage, moveOne);
}

export type { WakeOutcome };
export { consume, consumeSessionMoves, consumeWakes, moveOne, wakeOne };
