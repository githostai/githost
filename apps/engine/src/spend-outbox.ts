// What an agent's calls to Claude used, on its way to the agent's Account: money, so each is counted
// once, however long githost can't be reached. The egress hands each report here as its call ends
// (agent-egress.ts `counted`), and this object (ContainerDomain, which outlives its containers) numbers
// them and sends them in that order, one at a time, trying the first again until it's answered. So the
// Account keeps one number for each stream, and knows one told again by it (auth's SpendTold.marks).
//
// The order has a cost: a report githost keeps failing on holds up every later one of its agent's, which
// stay uncounted meanwhile. Each try is logged, where passing over it would lose money without a word.
//
// Numbers are never used twice under one stream. If this object were ever restored to an earlier moment
// it would, and auth would take new reports for counted ones: a restore has to drop STREAM, so the next
// report begins another. Nothing restores one today.
//
// In storage, two rows written a report: itself, and the one before it deleted. The newest stays after
// it's answered, since its number is what the next counts from; an object that starts again sends it
// once more, which changes nothing.
import { failureLine } from "@githost/lib/failure-line";
import type { SyncKvStorage } from "@cloudflare/workers-types";
import type * as AgentGithost from "./agent-githost.ts";
import { REPORTS_AT_ONCE as PAGE } from "./routes.ts";

/** A report as it's kept: what one call used, and its number. */
interface Kept {
  readonly seq: number;
  readonly used: AgentGithost.Used;
}

/** Whose reports these are, and the name their numbers count under: made with the first. */
interface Stream {
  readonly id: string;
  readonly of: AgentGithost.Of;
}

/**
 * How a report went. `refused`: githost won't take it, however often it's told. `unproven`: it doesn't
 * take the engine's word for whose it is, which says nothing of the report: the two Workers' keys may
 * not agree for now. Away, or not now, is a throw.
 */
type Told = "taken" | "refused" | "unproven";

interface Ports {
  readonly kv: SyncKvStorage;
  readonly tell: (
    of: AgentGithost.Of,
    stream: string,
    seq: number,
    used: AgentGithost.Used,
  ) => Promise<Told>;
  /** The stream is over, every report answered. */
  readonly over: (of: AgentGithost.Of, stream: string) => Promise<Told>;
  /** Have `drain` called at `ms`. */
  readonly wakeAt: (ms: number) => Promise<void>;
  readonly now: () => number;
}

const STREAM = "spend-stream";
const PREFIX = "spend:";
/** Numbers as keys that sort as they count. */
const keyOf = (seq: number): string => PREFIX + String(seq).padStart(15, "0");

/** How long a report githost didn't take waits for the alarm. A new one tries at once, whatever it is. */
const AGAIN_MS = 15_000;
const AGAIN_MAX_MS = 2 * 60_000;
/** How old an unproven report gets before it's let go. */
const UNPROVEN_MS = 24 * 60 * 60_000;

class SpendOutbox {
  readonly #ports: Ports;
  /** The last answered since this object started; its row may still be there (the newest's is). */
  #answered = 0;
  #wait = AGAIN_MS;
  /** Whether the last thing told githost failed; undefined until this object has told it something. */
  #failing: boolean | undefined;
  /** The drain under way: whether what was kept as it finished is still to send. */
  #draining: Promise<boolean> | undefined;

  constructor(ports: Ports) {
    this.#ports = ports;
  }

  /** Whether anything may be waiting: the newest counts, until this object has heard it's answered. */
  waits(): boolean {
    return this.#next() !== undefined;
  }

  /** Whether githost keeps failing on what it's told; undefined when this object hasn't tried since it started. */
  failing(): boolean | undefined {
    return this.#failing;
  }

  /** Keep a report: `drain` sends it. Handed over again at once, its first answer lost, it's one. */
  keep(of: AgentGithost.Of, used: AgentGithost.Used): void {
    const { kv } = this.#ports;
    if (kv.get(STREAM) === undefined)
      kv.put(STREAM, { id: crypto.randomUUID(), of } satisfies Stream);
    const newest = this.#newest();
    if (newest?.used.call === used.call) return;
    const seq = (newest?.seq ?? 0) + 1;
    kv.put(keyOf(seq), { seq, used } satisfies Kept);
    if (newest !== undefined && newest.seq <= this.#answered)
      kv.delete(keyOf(newest.seq));
  }

  /**
   * Send what waits, in order: one drain at a time, and a report kept meanwhile is this one's too.
   * Never throws for a report githost didn't take: it's tried again at `wakeAt`.
   */
  async drain(): Promise<void> {
    while (this.waits() && this.#draining === undefined) {
      this.#draining = this.#drain();
      let more: boolean;
      try {
        more = await this.#draining;
      } finally {
        this.#draining = undefined;
      }
      if (!more) return;
    }
    await this.#draining;
  }

  /**
   * The agent is retired and its container gone: send what waits, then say the stream is over, and keep
   * nothing. False while there's more to do: `drain`'s alarm, or the caller's, asks again.
   */
  async close(): Promise<boolean> {
    const { kv, over } = this.#ports;
    const stream = kv.get<Stream>(STREAM);
    if (stream === undefined) return true;
    await this.drain();
    if (this.waits()) return false;
    try {
      await over(stream.of, stream.id);
      this.#failing = false;
    } catch (error) {
      this.#failing = true;
      console.error(
        failureLine(
          `spend outbox: closing ${String(stream.of.agentId)}`,
          error,
        ),
      );
      return false;
    }
    // Kept while that was asked: still to send, and the stream with it.
    if (this.waits()) return false;
    const newest = this.#newest();
    if (newest !== undefined) kv.delete(keyOf(newest.seq));
    kv.delete(STREAM);
    this.#answered = 0;
    return true;
  }

  async #drain(): Promise<boolean> {
    const { kv, tell, wakeAt, now } = this.#ports;
    const stream = kv.get<Stream>(STREAM);
    if (stream === undefined) return false;
    for (let sent = 0; sent < PAGE; sent++) {
      const next = this.#next();
      if (next === undefined) return true;
      try {
        const told = await tell(stream.of, stream.id, next.seq, next.used);
        if (told === "unproven" && now() - next.used.at < UNPROVEN_MS)
          throw new Error("githost doesn't take the engine's claim");
        if (told !== "taken")
          console.error(
            JSON.stringify({
              event: "claude-used",
              agent: stream.of.agentId,
              lost: told,
              ...next.used,
            }),
          );
      } catch (error) {
        console.error(
          failureLine(
            `spend outbox: not told yet ${String(stream.of.agentId)} ${String(next.seq)}`,
            error,
          ),
        );
        this.#failing = true;
        await wakeAt(now() + this.#wait);
        this.#wait = Math.min(this.#wait * 2, AGAIN_MAX_MS);
        return false;
      }
      this.#wait = AGAIN_MS;
      this.#failing = false;
      this.#answered = next.seq;
      if (this.#newest()?.seq !== next.seq) kv.delete(keyOf(next.seq));
    }
    if (this.waits()) await wakeAt(now());
    return false;
  }

  #next(): Kept | undefined {
    return this.#first({ start: keyOf(this.#answered + 1) });
  }

  #newest(): Kept | undefined {
    return this.#first({ reverse: true });
  }

  #first(
    options: { readonly start: string } | { readonly reverse: true },
  ): Kept | undefined {
    for (const [, kept] of this.#ports.kv.list<Kept>({
      prefix: PREFIX,
      limit: 1,
      ...options,
    }))
      return kept;
    return undefined;
  }
}

/**
 * The object's one alarm, for the container's check and the reports: the check first if it's due, since
 * it ends a silent or overdue container, and a drain can wait on githost for minutes. The reports are
 * sent whether or not the check failed. `checkAt` undefined: nobody remembers, so it's due.
 */
async function checkThenDrain(alarm: {
  readonly checkAt: number | null | undefined;
  readonly now: number;
  readonly check: () => Promise<void>;
  readonly checkLater: (ms: number) => Promise<void>;
  readonly drain: () => Promise<void>;
}): Promise<void> {
  const { checkAt, now } = alarm;
  try {
    if (checkAt === undefined || (checkAt !== null && checkAt <= now))
      await alarm.check();
    else if (checkAt !== null) await alarm.checkLater(checkAt);
  } finally {
    await alarm.drain();
  }
}

export type { Ports, Told };
export { PAGE, SpendOutbox, checkThenDrain };
