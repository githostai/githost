// A Worker's resources, as plain data: what its cloudflare.config.ts binds and `pnpm selfhost`
// provisions. Each Worker's apps/<role>/resources.ts returns one of these. A resource is declared
// once, by the Worker that owns it (its writer, or a queue's consumer); another Worker that binds
// it names it in `uses`, so every name lives in one place.
//
// Node loads this module directly, so it holds data and types only.
import type { Mode, Role } from "./workers.ts";

/** A D1 database. Its writers apply its migrations. */
export interface D1Resource {
  readonly binding: string;
  readonly name: string;
  readonly id?: string | undefined;
  /** Its migration files, relative to the declaring Worker's package. */
  readonly migrationsDir: string;
  /**
   * Read replicas near readers, which `pnpm selfhost` turns on. Only for a database whose code reads the
   * primary wherever a read must see an earlier request's write (docs/contributing/storage.md).
   */
  readonly replicated?: true | undefined;
}

export interface R2Resource {
  readonly binding: string;
  readonly name: string;
}

export interface KvResource {
  readonly binding: string;
  readonly name: string;
  readonly id?: string | undefined;
}

/** A queue this Worker consumes, and so declares. */
export interface QueueConsumer {
  readonly queue: string;
  readonly maxBatchSize: number;
  /**
   * The most subrequests one message makes, from the consumer's route table: a batch is one
   * invocation, so check:workers holds maxBatchSize × this within the Worker's `subrequests`.
   */
  readonly subrequestsPerMessage: number;
  readonly maxBatchTimeout: number;
  readonly maxRetries: number;
  readonly deadLetterQueue?: string | undefined;
}

/** A queue this Worker sends to (declared by its consumer). */
export interface QueueProducer {
  readonly binding: string;
  readonly queue: string;
}

/**
 * One image of a Container application, attached to the Durable Object class `className`. A class whose
 * object chooses among images at each start (the durable_object scheduling policy's named images) is
 * listed once per image, under the same `name`.
 */
export interface ContainerResource {
  /** The Container application's name, per instance. */
  readonly name: string;
  readonly className: string;
  /** The image's key, as the registry repository's. */
  readonly key: string;
  readonly dockerfile: string;
  /** The Dockerfile's stage to build; absent, its last. */
  readonly target?: string | undefined;
  readonly buildContext: string;
  /** A registry reference by digest; absent, the image is built from `dockerfile`. */
  readonly image?: string | undefined;
  /**
   * The moving base this stage is built on (`devcontainers/rust`: MCR's
   * `mcr.microsoft.com/devcontainers/rust`). Its tag is the commit's layer and the base's current digest
   * (images.ts `onBase`): a deploy takes it from the registry, where CI's daily build may have put it,
   * or builds it, as any image.
   */
  readonly base?: string | undefined;
  /**
   * Its Container's stdout and stderr go to Workers Logs. Only for an image whose output never holds
   * a secret: the engine's does not (lines of repository names, counts and timings), while an
   * agent's session or a CI job prints whatever it runs.
   */
  readonly logs?: true | undefined;
}

/** A resource another Worker declares, bound here under the same binding name. */
export interface Use {
  readonly owner: Role;
  readonly kind: "d1" | "r2" | "kv";
  readonly binding: string;
}

/** Secrets set together or not at all: a provider's client id and secret. */
export interface SecretSet {
  /** What turns on when the set is complete ("github"). */
  readonly name: string;
  readonly secrets: readonly string[];
}

/** Of `sets`, at least one complete, and none half-set. */
export interface SecretChoice {
  /** What needs one ("sign-in"), for the refusal's words. */
  readonly purpose: string;
  readonly sets: readonly SecretSet[];
}

/**
 * Why `present` (the secrets an instance sets) won't do for a Worker: a required one missing, a set
 * half-set, or a choice with no set complete. Empty when it will.
 */
export function secretProblems(
  r: WorkerResources,
  present: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  for (const s of r.required) if (!present.has(s)) out.push(`${s} is required`);
  for (const c of r.choices) {
    let complete = 0;
    for (const set of c.sets) {
      const have = set.secrets.filter((s) => present.has(s));
      if (have.length === set.secrets.length) complete++;
      else if (have.length > 0)
        out.push(
          `${c.purpose}: ${set.name} is half set (${have.join(", ")} without ${set.secrets
            .filter((s) => !present.has(s))
            .join(", ")})`,
        );
    }
    if (complete === 0)
      out.push(
        `${c.purpose} needs one of: ${c.sets.map((set) => `${set.name} (${set.secrets.join(", ")})`).join("; ")}`,
      );
  }
  return out;
}

/** A cron schedule a Worker's scheduled() handler runs on, and what it does then. */
export interface CronResource {
  /** Cron syntax, in UTC (Cloudflare's cron triggers). */
  readonly schedule: string;
  readonly summary: string;
  /**
   * The most subrequests one run makes. A scheduled invocation counts against the same limit as a
   * request, so check.ts holds it within the Worker's `subrequests`.
   */
  readonly subrequests: number;
}

export interface WorkerResources {
  readonly d1: readonly D1Resource[];
  readonly r2: readonly R2Resource[];
  readonly kv: readonly KvResource[];
  readonly queues: {
    readonly producers: readonly QueueProducer[];
    readonly consumers: readonly QueueConsumer[];
  };
  /** Production only: locally the native processes stand in. */
  readonly containers: readonly ContainerResource[];
  readonly uses: readonly Use[];
  /** Secret names, each `bindings.secret()` in production; locally a var serve fills in. */
  readonly secrets: readonly string[];
  /**
   * The secrets a deploy can't go without: selfhost refuses an instance missing one. Each is also
   * in `secrets`.
   */
  readonly required: readonly string[];
  /**
   * Secrets that come in sets, of which a deploy needs at least one complete and none half-set:
   * sign-in's providers, each a client id and secret, on when its pair is set. selfhost refuses an
   * instance that breaks one (secretProblems). Each name is also in `secrets`.
   */
  readonly choices: readonly SecretChoice[];
  /**
   * The most subrequests one invocation makes: its worst route, consumer batch, alarm or cron, from
   * the Worker's own route table. Its `limits.subrequests` is this plus a margin (subrequestLimit),
   * which Cloudflare documents as refusing an invocation that makes more; don't count on it
   * (subrequestLimit). Every Worker declares one: none is left on the platform's default (check:workers).
   */
  readonly subrequests: number;
  /**
   * CPU one invocation may use (`limits.cpuMs`): STREAM_CPU_MS on a Worker a streamed fetch passes
   * through in JS, whose CPU grows with the bytes it carries. Absent: the platform's default, 30 s.
   */
  readonly cpuMs?: number | undefined;
  /**
   * The schedules its scheduled() handler runs on (Cloudflare cron triggers). Absent: none. Locally
   * nothing fires them; tests call the handler, and serve can through Miniflare's scheduled route.
   */
  readonly crons?: readonly CronResource[] | undefined;
  /**
   * Plain vars with their local values: valid for serve and tests as they are (a local origin, an
   * empty key the code refuses at use). An instance's own values replace them in production.
   */
  readonly vars: Readonly<Record<string, string>>;
}

/** A Worker's resources module: `resources(mode)`. */
export type ResourcesOf = (mode: Mode) => WorkerResources;

/**
 * A Worker's production `limits.subrequests`: its declared bound plus a margin. The bound is what
 * its route table says its worst invocation makes, and the serve's count holds every route to its
 * own bound; the margin is room for what a bound can't see (a runtime that starts counting a call
 * it didn't), not for a route that outgrows its bound. A quarter, and at least 2.
 *
 * It may not stop a runaway. In a trial on December 22, 2026, a limit of 10 didn't stop 12 calls from one Durable
 * Object to another, in 21 requests of 21, nor a timer's 40. fetch(), R2, D1, KV and calls to another Worker weren't tried,
 * nor a Worker over its limit for hours. The tests that hold each invocation to its number are the guard, and this is
 * what we'd meet if Cloudflare enforced it (docs/contributing/requests.md).
 */
export function subrequestLimit(bound: number): number {
  return bound + Math.max(2, Math.ceil(bound / 4));
}

/**
 * CPU one invocation of a Worker on a streamed fetch's path may use: the Workers Paid maximum,
 * where the default is 30 s. A stream is one invocation of each Worker it passes, and its CPU grows
 * with its bytes; the most bytes one carries (apps/engine/src/engine.ts MAX_STREAM_BYTES) is held
 * within this (apps/engine/test/stream-cost.test.ts). Raising it only allows more: an invocation is
 * billed for the CPU it uses, not for this.
 */
export const STREAM_CPU_MS = 300_000;

/** No resources, to spread under a Worker's own: every Worker still declares its `subrequests`. */
export const NONE: Omit<WorkerResources, "subrequests"> = {
  d1: [],
  r2: [],
  kv: [],
  queues: { producers: [], consumers: [] },
  containers: [],
  uses: [],
  secrets: [],
  required: [],
  choices: [],
  vars: {},
};

/** One Worker in an instance file, as `pnpm selfhost` resolves it. */
export interface WorkerInstance {
  /** Its deployed name, `<prefix>-<role>`. */
  readonly name: string;
  /** Its resources, resolved: names prefixed, ids set, images pinned. */
  readonly resources: WorkerResources;
  /** Its plain vars in production. */
  readonly vars?: Readonly<Record<string, string>> | undefined;
  /** The hostname it answers on, for a public Worker; absent, it has no route of its own. */
  readonly host?: string | undefined;
}

/** The dead-letter queue every must-not-be-lost queue ends in; repo consumes it. */
export const DEAD = "githost-dead";

/**
 * A queue's consumer: its batch size locally and in production, its retries and dead letters.
 * Locally a batch goes as soon as it's there; in production a second's wait fills it.
 */
export function consumer(
  mode: Mode,
  queue: string,
  local: number,
  production: number,
  maxRetries: number,
  deadLetterQueue: string | undefined,
  subrequestsPerMessage: number,
): QueueConsumer {
  const p = mode === "production";
  return {
    queue,
    maxBatchSize: p ? production : local,
    subrequestsPerMessage,
    maxBatchTimeout: p ? 1 : 0,
    maxRetries,
    deadLetterQueue,
  };
}

/**
 * The local origin: the one serve's, which the dev OAuth clients are registered for. Every
 * Worker's local PUBLIC_ORIGIN is this; an instance sets its own.
 */
export const LOCAL_ORIGIN = "http://localhost:7800";

/**
 * The var naming the domain people's apps are served under (lib's app-address.ts; the ports Worker). It's never
 * the instance's own domain, whose cookies an app could then set. Empty: this githost serves none.
 */
export const APPS_DOMAIN = "APPS_DOMAIN";
/** Local development's: names under localhost are this computer, and another site than 127.0.0.1's pages. */
export const LOCAL_APPS = "localhost:7800";
/** APPS_DOMAIN's value in `mode`: an instance serves apps only once its own setting names a domain. */
export const appsDomain = (mode: Mode): string =>
  mode === "production" ? "" : LOCAL_APPS;

/**
 * The claims every Worker verifies with: public keys only, as vars.
 * Locally serve generates each issuer's pair at start and fills these in.
 */
export const VERIFY_VARS: Readonly<Record<string, string>> = {
  PRINCIPAL_PUBLIC_KEYS: "",
  SERVICE_PUBLIC_KEYS: "",
};
