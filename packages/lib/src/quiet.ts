// What a githost runs while its address moves to another instance (scripts/selfhost/quiet.ts uploads it): the
// classes it had, doing nothing. Its data has to be exactly as it was if the move is undone, so nothing here
// reads or writes an object's tables, and no object's own constructor, migrations included, runs.
//
// - A request gets 503 with Retry-After, never 401, 404 or 410, which clients take as final: a computer running
//   agents stops them when its credential is refused.
// - An alarm is set again for later. One whose handler returns without doing that is gone, and whatever waited
//   on it would never run after an undo.
// - A container is stopped when its object wakes, and until then everything it sends through the Worker is
//   refused: a deploy leaves containers running.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type {
  Container,
  DurableObjectNamespace,
  Fetcher,
  MessageBatch,
} from "@cloudflare/workers-types";
import { STOP_HEADER } from "./quiet-names.ts";

/** How long a client is told to wait. */
const RETRY_AFTER_S = 60;

/**
 * How long an alarm that came due waits to be asked again. After an undo, what it was for runs within this.
 * Each waiting object wakes this often while the instance is quiet, for a few milliseconds.
 */
export const AGAIN_MS = 60 * 60_000;

/** WebSocket's "service restart": clients connect again later. */
const RESTARTING = 1012;

export function quietResponse(): Response {
  return new Response(
    "This githost is being moved. Try again in a few minutes.\n",
    {
      status: 503,
      headers: {
        "retry-after": String(RETRY_AFTER_S),
        "cache-control": "no-store",
        "content-type": "text/plain; charset=utf-8",
      },
    },
  );
}

/** Stop `container` if it runs. A failure is logged: whoever asked lists the containers again. */
export async function stopContainer(
  container: Pick<Container, "running" | "destroy"> | undefined,
): Promise<void> {
  if (container === undefined || !container.running) return;
  try {
    await container.destroy();
  } catch (e) {
    console.error(
      `quiet: a container didn't stop: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/** Every Durable Object class, while quiet. */
export class QuietObject extends DurableObject {
  override async fetch(): Promise<Response> {
    await this.#rest();
    return quietResponse();
  }

  override async alarm(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + AGAIN_MS);
    await this.#rest();
  }

  override async webSocketMessage(): Promise<void> {
    await this.#rest();
  }

  async #rest(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) ws.close(RESTARTING, "moving");
    await stopContainer(this.ctx.container);
  }
}

/** Every named entrypoint, while quiet: the doors containers call out through, and the cached ones. */
export class QuietDoor extends WorkerEntrypoint {
  override fetch(): Response {
    return quietResponse();
  }
}

interface QuietEnv {
  /** On web, the Worker the containers' objects are in: web has the address, and that one has none. */
  readonly Containers?: Fetcher | undefined;
}

/**
 * Every Worker's default entrypoint, while quiet. A request with STOP_HEADER also wakes the object it names,
 * which stops its container. It needs no credential: an object's id is 64 digits only the account can list,
 * and this is all it does.
 */
export class QuietService extends WorkerEntrypoint<QuietEnv> {
  /** This Worker's classes that have containers, named by the uploaded entry. */
  protected readonly stops: readonly string[] = [];

  override async fetch(request: Request): Promise<Response> {
    const stop = request.headers.get(STOP_HEADER);
    if (stop !== null)
      try {
        await this.#stop(stop);
      } catch (e) {
        console.error(
          `quiet: no object woken: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    return quietResponse();
  }

  override scheduled(): void {}

  /** The queues are paused, so nothing should arrive. What does is put back for later. */
  override queue(batch: MessageBatch): void {
    batch.retryAll({ delaySeconds: AGAIN_MS / 1000 });
  }

  async #stop(named: string): Promise<void> {
    if (this.env.Containers !== undefined) {
      await this.env.Containers.fetch("https://quiet.internal/", {
        headers: { [STOP_HEADER]: named },
      });
      return;
    }
    const [, name = "", id = ""] = /^(\w+)\/([0-9a-f]{64})$/.exec(named) ?? [];
    // By the list, not by what ctx.exports has: an entrypoint there answers to any method's name.
    if (!this.stops.includes(name)) return;
    const objects = Reflect.get(
      this.ctx.exports,
      name,
    ) as DurableObjectNamespace;
    await objects
      .get(objects.idFromString(id))
      .fetch("https://quiet.internal/");
  }
}
