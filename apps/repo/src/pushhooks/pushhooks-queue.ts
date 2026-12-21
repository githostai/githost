// repo's githost-mod-runs consumer (backend-queue): one hook that may call out, run by itself. Per
// message, the repository's RepoDomain begins the run, the hooks Worker runs it under a seal made here
// for that try, and the RepoDomain records how it went: 3 subrequests, and one more when the last has
// to be asked twice. What the hook calls is the hooks Worker's to bound (its door.ts).
//
// One message an invocation: Cloudflare allows 32 Worker invocations in one request, and a run's calls
// use many of them. When githost couldn't run it, the message comes again after BACKOFF, and past that
// the run says so.
import type { Message, MessageBatch } from "@cloudflare/workers-types";
import {
  call,
  hooksService,
  react,
  type HooksService,
} from "@githost/hooks/client";
import type { Env } from "../cloudflare.ts";
import { mintModClaims, mintRepoSeal } from "../repo/mint.ts";
import { MOD_RUNS } from "./pushhooks-routes.ts";
import * as PushHooksRuns from "./pushhooks-runs.ts";

/** Seconds before each retry: the first past a try's life (ALIVE_MS), all of them about three hours. */
const BACKOFF: readonly number[] = [
  70, 120, 300, 600, 1200, 1800, 1800, 1800, 1800,
];

/** What a run goes through: the Worker's own unless a test gives fakes. */
interface RunPorts {
  readonly domain: (repoId: number) => {
    fetch(input: string, init: RequestInit): Promise<Response>;
  };
  readonly hooks: HooksService;
}

const portsFromEnv = (env: Env): RunPorts => ({
  domain: (repoId) => env.RepoDomain.getByName("r" + String(repoId)),
  hooks: hooksService(env.HooksService),
});

async function domainCall(
  env: Env,
  ports: RunPorts,
  repoId: number,
  path: string,
  body: unknown,
): Promise<Response> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: MOD_RUNS.purpose, anonymous: true },
    rid: crypto.randomUUID(),
  });
  const res = await ports
    .domain(repoId)
    .fetch("https://repo.local/push-hooks/calls" + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  if (!res.ok) {
    await res.body?.cancel();
    throw new RepoRefused(res.status);
  }
  return res;
}

/** The repository's object answered `status`. */
class RepoRefused extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`the repository answered ${String(status)}`);
    this.status = status;
  }
}

/** Run it, if it's to run now. */
async function run(
  env: Env,
  ports: RunPorts,
  m: PushHooksRuns.RunMessage,
): Promise<"done" | "later"> {
  const began = await (
    await domainCall(env, ports, m.repoId, "/begin", m)
  ).json<PushHooksRuns.Began>();
  if (began.state !== "run") return began.state;
  const { attempt, hook, after } = began;
  const answer = began.calls
    ? await call(ports.hooks, {
        ...began.request,
        seal: await mintModClaims(env.SERVICE_KEYS, {
          repoId: m.repoId,
          run: m.run,
          attempt,
        }),
      })
    : await react(ports.hooks, began.request);
  const ended: PushHooksRuns.Ended = {
    run: m.run,
    attempt,
    hook,
    after,
    answer,
  };
  try {
    await domainCall(env, ports, m.repoId, "/end", ended);
  } catch {
    // Once more, at once: a deploy resets an object mid-run, and what a run did is worth recording.
    try {
      await domainCall(env, ports, m.repoId, "/end", ended);
    } catch (error) {
      throw new Unrecorded(error);
    }
  }
  return "done";
}

/** The hook ran, and githost couldn't record how. A later try begins only if it asked for no change. */
class Unrecorded extends Error {
  constructor(cause: unknown) {
    super("the run's end couldn't be recorded", { cause });
  }
}

async function one(
  env: Env,
  ports: RunPorts,
  message: Message<unknown>,
): Promise<void> {
  const { body } = message;
  if (!PushHooksRuns.isRunMessage(body)) {
    console.warn("githost-mod-runs: a message this deploy can't read, dropped");
    message.ack();
    return;
  }
  // attempts counts from 1, so it indexes this retry's delay.
  const delay = BACKOFF[message.attempts - 1];
  let why = "other runs here were still going";
  try {
    if ((await run(env, ports, body)) === "done") {
      message.ack();
      return;
    }
  } catch (error) {
    // The repository is gone: there's nothing to run, nor anywhere to say so.
    if (error instanceof RepoRefused && error.status === 404) {
      message.ack();
      return;
    }
    console.error("githost-mod-runs:", error);
    why =
      error instanceof Unrecorded
        ? "it ran, and githost couldn't record how it went"
        : "githost couldn't run it";
  }
  if (delay !== undefined) {
    message.retry({ delaySeconds: delay });
    return;
  }
  const gaveUp: PushHooksRuns.Ended = {
    run: body.run,
    gaveUp: `didn't finish, after ${String(message.attempts)} tries: ${why}`,
  };
  // A throw here dead-letters it (githost-dead), where an operator sees it.
  await domainCall(env, ports, body.repoId, "/end", gaveUp);
  message.ack();
}

/** One batch: one message, and a larger one's rest comes back. */
async function processBatch(
  env: Env,
  batch: MessageBatch<unknown>,
  ports: RunPorts = portsFromEnv(env),
): Promise<void> {
  const [message, ...rest] = batch.messages;
  if (message !== undefined) await one(env, ports, message);
  for (const m of rest) m.retry();
}

export type { RunPorts };
export { BACKOFF, processBatch };
