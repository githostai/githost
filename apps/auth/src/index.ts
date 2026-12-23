// The auth Worker: the Account Domain, and its service scope. Requests under
// /service/ are the service scope's (service.ts); the rest are the apex routes (public.ts, routes.ts
// PUBLIC_ROUTES: sign-in, OAuth, billing). Its cron runs the sweep of abandoned joins; its queue
// handler takes what repo tells Account (lib's Inbound), each queue to its consumer.
import * as Inbound from "@githost/lib/inbound";
import { queueNamed } from "@githost/lib/queue-name";
import type { MessageBatch } from "@cloudflare/workers-types";
import { consumeMemberLeft } from "./agents/agents-queue.ts";
import { consumeCredentialLeaked } from "./credential/leaked-queue.ts";
import { consumeUsageNotice } from "./notice/notice-queue.ts";
import { consumeModStarts } from "./session/mod-start-queue.ts";
import { consumeSessionMoves, consumeWakes } from "./session/session-queue.ts";
import { AccountDomain } from "./account/account-domain.ts";
import { LimitDomain } from "./limit/limit-domain.ts";
import type { ExportedHandler } from "@cloudflare/workers-types";
import type { Env } from "./cloudflare.ts";
import { fetchPublic } from "./public.ts";
import { followReleases } from "./release/release-ops.ts";
import { tellStuck } from "./stuck/stuck-ops.ts";
import { fetchService } from "./service.ts";
import { sweepJoins } from "./signin/signin-sweep.ts";
import { reads, write } from "@githost/directory/d1";
import * as JoinD1 from "./join/join-d1.ts";
import * as DeviceD1 from "./device/device-d1.ts";
import { deliverChanges } from "./signin/signin-changes.ts";
import * as SignInD1 from "./signin/signin-d1.ts";

export { AccountDomain, LimitDomain };

/** The queues auth consumes, as the code names them; an instance's carry its prefix (queueNamed). */
const CONSUMED = [
  Inbound.WAKE_QUEUE,
  Inbound.SESSION_MOVED_QUEUE,
  Inbound.MEMBER_LEFT_QUEUE,
  Inbound.USAGE_NOTICE_QUEUE,
  Inbound.MOD_START_QUEUE,
  Inbound.CREDENTIAL_LEAKED_QUEUE,
] as const;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname.startsWith("/service/"))
      return await fetchService(request, env);
    return await fetchPublic(request, env);
  },
  // resources.ts `queues.consumers`: each batch to its queue's consumer.
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    switch (queueNamed(batch.queue, CONSUMED)) {
      case Inbound.WAKE_QUEUE:
        return await consumeWakes(env, batch);
      case Inbound.SESSION_MOVED_QUEUE:
        return await consumeSessionMoves(env, batch);
      case Inbound.MEMBER_LEFT_QUEUE:
        return await consumeMemberLeft(env, batch);
      case Inbound.USAGE_NOTICE_QUEUE:
        return await consumeUsageNotice(env, batch);
      case Inbound.MOD_START_QUEUE:
        return await consumeModStarts(env, batch);
      case Inbound.CREDENTIAL_LEAKED_QUEUE:
        return await consumeCredentialLeaked(env, batch);
      default:
        // A queue auth doesn't consume: retried, so nothing is lost, and dead-lettered past the limit.
        console.error(
          "auth: a batch from a queue it doesn't consume: " + batch.queue,
        );
        batch.retryAll();
    }
  },
  // resources.ts `crons`: the sweep of abandoned joins and a page each of expired device grants and codes for a
  // computer; then, a minute each in turn, a newer githost heard of or told, or the next page of sign-in changes to
  // the audit log; and every ten minutes, in the audit log's place, what's stuck told. Each is last, so nothing
  // waits on GitHub or on an Account, and turns keep one run's subrequests to the largest of them.
  async scheduled(_controller, env): Promise<void> {
    const now = Date.now();
    // The run is a unit of work: one Reads per database for all of it (packages/directory d1.ts).
    const signin = reads(env.signin);
    const directory = reads(env.directory);
    const freed = await sweepJoins(signin, directory, now);
    if (freed.length > 0)
      console.log("sweep: freed " + String(freed.length) + " abandoned joins");
    await write(SignInD1.writer(signin), [
      DeviceD1.sweepQuery(now),
      JoinD1.sweepQuery(now),
    ]);
    if (new Date(now).getUTCMinutes() % 2 === 0) {
      const told = await followReleases(
        {
          signin,
          directory,
          InboxDomain: env.InboxDomain,
          SERVICE_KEYS: env.SERVICE_KEYS,
        },
        now,
      );
      if (told > 0)
        console.log("releases: told " + String(told) + " administrators");
    } else if (new Date(now).getUTCMinutes() % 10 === 5) {
      const told = await tellStuck(
        {
          signin,
          directory,
          InboxDomain: env.InboxDomain,
          SERVICE_KEYS: env.SERVICE_KEYS,
        },
        now,
      );
      if (told > 0)
        console.log("stuck: told " + String(told) + " administrators");
    } else {
      const { delivered, failed } = await deliverChanges(env, signin, now);
      if (delivered + failed > 0)
        console.log(
          `sweep: recorded ${String(delivered)} sign-in changes, ${String(failed)} put off`,
        );
    }
  },
} satisfies ExportedHandler<Env>;
