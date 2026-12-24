// repo's githost-pack-jobs consumer (backend-queue): each engine report goes to its repository's
// RepoDomain, POST /packs/jobs/:job_id, under repo's own service claim (jobs.ts's PACK_JOBS). One
// subrequest per message. Acked once the Domain answers: recorded, or refused for good (a 4xx: a job
// it never started, a malformed report, a deleted repository), which a retry wouldn't change.
// Anything else (the Domain unreachable, a 5xx) is retried, then dead-lettered. So is a report this code can't read: in a
// deploy the engine goes up before repo, and what it reports that's new waits for the repo that knows it. A report too large
// for a message (engine.ts REPORT_INLINE_MAX) comes as where it's stored: read back first, and
// deleted once delivered, so a message is at most three subrequests.
import { failureLine } from "@githost/lib/failure-line";
import { UNREAD_AGAIN_S } from "@githost/lib/queue-name";
import type { Message, MessageBatch } from "@cloudflare/workers-types";
import { reportKey } from "@githost/engine/contract";
import type { Env } from "../cloudflare.ts";
import { mintRepoSeal } from "../repo/mint.ts";

/** A report's repository: a storage key, which names its RepoDomain. */
const STORAGE_KEY = /^r[0-9]+$/;

async function deliver(env: Env, message: Message<unknown>): Promise<void> {
  const body = message.body;
  const repo: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "repo")
      : undefined;
  const jobId: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "job_id")
      : undefined;
  const changed: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "reach_changed")
      : undefined;
  if (
    typeof repo === "string" &&
    STORAGE_KEY.test(repo) &&
    typeof changed === "string"
  ) {
    await post(env, message, repo, "reach-changed", body, changed);
    return;
  }
  if (
    typeof repo !== "string" ||
    !STORAGE_KEY.test(repo) ||
    typeof jobId !== "string"
  ) {
    console.warn(
      `githost-pack-jobs: a report this code can't read: it names no repository or job`,
    );
    message.retry({ delaySeconds: UNREAD_AGAIN_S });
    return;
  }
  const stored: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "stored")
      : undefined;
  let report: unknown = body;
  if (stored !== undefined) {
    // Only where this job's report goes: a message names no other object.
    if (stored !== reportKey(repo, jobId)) {
      console.warn(
        `githost-pack-jobs: ${repo} job ${jobId}: a stored report elsewhere (${typeof stored === "string" ? stored : typeof stored}), dropped`,
      );
      message.ack();
      return;
    }
    const object = await env.packs.get(stored);
    if (object === null) {
      // Delivered and deleted already (a retry), or expired: the job's deadline refuses it if not.
      console.warn(
        `githost-pack-jobs: ${repo} job ${jobId}: its stored report is gone, dropped`,
      );
      message.ack();
      return;
    }
    report = await object.json();
  }
  const delivered = await post(
    env,
    message,
    repo,
    `jobs/${encodeURIComponent(jobId)}`,
    report,
    `job ${jobId}`,
  );
  if (delivered && typeof stored === "string") await env.packs.delete(stored);
}

/**
 * `body` to the repository's RepoDomain at `/packs/<path>`, under the pack-jobs claim, and the
 * message acked or retried by its answer. → whether it was taken.
 */
async function post(
  env: Env,
  message: Message<unknown>,
  repo: string,
  path: string,
  body: unknown,
  what: string,
): Promise<boolean> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "pack-jobs", anonymous: true },
    rid: crypto.randomUUID(),
  });
  const res = await env.RepoDomain.getByName(repo).fetch(
    `https://repo/packs/${path}`,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  const text = await res.text();
  if (res.ok) {
    message.ack();
    return true;
  }
  if (res.status >= 400 && res.status < 500) {
    console.warn(
      `githost-pack-jobs: ${repo} ${what}: ${String(res.status)} ${text}`,
    );
    message.ack();
  } else {
    console.warn(
      `githost-pack-jobs: ${repo} ${what}: ${String(res.status)}, retried`,
    );
    message.retry();
  }
  return false;
}

/** One batch: each report delivered, acked or retried on its own. */
async function processBatch(
  env: Env,
  batch: MessageBatch<unknown>,
): Promise<void> {
  for (const message of batch.messages) {
    try {
      await deliver(env, message);
    } catch (error) {
      console.error(failureLine("githost-pack-jobs", error));
      message.retry();
    }
  }
}

export { processBatch };
