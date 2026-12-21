// repo's githost-dead consumer (backend-queue): the dead-letter queue every other queue ends in. A
// message arrives once its own consumer has failed it on every attempt, so it's work that will not
// happen: a webhook never delivered, an agent never woken. Each is logged as one error line, saying
// what it was and whose, then acked. Nothing is sent again: what failed every attempt needs someone
// to look, and the ids say where.
//
// What a line may hold: what kind of message it was, ids (accounts, repositories, webhooks, jobs), and
// GitHub's event names. Never the message itself: a session's move carries paths on a person's
// machine, and a pack job's report an error's text. So each shape names the fields it logs, each
// checked for its form, and a message of no known shape is logged by its own id alone.
//
// Cloudflare doesn't say which queue a message came from, so its shape tells. A consumer added to
// any Worker whose queue ends here adds its shape to `describe`.
//
// One kind is also told: a wake lost on its way to auth goes back to its agent's Inbox, which asks
// again later (githost#668). Otherwise a message waiting for an agent waits until something new
// comes, though saying it once should be enough. One call a lost wake, at most a batch's.
import type { Message, MessageBatch } from "@cloudflare/workers-types";
import type { Env } from "../cloudflare.ts";
import * as InboxClient from "../inbox/inbox-client.ts";
import { mintRepoSeal } from "../repo/mint.ts";

const STORAGE_KEY = /^r[0-9]+$/;
/** An id or name of ours, or a GitHub event's: nothing that could carry a sentence, a path or a URL. */
const NAME = /^[A-Za-z0-9_-]{1,80}$/;

/** What a dead message was, in one line: its kind and its ids. */
function describe(body: unknown): string {
  const get = (key: string): unknown =>
    typeof body === "object" && body !== null
      ? Reflect.get(body, key)
      : undefined;
  const id = (key: string): string => {
    const v = get(key);
    return typeof v === "number" && Number.isSafeInteger(v) ? String(v) : "?";
  };
  const name = (key: string): string => {
    const v = get(key);
    return typeof v === "string" && NAME.test(v) ? v : "?";
  };
  switch (get("kind")) {
    case "wake":
      return `a wake: agent ${id("agentId")}`;
    case "gone":
      return `word that nothing listens: agent ${id("agentId")}`;
    case "took":
      return `a wake's answer: agent ${id("agentId")}`;
    case "session/moved":
      return `a session's move to ${name("state")}: agent ${id("agentId")}`;
    case "member-left":
      return `a member's leaving: organization ${id("orgId")}, member ${id("memberId")}`;
    case "owner-demoted":
      return `an owner made a member: organization ${id("orgId")}, member ${id("memberId")}`;
    case "mod-run":
      return `a mod's run: repository ${id("repoId")}, run ${id("run")}`;
    case "codespace-look":
      return `word to ask again who may use a codespace: account ${id("accountId")}, codespace ${name("codespaceId")}`;
    case "usage-notice":
      return `a usage notice: account ${id("tenantId")}, ${name("metric")} ${id("level")}%`;
    case "credential-leaked": {
      // Never ended: live tokens someone handled. Their hashes (never a token) say which, so an
      // operator can end them by hand at the account (POST /credential/leaked).
      const hashes = get("hashes");
      const listed = Array.isArray(hashes)
        ? hashes.map((h: unknown) =>
            typeof h === "string" && /^[0-9a-f]{64}$/.test(h) ? h : "?",
          )
        : [];
      return `githost credentials NOT ENDED: account ${id("accountId")}, hashes ${listed.join(",")}`;
    }
  }
  if (typeof get("webhookId") === "number")
    return `a webhook delivery: repository ${id("repoId")}, webhook ${id("webhookId")}, ${name("event")}, delivery ${name("guid")}`;
  const repo = get("repo");
  if (
    typeof repo === "string" &&
    STORAGE_KEY.test(repo) &&
    get("job_id") !== undefined
  )
    return `a pack job's report: repository ${repo.slice(1)}, job ${name("job_id")}`;
  return "a message of no known shape";
}

function log(message: Message<unknown>): void {
  console.error(
    `githost-dead: ${describe(message.body)} (message ${message.id}, sent ${message.timestamp.toISOString()})`,
  );
}

/** The agent a lost wake was for; undefined for any other message. */
function lostWakeOf(body: unknown): number | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  if (Reflect.get(body, "kind") !== "wake") return undefined;
  const agentId: unknown = Reflect.get(body, "agentId");
  return typeof agentId === "number" && Number.isSafeInteger(agentId)
    ? agentId
    : undefined;
}

/** Tells each agent's Inbox that a wake for it was lost; a failure is the port's to log. */
type LostWakes = (agentIds: readonly number[]) => Promise<void>;

/** The real port: one seal, then one call to each agent's Inbox, a failure logged and let go. */
function lostWakesPort(env: Env): LostWakes {
  return async (agentIds) => {
    const token = await mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "wake-lost", anonymous: true },
      rid: crypto.randomUUID(),
    });
    await Promise.all(
      agentIds.map(async (accountId) => {
        try {
          await InboxClient.wakeLost(
            { InboxDomain: env.InboxDomain, token },
            { accountId },
          );
        } catch (error) {
          console.error(
            `githost-dead: agent ${String(accountId)}'s Inbox didn't hear its wake was lost`,
            error,
          );
        }
      }),
    );
  };
}

/**
 * One batch: each message logged, each agent with a lost wake told once, and all acked as it returns.
 * A telling that fails is let go: the wake was lost already, and the next thing that comes for the
 * agent wakes it.
 */
async function processBatch(
  batch: MessageBatch<unknown>,
  lost: LostWakes,
): Promise<void> {
  const agents = new Set<number>();
  for (const message of batch.messages) {
    log(message);
    const agentId = lostWakeOf(message.body);
    if (agentId !== undefined) agents.add(agentId);
  }
  if (agents.size > 0) await lost([...agents]);
}

export type { LostWakes };
export { describe, lostWakeOf, lostWakesPort, processBatch };
