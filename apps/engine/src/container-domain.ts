// ContainerDomain: one Container githost runs for someone's work, named by that work. An agent's is the
// first kind (the wiki's What-we-learned-about-Cloudflare-Containers); its name is its runner's id, so
// an agent has one container at most. The kind decides the image, its size, and what answers it at
// gateway.internal; a CI job could be another, which is why nothing here outside `agentStart` says
// agent.
//
//   POST /boot {kind: agent, runnerId, ownerId, agentId, size?, image?}   have it up (repo's RunnerQueue,
//                  `container.boot`); `size` and `image` are kept, and the container's next start is them
//        {kind: codespace, runnerId, ownerId, codespace, idleMinutes, pressed?, size?, image?}   a person's
//                  own codespace (githost/program#474), sealed for its person; `pressed`: they wait for it,
//                  so a stop they asked for before is called off if it can be
//     200 {failed}   it's up or starting; how the one before it failed, or null
//     422            it can't be started, and asking again won't help: why
//     501            this githost runs no containers
//     503            not now: why
//   POST /left, the same body and {name, drop?}: a download of what a retired agent's machine couldn't save, or of
//                  what only a codespace had that nobody had used for a month. `drop` and no name: all of them go
//   POST /forget, the same body    the agent is retired, or the codespace deleted, which its body says
//                  (`deleted: true`): end it for good and delete its saved folder. One deleted as nobody used it
//                  (`why: unused`) leaves its person's downloads, which /left drops
//     202            taken; the alarm does it, a page of the folder at a time
//     409            a codespace, and the body doesn't say it was deleted: nothing is done, and repo asks again
//   GET|PUT /machine/<op>?…        a person in the agent's machine (machine-door.ts), under repo's seal
//                  `container.machine` for the agent, who decided they may: carried to githostd's door.
//                  A codespace's is sealed for its person, and opens only to them, named beside it
//     101 | 2xx     the door's answer (a shell is a WebSocket)
//     409            the machine isn't running
//   POST /machine/down             {stopping}: a person's codespace stop, asked of githostd as an idle
//                  container's is (SIGTERM: it saves and exits); auth sends it only for an asleep agent. A
//                  codespace stops whatever runs in it
//
// What follows is called by this Worker's own classes alone, so it's methods and not routes: both sides are compiled
// together, and TypeScript checks each call.
//
//   owe(of, used)   ContainerEgress, by RPC: what one of the agent's calls to Claude used, kept here until
//                  githost has counted it (spend-outbox.ts)
//
//   saveDisk()     ContainerEgress, by RPC: githostd in a codespace asks for its disk to be saved now, as
//                  when its setup is done or its person has signed in to Claude (saved-disk.ts)
//
//   kept()         ContainerEgress, by RPC: githost has kept a closed codespace's work (program#474), so it goes
//                  to sleep now, as its person's stop would put it
//
//   hold(session, held)  ContainerEgress, by RPC: a stand-in for each held-back secret of an agent whose session is
//                  launched in this codespace, their hosts on its key door (held-there.ts)
//
//   launch(of)     ContainerEgress, by RPC: an agent's secrets and saved keys as its session is launched in its own
//                  machine, in place of those the machine had, on its key door too (githost#815)
//
//   give(session, key)   ContainerEgress, by RPC: a stand-in for a saved key just given to an agent at work here, in its
//                  own machine or a codespace, if githost says it's the agent's (githost#757)
//
//   readyTools()   EngineService's cron, by RPC, to the one named for it: githost's own programs read out of this
//                  deploy's machine image, for codespaces woken from an older disk (machine-tools.ts)
//
// Its one alarm is the container's life's, the forgetting's, the reports' and the forgotten disks': the
// earliest any of them asks.
//
// The container is on the internet, as its agent would be on a person's computer, and holds no
// lasting secret: what needs one goes through ContainerEgress (agent-egress.ts).
//
// Unasked calls: after a report of what an agent used, at most a page of them is sent to githost (spend-outbox.ts
// PAGE); the rest are the alarm's.
import { failureLine } from "@githost/lib/failure-line";
import { alarmAt } from "@githost/lib/alarm-at";
import type { DurableObjectState, Fetcher } from "@cloudflare/workers-types";
import { DurableObject } from "cloudflare:workers";
import * as AlarmStuck from "@githost/lib/alarm-stuck";
import type { StuckMessage } from "@githost/lib/stuck-message";
import { isNamed, noteUnnamed } from "@githost/lib/object-name";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import {
  DEFAULT_AGENT_IMAGE,
  isAgentImage,
  type AgentImage,
} from "@githost/lib/agent-image";
import {
  DEFAULT_AGENT_SIZE,
  isAgentSize,
  type AgentSize,
} from "@githost/lib/agent-size";
import { openPortGrant } from "@githost/lib/port-grant";
import * as Inbound from "@githost/lib/inbound";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { prefixOf } from "./agent-egress.ts";
import * as AgentGithost from "./agent-githost.ts";
import * as AgentKeys from "./agent-keys.ts";
import * as AgentLogin from "./agent-login.ts";
import * as CodespaceSecrets from "./codespace-secrets.ts";
import type { EngineEnv } from "./cloudflare.ts";
import {
  GATEWAY_HOST,
  agentStart,
  codespaceStart,
  imageOf,
  isMissing,
} from "./agent-start.ts";
import type { ContainerStartupOptions } from "@cloudflare/workers-types";
import { StartOnce } from "./container-start.ts";
import * as ContainerLife from "./container-life.ts";
import * as ForgottenDisks from "./forgotten-disks.ts";
import * as HeldThere from "./held-there.ts";
import * as MachineDoor from "./machine-door.ts";
import * as MachineTools from "./machine-tools.ts";
import { SavedDisk, type SavedAt } from "./saved-disk.ts";
import {
  ASKED_HEADER,
  type AgentContainerStandIn,
  HTTPS,
  SECRET_HEADER,
  standInOf,
} from "./agent-container-stand-in.ts";
import { pipeShell } from "./machine-shell.ts";
import { SpendOutbox, checkThenDrain } from "./spend-outbox.ts";
import { deletedWhyOf } from "@githost/lib/codespace-deleted";
import { meterRows } from "@githost/lib/row-meter";

/** repo's seal on a boot, acting for the agent (routes.ts CONTAINER_ROUTES). */
const BOOT = { iss: ["repo"], purpose: "container.boot" } as const;
const FORGET = { iss: ["repo"], purpose: "container.forget" } as const;
const LEFT = { iss: ["repo"], purpose: "container.left" } as const;
const IDLE_LIMIT = { iss: ["repo"], purpose: "container.idle" } as const;
const MACHINE = { iss: ["repo"], purpose: "container.machine" } as const;
/** The machine door's key for the container running now (machine-door.ts). */
const DOOR_KEY = "door-key";
/** Set once the agent is retired: "due" until its folder is gone, then "done". */
const FORGOTTEN = "forgotten";
/** Why a codespace is being forgotten, as auth said when it was deleted: its disks are listed with it. */
const FORGOTTEN_WHY = "forgotten-why";
/** Objects deleted at a time: R2's most for one list and one delete. */
const FORGET_PAGE = 1000;
/** Between ending the container and the first page, so its last write has landed. */
const FORGET_AFTER_MS = 10_000;
const FORGET_AGAIN_MS = 60_000;
/** When a report kept with no alarm set has one, in case this object restarts before githost answers. */
const OWED_MS = 60_000;
/** The life's record, in the object's storage. */
const RECORD = "container";
/** The size its next start is, as the last boot that said one asked (lib's agent-size.ts). */
const SIZE = "size";
/** The image its next start runs, as the last boot that said one asked (lib's agent-image.ts). */
const IMAGE = "image";
/** The image a codespace was asked for and couldn't be made on, kept for its life: its disk stays on what it got. */
const MISSING = "image-missing";
/** The MAKER's: which image's tools failed to be read out, and when. */
const TOOLS_FAILED = "machine-tools-failed";
/** How long after that before they're tried again. */
const TOOLS_AGAIN_MS = 30 * 60_000;
/** A codespace's idle minutes before it sleeps, as the last boot said. */
const IDLE = "idle-minutes";
/** The same for one whose boot was before it said any: auth's own default. */
const IDLE_MINUTES = 30;
/**
 * Whose user-level codespace secrets, or Claude sign-in for Remote Control, the running container holds
 * (CodespaceSecrets.forStart's userOf, holdsLoginOf), set at every start and deleted when it holds none: a machine
 * call by anyone else is refused. While it's up it only goes from nobody's to somebody's (`bring`): what the agent
 * saved or left running may have them still.
 */
export const SECRETS_OF = "secrets-of";
/** Who has been in an agent's own machine since it started (MachineDoor.Inside). */
export const INSIDE = "inside";
/** What a machine's key door has since its start (held-there.ts). */
const HELD_THERE = "held-there";

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

const isFetcher = (v: unknown): v is Fetcher =>
  (typeof v === "object" || typeof v === "function") &&
  v !== null &&
  typeof Reflect.get(v, "fetch") === "function";

/** The longest an agent's container runs at a stretch, when the setting doesn't say: a day. */
const MAX_MINUTES = 24 * 60;

function maxMsOf(setting: string): number {
  const minutes = setting === "" ? MAX_MINUTES : Number(setting);
  if (!Number.isFinite(minutes) || minutes <= 0)
    throw new Error("AGENT_MAX_MINUTES: a number of minutes, or empty");
  return minutes * 60_000;
}

/** The Worker's own calls out: to githost's public origin, and to Claude. */
function githostOf(env: EngineEnv): AgentGithost.Githost {
  return {
    origin: env.RUNNER_GATEWAY,
    serviceKeys: env.SERVICE_KEYS,
    claudeApi: env.CLAUDE_API,
    keys: {
      open: env.KEYS_PRIVATE_KEYS,
      seal: env.KEYS_PUBLIC_KEYS,
    },
    send: (request) => fetch(request),
  };
}

/** Where AgentContainerDoor hands the stand-in's calls out: `/stand-in/egress/<host><path>`. */
const STAND_IN_EGRESS = "/stand-in/egress/";

/** What this object uses of its Container: the platform's has all of it, and so does the stand-in. */
type ContainerOf =
  | NonNullable<DurableObjectState["container"]>
  | AgentContainerStandIn;

class ContainerDomain extends DurableObject<EngineEnv> {
  private readonly starts = new StartOnce();
  private readonly visits = new MachineDoor.Visits();
  /** Undefined where no Container is bound (local development, tests, an instance without them). */
  private readonly life: ContainerLife.ContainerLife | undefined;
  /** Local development's Container, where one is configured (agent-container-stand-in.ts). */
  private readonly standIn: AgentContainerStandIn | undefined;
  private readonly outbox: SpendOutbox;
  /** A codespace's saved disk; undefined where no Container is bound. An agent's container never saves one. */
  private readonly disk: SavedDisk | undefined;
  /** The machine tools being read out (readyTools). */
  private making: Promise<void> | undefined;
  /**
   * When the life's next check is due; null for none. Undefined in an object that started since it was
   * set: the alarm it finds may be that one, so it checks.
   */
  private checkAt: number | null | undefined;

  /** The platform's Container, or local development's stand-in; undefined with neither. */
  private get container(): ContainerOf | undefined {
    return this.ctx.container ?? this.standIn;
  }

  constructor(ctx: DurableObjectState, env: EngineEnv) {
    super(ctx, env);
    noteUnnamed("Container", ctx.id);
    this.standIn =
      ctx.container === undefined ? standInOf(env, ctx.id.name) : undefined;
    const { kv } = ctx.storage;
    this.outbox = new SpendOutbox({
      kv,
      tell: (of, stream, seq, used) =>
        AgentGithost.used(githostOf(env), of, { ...used, stream, seq }),
      over: (of, stream) =>
        AgentGithost.used(githostOf(env), of, { over: stream }),
      // While the folder's being deleted the alarm is that work's, and what waits is sent as it closes.
      wakeAt: async (ms) => {
        if (kv.get(FORGOTTEN) !== "due") await this.alarmBy(ms);
      },
      now: () => Date.now(),
    });
    const container: ContainerOf | undefined = ctx.container ?? this.standIn;
    if (container === undefined) return;
    this.disk = new SavedDisk({
      container,
      kv,
      now: () => Date.now(),
      list: (disks) =>
        ForgottenDisks.add(
          env.folders,
          {
            codespace: ctx.id.name,
            owner: kv.get<ContainerLife.Record>(RECORD)?.of.ownerId,
          },
          disks,
        ),
      listSoon: () => {
        ctx.waitUntil(this.alarmBy(Date.now()));
      },
      wait: (ms) => new Promise((ok) => setTimeout(ok, ms)),
    });
    const life = new ContainerLife.ContainerLife({
      container,
      start: (what, handed) =>
        this.starts.ready(container, {
          name: "ContainerDomain",
          started: handed,
          out: {
            // The owner's sign-in is given to an agent's container alone (agent-login.ts).
            hosts:
              "claude" in what
                ? [GATEWAY_HOST, AgentLogin.LOGIN_HOST]
                : [GATEWAY_HOST],
            // A fresh boot id for each start of the Container, made only when it starts (startContainer makes the
            // egress then, and never for one already running): the sign-in is given once per start
            // (agent-login.ts), and a rebuilt object keeps the running Container's.
            egress: () => this.egress(what.of, crypto.randomUUID()),
          },
          internet: true,
          options: () =>
            "claude" in what
              ? this.agentOptions(
                  container,
                  what.of,
                  what.claude,
                  what.finishing,
                )
              : this.codespaceOptions(container, what.of),
          idleMs: ContainerLife.INACTIVE_MS,
          healthy: null,
          waitsMs: [],
        }),
      forget: () => {
        this.starts.forget();
      },
      read: () => kv.get<ContainerLife.Record>(RECORD),
      write: (record) => {
        kv.put(RECORD, record);
      },
      // Once it's being forgotten the alarm is that work's.
      alarmAt: async (ms) => {
        if (kv.get(FORGOTTEN) !== undefined) return;
        this.checkAt = ms;
        if (this.outbox.waits() || this.disk?.owes() === true)
          await this.alarmBy(ms ?? Date.now() + OWED_MS);
        else if (ms === null) await ctx.storage.deleteAlarm();
        else await ctx.storage.setAlarm(ms);
      },
      now: () => Date.now(),
      wait: (ms) => new Promise((ok) => setTimeout(ok, ms)),
      maxMs: maxMsOf(env.AGENT_MAX_MINUTES),
      githost: githostOf(env),
      visiting: () => this.visits.under(Date.now()),
      codespace: {
        idleMs: () => (kv.get<number>(IDLE) ?? IDLE_MINUTES) * 60_000,
        used: () => MachineDoor.used(this.doorPort(container), Date.now),
        rest: () => MachineDoor.rest(this.doorPort(container)),
        rise: () => MachineDoor.rise(this.doorPort(container)),
        save: () => this.savedDisk().save(),
        letGo: () => {
          this.disk?.letGo();
        },
        saved: () => this.disk?.newest(),
      },
    });
    this.life = life;
    // Cloudflare stops a container shortly after its object goes idle unless told otherwise, and a
    // restarted object (a deploy, an eviction) has to say it again.
    const standIn = this.standIn;
    void ctx.blockConcurrencyWhile(async () => {
      // The stand-in's `running` is what it last heard, so it asks first (the platform's is current).
      await standIn?.refresh().catch((error: unknown) => {
        console.error(
          failureLine(
            `agent container stand-in: not asked ${String(ctx.id.name)}`,
            error,
          ),
        );
      });
      await life.resume();
    });
  }

  private savedDisk(): SavedDisk {
    if (this.disk === undefined)
      throw new Error("ContainerDomain: no Container, so no disk");
    return this.disk;
  }

  /** The machine door of the container running now, and its key. */
  private doorPort(container: ContainerOf): MachineDoor.Door {
    return {
      port: container.getTcpPort(MachineDoor.DOOR_PORT),
      key: this.ctx.storage.kv.get<string>(DOOR_KEY) ?? "",
    };
  }

  /** A fresh key for the machine door, kept for this start (machine-door.ts). */
  private newDoor(): string {
    const door = MachineDoor.newDoorKey();
    this.ctx.storage.kv.put(DOOR_KEY, door);
    return door;
  }

  /** The image its next start runs, as this deploy has it. */
  private nextImage(container: ContainerOf): string | undefined {
    return imageOf(
      container.images,
      this.ctx.storage.kv.get<AgentImage>(IMAGE) ?? DEFAULT_AGENT_IMAGE,
    );
  }

  private nextSize(): AgentSize {
    return this.ctx.storage.kv.get<AgentSize>(SIZE) ?? DEFAULT_AGENT_SIZE;
  }

  /**
   * What a person's own codespace starts with: their Codespaces secrets, and nothing of an agent's. From its saved disk,
   * once it has one, and never from its image again: a start from the disk that fails is tried again, since
   * the next save would put an empty disk in the place of theirs. Cloudflare takes a disk or an image, not both.
   */
  private async codespaceOptions(
    container: ContainerOf,
    of: AgentGithost.CodespaceOf,
  ): Promise<ContainerStartupOptions> {
    const { secrets, keys } = await this.secretsFor({
      kind: "codespace",
      of,
    });
    const holds = this.env.KEYS_PRIVATE_KEYS !== undefined;
    if (holds) await this.openThere(container, of, keys);
    const env = CodespaceSecrets.ofPerson(secrets, keys);
    // First, as the disk is asked for only as the container starts.
    const tools =
      this.disk?.newest() === undefined
        ? undefined
        : await this.currentTools(container);
    const disk = await this.disk?.startFrom();
    const { kv } = this.ctx.storage;
    if (disk === undefined) {
      const asked = kv.get<AgentImage>(IMAGE) ?? DEFAULT_AGENT_IMAGE;
      if (isMissing(container.images, asked)) kv.put(MISSING, asked);
      else kv.delete(MISSING);
    }
    return codespaceStart(
      disk === undefined
        ? { image: this.nextImage(container) }
        : { ...disk, tools },
      this.env.RUNNER_GATEWAY,
      this.nextSize(),
      this.newDoor(),
      kv.get<AgentImage>(MISSING),
      env,
      holds ? AgentKeys.TRUST_ENV : {},
    );
  }

  /**
   * A codespace's key door as it starts: its person's hosts, and always one, whose calls it refuses, since
   * Cloudflare makes the certificate programs are to trust only for a container that starts with an HTTPS host
   * registered, and an agent's held-back secret can come later (hold).
   */
  private async openThere(
    container: ContainerOf,
    of: AgentGithost.CodespaceOf,
    heldBack: AgentKeys.AgentKeys,
  ): Promise<void> {
    const caller = { kind: "codespace", of } as const;
    this.ctx.storage.kv.put(HELD_THERE, HeldThere.atStart(heldBack));
    await this.openKeyDoor(container, caller, {
      env: {},
      hosts: new Map([[GATEWAY_HOST, []], ...heldBack.hosts]),
    });
  }

  /**
   * A stand-in, by name, for each saved key and held-back secret of an agent whose session is launched in this codespace. None for
   * one that can't have it: its hosts are githost's own or don't fit, or this codespace started without a key door.
   */
  async hold(
    session: string,
    held: readonly AgentKeys.HeldKey[],
    plain: readonly string[],
    repoId: number | null,
  ): Promise<Readonly<Record<string, string>>> {
    const { container, env } = this;
    const { kv } = this.ctx.storage;
    const of = kv.get<ContainerLife.Record>(RECORD)?.of;
    if (of === undefined || "agentId" in of)
      throw new Error("ContainerDomain: no codespace to hold a secret for");
    const now = (): HeldThere.HeldThere | undefined =>
      kv.get<HeldThere.HeldThere>(HELD_THERE);
    const before = now();
    if (
      container?.running !== true ||
      before === undefined ||
      env.KEYS_PRIVATE_KEYS === undefined
    )
      return {};
    const caller = { kind: "codespace", of } as const;
    const keys = await AgentKeys.keysFor(
      env.KEYS_PRIVATE_KEYS,
      caller,
      HeldThere.fitting(before, session, held),
      AgentKeys.githostHosts(env),
    );
    // Read again, as another session may have been launched meanwhile. Each door is given what's kept as it's
    // registered, so of two launches at once the later has both's.
    kv.put(
      HELD_THERE,
      HeldThere.launched(
        now() ?? before,
        session,
        keys,
        HeldThere.settledOf(repoId, plain, held, keys),
      ),
    );
    await this.openAgain(container, caller, keys.hosts.keys());
    return Object.fromEntries(
      Object.entries(keys.env).filter(
        ([name]) => !(name in AgentKeys.TRUST_ENV),
      ),
    );
  }

  /**
   * What an agent has as its session is launched in its own machine, which may have started long before: asked by the
   * rules of a start, and in place of what it had (githost#815). So a change to them holds from here on, on
   * the key door too. When they can't be read, what it had stays, and its session isn't launched.
   */
  async launch(
    of: AgentGithost.Of,
  ): Promise<CodespaceSecrets.AgentsSecrets | CodespaceSecrets.Unread> {
    const { container } = this;
    const { kv } = this.ctx.storage;
    const now = (): HeldThere.HeldThere | undefined =>
      kv.get<HeldThere.HeldThere>(HELD_THERE);
    const caller = { kind: "agent", of } as const;
    let secrets: CodespaceSecrets.StartSecrets;
    let keys: AgentKeys.AgentKeys;
    let tries = 0;
    for (;;) {
      const before = JSON.stringify(now()?.settled);
      try {
        secrets = await this.readSecrets(caller);
      } catch (error) {
        if (!(error instanceof ContainerLife.StartRefused)) throw error;
        return { unread: { final: error.final, message: error.message } };
      }
      if (container?.running !== true)
        return { unread: { final: false, message: "its machine stopped" } };
      if (secrets.userOf !== null && !this.bring(secrets.userOf))
        secrets = CodespaceSecrets.withoutPersons(secrets);
      const there = now();
      ({ secrets, keys } = await this.standInsOf(
        caller,
        secrets,
        there === undefined ? [] : HeldThere.fitting(there, null, secrets.held),
      ));
      // A key given meanwhile (give) may be missing from this answer, and its agent has been told it's there.
      if (JSON.stringify(now()?.settled) === before) break;
      if (++tries === 3)
        return {
          unread: { final: false, message: "its keys kept changing" },
        };
    }
    const there = now();
    if (there !== undefined) {
      kv.put(
        HELD_THERE,
        HeldThere.again(
          there,
          keys,
          HeldThere.settledOf(
            secrets.repoId,
            secrets.secretNames,
            secrets.held,
            keys,
          ),
        ),
      );
      // Those it had too: a host nothing goes to any more keeps its door, with nothing to put in.
      await this.openAgain(
        container,
        caller,
        new Set([...there.persons.map(([host]) => host), ...keys.hosts.keys()]),
      );
    }
    return CodespaceSecrets.atLaunch(secrets, keys.env);
  }

  /**
   * Whether `person`'s own secrets may come into this machine while it's up. From then on it opens for them alone
   * until its next start: noted here, as it's decided, so nobody comes in between the two.
   */
  private bring(person: number): boolean {
    const { kv } = this.ctx.storage;
    if (
      !MachineDoor.mayBring(
        kv.get<unknown>(SECRETS_OF),
        kv.get<unknown>(INSIDE),
        person,
      )
    )
      return false;
    kv.put(SECRETS_OF, person);
    return true;
  }

  /**
   * Whether `person`'s own Claude sign-in may be in this machine, for Remote Control (agent-login.ts): a file anybody
   * inside could read. From then on it opens for them alone until its next start, whoever the agent answers to by then.
   */
  holdsLoginOf(person: number): boolean {
    return this.bring(person);
  }

  /** Whose Claude sign-in may be in this machine: whoever it opens for alone. Undefined when it holds nobody's. */
  loginOf(): number | undefined {
    const person = this.ctx.storage.kv.get<unknown>(SECRETS_OF);
    return typeof person === "number" ? person : undefined;
  }

  /** Somebody has come into this machine, where they can leave something running (`bring`). */
  private enter(by: string | null): void {
    const { kv } = this.ctx.storage;
    kv.put(INSIDE, MachineDoor.entered(kv.get<unknown>(INSIDE), by));
  }

  /** Each of `hosts` on the running container's key door, with every stand-in kept for it. */
  private async openAgain(
    container: ContainerOf,
    caller: AgentKeys.KeyCaller,
    hosts: Iterable<string>,
  ): Promise<void> {
    for (const host of hosts) {
      const there = this.ctx.storage.kv.get<HeldThere.HeldThere>(HELD_THERE);
      if (there === undefined) return;
      await container.interceptOutboundHttps(
        host,
        AgentKeys.keyDoor(this.ctx.exports, {
          caller,
          host,
          standIns: HeldThere.standInsFor(there, host),
        }),
      );
    }
  }

  /**
   * A saved key the agent was just given, while its machine runs (githost#757): a stand-in for it on the key door, if
   * githost says it's the agent's where it works. `session` is the agent's, in a codespace or on its own machine.
   */
  async give(
    session: string,
    asked: { readonly id: string; readonly name: string },
  ): Promise<CodespaceSecrets.Given> {
    const { container, env } = this;
    const { kv } = this.ctx.storage;
    const of = kv.get<ContainerLife.Record>(RECORD)?.of;
    if (of === undefined)
      throw new Error("ContainerDomain: no machine to give a key in");
    const [caller, whose]: [AgentKeys.KeyCaller, string | null] =
      "agentId" in of
        ? [{ kind: "agent", of }, null]
        : [{ kind: "codespace", of }, session];
    const now = (): HeldThere.HeldThere | undefined =>
      kv.get<HeldThere.HeldThere>(HELD_THERE);
    const before = now();
    const settled =
      before === undefined ? undefined : HeldThere.settledFor(before, whose);
    if (
      container?.running !== true ||
      settled === undefined ||
      env.KEYS_PRIVATE_KEYS === undefined
    )
      return { notSet: "next-start" };
    const key = await CodespaceSecrets.oneSaved(
      githostOf(env),
      of,
      whose,
      asked,
      settled,
      AgentKeys.answeredElsewhere(env, env.CLAUDE_API),
    );
    if (typeof key === "string") return { notSet: key };
    // Read again, as another key may have been given meanwhile, or the machine stopped.
    const there = now();
    if (there === undefined || this.container?.running !== true)
      return { notSet: "next-start" };
    const keys = await AgentKeys.keysFor(
      env.KEYS_PRIVATE_KEYS,
      caller,
      HeldThere.fitting(there, whose, [key]),
      AgentKeys.githostHosts(env),
    );
    const standIn = keys.env[key.name];
    if (standIn === undefined) return { notSet: "no-room" };
    // And once more: its session may have been launched again, or ended, and the machine stopped.
    const last = now();
    if (last === undefined || HeldThere.settledFor(last, whose) === undefined)
      return { notSet: "next-start" };
    kv.put(HELD_THERE, HeldThere.given(last, whose, key, keys));
    await this.openAgain(container, caller, keys.hosts.keys());
    return { name: key.name, hosts: key.hosts, standIn };
  }

  /**
   * The Codespaces secrets of a start, and a stand-in for each saved key and each held back (the wiki's
   * How-an-agent-uses-a-key-it-never-sees), its hosts on the key door. Saved keys are kept from Claude's hosts as
   * they're read. Only githost's own (all of them: githostHosts) are kept from a held-back secret: a person may hold their model login back toward Anthropic's API, which the
   * agent's commands call directly (Claude Code's own calls go to the gateway, never there).
   */
  private async secretsFor(
    caller: Extract<AgentKeys.KeyCaller, { kind: "agent" | "codespace" }>,
  ): Promise<{
    readonly secrets: CodespaceSecrets.StartSecrets;
    readonly keys: AgentKeys.AgentKeys;
  }> {
    const secrets = await this.readSecrets(caller);
    return await this.standInsOf(caller, secrets, secrets.held);
  }

  private readSecrets(
    caller: Extract<AgentKeys.KeyCaller, { kind: "agent" | "codespace" }>,
  ): Promise<CodespaceSecrets.StartSecrets> {
    const { env } = this;
    return CodespaceSecrets.forStart(
      githostOf(env),
      caller.of,
      env.KEYS_PRIVATE_KEYS,
      AgentKeys.answeredElsewhere(env, env.CLAUDE_API),
    );
  }

  /** The stand-ins for `held`, those of `secrets` there's room for, and `secrets` naming any that has none. */
  private async standInsOf(
    caller: Extract<AgentKeys.KeyCaller, { kind: "agent" | "codespace" }>,
    secrets: CodespaceSecrets.StartSecrets,
    held: readonly AgentKeys.HeldKey[],
  ): Promise<{
    readonly secrets: CodespaceSecrets.StartSecrets;
    readonly keys: AgentKeys.AgentKeys;
  }> {
    const { env } = this;
    if (secrets.held.length === 0 || env.KEYS_PRIVATE_KEYS === undefined)
      return { secrets, keys: AgentKeys.NONE };
    const keys = await AgentKeys.keysFor(
      env.KEYS_PRIVATE_KEYS,
      caller,
      held,
      AgentKeys.githostHosts(env),
    ).catch((error: unknown) => {
      console.error(failureLine("keys and held-back secrets: left out", error));
      return undefined;
    });
    return {
      secrets: CodespaceSecrets.naming(secrets, keys),
      keys: keys ?? AgentKeys.NONE,
    };
  }

  /** Each host of `keys` on the key door, before the container runs. */
  private async openKeyDoor(
    container: ContainerOf,
    caller: AgentKeys.KeyCaller,
    keys: AgentKeys.AgentKeys,
  ): Promise<void> {
    for (const [host, standIns] of keys.hosts)
      await container.interceptOutboundHttps(
        host,
        AgentKeys.keyDoor(this.ctx.exports, { caller, host, standIns }),
      );
  }

  /**
   * githost's own programs as this deploy's machine image has them, for a disk that may hold older ones
   * (machine-tools.ts). Undefined until they've been read out (`readyTools`): a wake never waits for that, and the
   * codespace runs what it has this time, as it would have before the deploy.
   */
  private async currentTools(
    container: ContainerOf,
  ): Promise<MachineTools.MachineTools | undefined> {
    const digest = MachineTools.digestOf(
      imageOf(container.images, DEFAULT_AGENT_IMAGE),
    );
    if (digest === undefined) return undefined;
    try {
      return await MachineTools.toolsOf(this.env.folders, digest);
    } catch (error) {
      console.error(
        failureLine(`machine tools ${String(this.ctx.id.name)}`, error),
      );
      return undefined;
    }
  }

  /**
   * See that githost's own programs have been read out of this deploy's machine image, once for each image. The
   * MAKER's alone, asked every other minute (index.ts `scheduled`), so they're there before most wakes. A read that
   * failed isn't tried again for TOOLS_AGAIN_MS. Nothing to do where no image is pinned: local development.
   */
  async readyTools(): Promise<void> {
    const { container } = this.ctx;
    const { folders } = this.env;
    if (this.ctx.id.name !== MachineTools.MAKER)
      throw new Error("ContainerDomain: not the machine tools' own container");
    if (container === undefined) return;
    const image = imageOf(container.images, DEFAULT_AGENT_IMAGE);
    const digest = MachineTools.digestOf(image);
    if (image === undefined || digest === undefined) return;
    if ((await MachineTools.toolsOf(folders, digest)) !== undefined) return;
    const { kv } = this.ctx.storage;
    const failed = kv.get<{ digest: string; at: number }>(TOOLS_FAILED);
    if (failed?.digest === digest && Date.now() - failed.at < TOOLS_AGAIN_MS)
      return;
    this.making ??= MachineTools.makeTools(container, folders, image, digest)
      .catch((error: unknown) => {
        kv.put(TOOLS_FAILED, { digest, at: Date.now() });
        throw error;
      })
      .finally(() => {
        this.making = undefined;
      });
    await this.making;
  }

  /** What an agent's container starts with, its saved keys and its secrets on the key door first. */
  private async agentOptions(
    container: ContainerOf,
    of: AgentGithost.Of,
    claude: "key" | "token",
    /** Only keeping a stopping or retiring agent's work: no secrets or keys are asked for (githost#712). */
    finishing: boolean,
  ): Promise<ContainerStartupOptions> {
    const { env } = this;
    const { kv } = this.ctx.storage;
    const { secrets, keys } = finishing
      ? { secrets: CodespaceSecrets.NONE, keys: AgentKeys.NONE }
      : await this.secretsFor({ kind: "agent", of });
    // Before the start, so no call goes out before its host is the key door's. One host always, and programs told to
    // trust the door: Cloudflare makes its certificate only for a container that starts with one, and a key given
    // while this one runs needs it (as a codespace's does: openThere).
    const door = env.KEYS_PRIVATE_KEYS !== undefined && !finishing;
    await this.openKeyDoor(
      container,
      { kind: "agent", of },
      door
        ? { ...keys, hosts: new Map([[GATEWAY_HOST, []], ...keys.hosts]) }
        : keys,
    );
    if (door)
      kv.put(
        HELD_THERE,
        HeldThere.atStart(
          keys,
          HeldThere.settledOf(
            secrets.repoId,
            secrets.secretNames,
            secrets.held,
            keys,
          ),
        ),
      );
    else kv.delete(HELD_THERE);
    if (secrets.userOf === null) kv.delete(SECRETS_OF);
    else kv.put(SECRETS_OF, secrets.userOf);
    kv.delete(INSIDE);
    return agentStart(
      this.nextImage(container),
      env.RUNNER_GATEWAY,
      claude,
      door ? AgentKeys.TRUST_ENV : {},
      this.nextSize(),
      CodespaceSecrets.ofAgent(secrets, keys.env),
      this.newDoor(),
    );
  }

  /** ContainerEgress, knowing whose container calls it. */
  private egress(of: AgentGithost.MachineOf, boot: string): Fetcher {
    const egress: unknown = Reflect.get(this.ctx.exports, "ContainerEgress");
    const fetcher: unknown =
      typeof egress === "function"
        ? Reflect.apply(egress, undefined, [{ props: { of, boot } }])
        : egress;
    if (!isFetcher(fetcher))
      throw new Error("ContainerDomain: no ContainerEgress in ctx.exports");
    return fetcher;
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith(STAND_IN_EGRESS) && this.standIn !== undefined)
        return await this.standInEgress(request, pathname);
      if (pathname.startsWith("/machine/"))
        return await this.machine(request, pathname.slice("/machine/".length));
      if (pathname.startsWith(MachineDoor.APP))
        return await this.app(request).catch(MachineDoor.appRefusal);
      if (
        pathname !== "/boot" &&
        pathname !== "/forget" &&
        pathname !== "/idle" &&
        pathname !== "/left"
      )
        throw new HttpError({ status: 404, message: "Not found" });
      if (request.method !== "POST")
        throw new HttpError({ status: 405, message: "POST only" });
      if (pathname === "/idle") return await this.idleLimit(request);
      if (pathname === "/left") return await this.left(request);
      return pathname === "/boot"
        ? await this.boot(request)
        : await this.forget(request);
    } catch (error) {
      return toHttpErrorResponse(error);
    }
  }

  override async alarm(): Promise<void> {
    let forget: boolean | undefined;
    try {
      forget = await this.turn();
    } finally {
      const disks = await this.listDisks();
      await this.sayStuck(forget, disks);
    }
  }

  /** What of the alarm's has been failing for half an hour, sent to repo; each argument: whether that failed. */
  private async sayStuck(
    forget: boolean | undefined,
    disks: boolean,
  ): Promise<void> {
    const { ctx, env } = this;
    await AlarmStuck.sayStuck(ctx.storage.kv, {
      entity: "container:" + (ctx.id.name ?? ctx.id.toString()),
      steps: [
        // The folder of a retired agent or a deleted codespace.
        { type: "container/forget", means: "stored", failing: forget },
        // Until a forgotten disk is on the list, nobody knows to remove it.
        { type: "container/disks", means: "stored", failing: disks },
        {
          type: "container/spend",
          means: "money",
          failing: this.outbox.failing(),
        },
      ],
      retryMs: FORGET_AGAIN_MS,
      now: Date.now(),
      tell: async (steps) => {
        await env.StuckQueue.send({
          object: ctx.id.toString(),
          steps,
        } satisfies StuckMessage);
      },
    });
  }

  /** Put the next few forgotten disks on the instance's list, and come back until it has them all: whether it failed. */
  private async listDisks(): Promise<boolean> {
    if (this.disk?.owes() !== true) return false;
    try {
      if (await this.disk.listNext()) await this.alarmBy(Date.now());
      return false;
    } catch (error) {
      console.error(
        failureLine(
          `forgotten disks: not listed ${String(this.ctx.id.name)}`,
          error,
        ),
      );
      await this.alarmBy(Date.now() + FORGET_AGAIN_MS);
      return true;
    }
  }

  /** What the alarm is for but the forgotten disks: whether deleting the folder failed. */
  private async turn(): Promise<boolean> {
    const { kv } = this.ctx.storage;
    let failed = false;
    if (kv.get(FORGOTTEN) === "due")
      await this.forgetPage().catch(async (error: unknown) => {
        failed = true;
        console.error(
          failureLine(`container forget ${String(this.ctx.id.name)}`, error),
        );
        await this.ctx.storage.setAlarm(Date.now() + FORGET_AGAIN_MS);
      });
    // Read again: the last page has just said it's done.
    if (kv.get(FORGOTTEN) === "done") {
      if (!(await this.outbox.close()))
        await this.alarmBy(Date.now() + FORGET_AGAIN_MS);
      return false;
    }
    if (kv.get(FORGOTTEN) === "due") return failed;
    await checkThenDrain({
      checkAt: this.checkAt,
      now: Date.now(),
      check: async () => {
        await this.life?.check();
      },
      checkLater: (ms) => this.alarmBy(ms),
      drain: () => this.outbox.drain(),
    });
    return false;
  }

  /** Have the alarm go at `ms`, or sooner if it's already set for sooner. */
  private async alarmBy(ms: number): Promise<void> {
    const { storage } = this.ctx;
    const at = alarmAt(ms, Date.now());
    const set = await storage.getAlarm();
    if (set === null || set > at) await storage.setAlarm(at);
  }

  /**
   * What one of the agent's calls to Claude used: safe once this answers, and told to githost from here
   * until it's counted.
   */
  async owe(of: AgentGithost.Of, used: AgentGithost.Used): Promise<void> {
    this.outbox.keep(of, used);
    // A running container's checks keep one set; with none, this report has its own.
    if ((await this.ctx.storage.getAlarm()) === null)
      await this.ctx.storage.setAlarm(Date.now() + OWED_MS);
    this.ctx.waitUntil(this.outbox.drain());
  }

  /** Save a codespace's disk now, and answer once it is: what's on it then is what a wake brings back. */
  async saveDisk(): Promise<SavedAt> {
    const of = this.ctx.storage.kv.get<ContainerLife.Record>(RECORD)?.of;
    if (of === undefined || "agentId" in of)
      throw new Error("ContainerDomain: no codespace's disk to save");
    return await this.savedDisk().save();
  }

  /** githost has kept a closed codespace's work: put it to sleep, without waiting for its disk to be saved. */
  async kept(): Promise<void> {
    const of = this.ctx.storage.kv.get<ContainerLife.Record>(RECORD)?.of;
    if (of === undefined || "agentId" in of)
      throw new Error("ContainerDomain: no codespace to put to sleep");
    await this.life?.askStop("kept");
  }

  /** End the container, forget its saved disk, then delete its folder a page at a time, until a list finds nothing. */
  private async forgetPage(): Promise<void> {
    const { ctx, env, container } = this;
    if (container?.running === true) {
      await container.destroy();
      await ctx.storage.setAlarm(Date.now() + FORGET_AFTER_MS);
      return;
    }
    // Only once it's stopped: from here nothing starts it, and its id goes on the list to remove.
    this.disk?.forget(deletedWhyOf(ctx.storage.kv.get(FORGOTTEN_WHY)));
    const name =
      ctx.id.name ??
      ctx.storage.kv.get<ContainerLife.Record>(RECORD)?.of.runnerId;
    if (name === undefined) throw new Error("ContainerDomain: no name");
    const { objects, truncated } = await env.folders.list({
      prefix: prefixOf(name),
      limit: FORGET_PAGE,
    });
    // Of what a codespace that nobody used had, its person has these to download, a hundred or so (githost#925).
    const spares = ctx.storage.kv.get(FORGOTTEN_WHY) === "unused";
    const gone = objects
      .map((object) => object.key)
      .filter(
        (key) =>
          !(spares && Inbound.LEFT_NAME.test(key.slice(prefixOf(name).length))),
      );
    if (gone.length === 0 && !truncated) {
      ctx.storage.kv.put(FORGOTTEN, "done");
      return;
    }
    await env.folders.delete(gone);
    const now = Date.now();
    await ctx.storage.setAlarm(alarmAt(now, now));
  }

  /**
   * A codespace's person changed how long it stays up unused: its next check goes by it, and nothing is
   * started. Only a boot said it before, so one that was up kept the old limit until its next start.
   */
  private async idleLimit(request: Request): Promise<Response> {
    const { of, body } = await this.sealed(request, IDLE_LIMIT);
    const idle: unknown = Reflect.get(Object(body), "idleMinutes");
    if ("agentId" in of || !isId(idle))
      throw new HttpError({
        status: 400,
        type: "contract",
        message: "An idle limit is a codespace's idleMinutes, 1 or more",
      });
    this.ctx.storage.kv.put(IDLE, idle);
    return new Response(null, { status: 204 });
  }

  /**
   * A download of what a retired agent's machine couldn't save, or of what only a codespace had, or its deletion (one
   * R2 call), or all of theirs (two). It starts nothing.
   */
  private async left(request: Request): Promise<Response> {
    const { of, body } = await this.sealed(request, LEFT);
    const name: unknown = Reflect.get(Object(body), "name");
    const drop = Reflect.get(Object(body), "drop") === true;
    const { folders } = this.env;
    if (drop && name === undefined) {
      // A machine sends a hundred at most (crates/githostd/src/last_zips.rs), so they're one page.
      const { objects } = await folders.list({
        prefix: prefixOf(of.runnerId) + "left-",
        limit: FORGET_PAGE,
      });
      if (objects.length > 0)
        await folders.delete(objects.map((object) => object.key));
      return new Response(null, { status: 204 });
    }
    if (typeof name !== "string" || !Inbound.LEFT_NAME.test(name))
      throw new HttpError({
        status: 400,
        type: "contract",
        message: "A download is asked for by name",
      });
    const key = prefixOf(of.runnerId) + name;
    if (drop) {
      await folders.delete(key);
      return new Response(null, { status: 204 });
    }
    const found = await folders.get(key);
    if (found === null)
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "There's no such download",
      });
    return new Response(found.body, {
      headers: {
        "content-length": String(found.size),
        "content-type": "application/zip",
      },
    });
  }

  /** Its container ends now, and its folder goes after: 202 {ran}, the end of its run githost hasn't heard of. */
  private async forget(request: Request): Promise<Response> {
    const { of, body } = await this.sealed(request, FORGET);
    if (!("agentId" in of) && Reflect.get(Object(body), "deleted") !== true)
      throw new HttpError({
        status: 409,
        type: "not-deleted",
        message: "A codespace is forgotten only once it's deleted",
      });
    const { kv } = this.ctx.storage;
    if (kv.get(FORGOTTEN) === undefined) {
      kv.put(FORGOTTEN, "due");
      const why = deletedWhyOf(Reflect.get(Object(body), "why"));
      if (why !== undefined) kv.put(FORGOTTEN_WHY, why);
      const now = Date.now();
      await this.ctx.storage.setAlarm(alarmAt(now, now));
    }
    return Response.json({ ran: await this.life?.end() }, { status: 202 });
  }

  /**
   * A person in the agent's machine: repo decided they may, and sealed the call for the agent. Carried to
   * the door while the container runs; an asleep agent's machine is woken by repo, never here.
   *
   * A codespace opens to its person alone, checked here whoever sealed the call: the seal acts for them, and
   * whoever asked, which auth names beside it, is them. Nobody named is refused.
   */
  private async machine(request: Request, op: string): Promise<Response> {
    const own = op === "down";
    if (!own && !MachineDoor.isMachineOp(op))
      throw new HttpError({ status: 404, message: "Not found" });
    if (
      own ? request.method !== "POST" : !MachineDoor.allowed(op, request.method)
    )
      throw new HttpError({ status: 405, message: "Method not allowed" });
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const { acting } = requireService(
      await getAuthClaims(request, { keys, self: "engine" }),
      MACHINE,
    );
    const { kv } = this.ctx.storage;
    const of = kv.get<ContainerLife.Record>(RECORD)?.of;
    if (
      of === undefined ||
      acting.kind !== "for" ||
      !MachineDoor.isFor(
        of,
        acting.id,
        request.headers.get(MachineDoor.BY_HEADER),
      )
    )
      throw new HttpError({
        status: 403,
        type: "service-refused",
        message: "A machine call is for whose container this is",
      });
    const { container } = this;
    const key = kv.get<string>(DOOR_KEY);
    // Answered here, not by the door: a person's stop.
    if (op === "down") {
      const asked = (await this.life?.askStop("visit-stopped")) ?? "down";
      if (asked === "busy")
        throw new HttpError({
          status: 409,
          type: "agent-working",
          message: "its agent is working on its machine",
        });
      return Response.json({ stopping: asked === "stopping" });
    }
    if (!MachineDoor.isMachineOp(op)) throw new Error("unreachable");
    // Into the door: a machine holding a person's own (user-level) codespace secrets opens only for that person
    // (#394): whose they are is what this start opened (SECRETS_OF, set before the container ran),
    // and who's calling is auth's word, carried by repo (MachineDoor.BY_HEADER). Not a number: refused.
    if (
      !MachineDoor.mayOpenHolding(
        kv.get<unknown>(SECRETS_OF),
        request.headers.get(MachineDoor.BY_HEADER),
      )
    )
      throw new HttpError({
        status: 403,
        type: "machine-secrets-person-only",
        message:
          "It holds someone's own secrets or Claude sign-in, so only they can open its codespace",
      });
    if (container?.running !== true || key === undefined)
      throw new HttpError({
        status: 409,
        type: "not-running",
        message: "its machine isn't running",
      });
    // Not the page's own reads, which ask by themselves: nobody is in for having looked at an agent.
    if (op === "shell" || op === "tunnel")
      this.enter(request.headers.get(MachineDoor.BY_HEADER));
    return await MachineDoor.relay(
      container.getTcpPort(MachineDoor.DOOR_PORT),
      key,
      op,
      request,
      this.visits,
      Date.now,
      pipeShell,
    );
  }

  /**
   * A browser's request for an app listening in the machine (program#474), from the ports Worker, whose
   * only word is auth's grant: this machine, this port, this person, for a minute. The same person-only
   * rule as a shell's for a machine that holds someone's own secrets, and a person's own codespace opens
   * for them alone.
   */
  private async app(request: Request): Promise<Response> {
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const signers = keys.service.get("auth");
    const grant =
      signers === undefined
        ? undefined
        : await openPortGrant(
            signers,
            request.headers.get(MachineDoor.GRANT_HEADER) ?? "",
            Date.now(),
          );
    const { kv } = this.ctx.storage;
    const of = kv.get<ContainerLife.Record>(RECORD)?.of;
    if (
      grant === undefined ||
      of === undefined ||
      grant.runnerId !== of.runnerId ||
      // The machine the grant names, as its address did: an agent's, or a person's own codespace, which
      // opens for that person alone.
      !("agentId" in grant
        ? "agentId" in of && grant.agentId === of.agentId
        : "codespace" in of &&
          grant.codespace === of.codespace &&
          grant.by === of.ownerId)
    )
      throw new HttpError({
        status: 403,
        type: "service-refused",
        message: "An app is opened on a grant for this machine",
      });
    if (
      !MachineDoor.mayOpenHolding(kv.get<unknown>(SECRETS_OF), String(grant.by))
    )
      throw new HttpError({
        status: 403,
        type: "machine-secrets-person-only",
        message:
          "It holds someone's own secrets or Claude sign-in, so only they can open its codespace",
      });
    const { container } = this;
    const key = kv.get<string>(DOOR_KEY);
    if (container?.running !== true || key === undefined)
      throw new HttpError({
        status: 409,
        type: "not-running",
        message: "its machine isn't running",
      });
    // An app may be a terminal or a notebook, and stays connected.
    this.enter(String(grant.by));
    return await MachineDoor.relayApp(
      container.getTcpPort(MachineDoor.DOOR_PORT),
      key,
      grant.port,
      request,
      this.visits,
      Date.now,
      pipeShell,
    );
  }

  /**
   * One of the stand-in Container's calls out (local development only): AgentContainerDoor checked the
   * host's secret, and the host, the path and the query follow STAND_IN_EGRESS.
   */
  private async standInEgress(
    request: Request,
    pathname: string,
  ): Promise<Response> {
    const standIn = this.standIn;
    if (standIn === undefined)
      throw new HttpError({ status: 404, message: "Not found" });
    if (request.headers.get(SECRET_HEADER) !== this.env.AGENT_CONTAINER_SECRET)
      throw new HttpError({ status: 403, message: "Not the stand-in's host" });
    const rest = pathname.slice(STAND_IN_EGRESS.length);
    const slash = rest.indexOf("/");
    const named = slash === -1 ? rest : rest.slice(0, slash);
    const path = slash === -1 ? "/" : rest.slice(slash);
    const headers = new Headers(request.headers);
    // Over HTTPS the certificate's name says who answers, and the caller's `Host` is the address it sees.
    const secure = named.startsWith(HTTPS);
    const host = secure ? named.slice(HTTPS.length) : named;
    const scheme = secure ? "https://" : "http://";
    const asked = (secure ? headers.get(ASKED_HEADER) : null) ?? host;
    headers.delete(SECRET_HEADER);
    headers.delete(ASKED_HEADER);
    const out = new Request(
      scheme + asked + path + new URL(request.url).search,
      {
        method: request.method,
        headers,
        body: request.body,
        // A streamed body needs duplex, which workerd's own type for this leaves out.
        ...(request.body !== null ? { duplex: "half" } : {}),
      },
    );
    return await standIn.egress(scheme + host, out);
  }

  /** Whose container the call is about, its seal checked for this call and whose it is, and the body. */
  private async sealed(
    request: Request,
    call: typeof BOOT | typeof FORGET | typeof IDLE_LIMIT | typeof LEFT,
  ): Promise<{
    readonly of: AgentGithost.MachineOf;
    readonly body: unknown;
  }> {
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const { acting } = requireService(
      await getAuthClaims(request, { keys, self: "engine" }),
      call,
    );
    const body: unknown = await request.json();
    const of = this.bootOf(body);
    if (acting.kind !== "for" || acting.id !== AgentGithost.accountOf(of))
      throw new HttpError({
        status: 403,
        type: "service-refused",
        message: "A boot is for whom its seal acts for",
      });
    return { of, body };
  }

  private async boot(request: Request): Promise<Response> {
    const { of, body } = await this.sealed(request, BOOT);
    const size: unknown = Reflect.get(Object(body), "size");
    if (size !== undefined && !isAgentSize(size))
      throw new HttpError({
        status: 400,
        type: "contract",
        message: "A boot's size is one of lib's agent sizes",
      });
    const image: unknown = Reflect.get(Object(body), "image");
    if (image !== undefined && !isAgentImage(image))
      throw new HttpError({
        status: 400,
        type: "contract",
        message: "A boot's image is one of lib's agent images",
      });
    const idle: unknown = Reflect.get(Object(body), "idleMinutes");
    if ("agentId" in of ? idle !== undefined : !isId(idle))
      throw new HttpError({
        status: 400,
        type: "contract",
        message: "A codespace's boot says its idleMinutes, 1 or more",
      });
    const pressed: unknown = Reflect.get(Object(body), "pressed");
    if (
      pressed !== undefined &&
      ("agentId" in of || typeof pressed !== "boolean")
    )
      throw new HttpError({
        status: 400,
        type: "contract",
        message:
          "Only a codespace's boot says whether its person pressed start",
      });
    if (this.ctx.storage.kv.get(FORGOTTEN) !== undefined)
      throw new HttpError({
        status: 422,
        type: "retired",
        message:
          "agentId" in of
            ? "this agent is retired, and its saved folder deleted"
            : "this codespace was deleted",
      });
    if (this.life === undefined)
      throw new HttpError({
        status: 501,
        type: "no-containers",
        message: "this githost runs no containers",
      });
    // Taken at the container's next start: one running now keeps its size until it sleeps.
    if (size !== undefined) this.ctx.storage.kv.put(SIZE, size);
    if (image !== undefined) this.ctx.storage.kv.put(IMAGE, image);
    // Taken at once: the next check goes by it.
    if (idle !== undefined) this.ctx.storage.kv.put(IDLE, idle);
    const booted = await this.life.boot(of, pressed === true);
    switch (booted.kind) {
      case "up":
        return Response.json({ failed: booted.failed, stays: booted.stays });
      case "refused":
      case "retry":
        return Response.json(
          {
            message: booted.message,
            ...(booted.cause === undefined ? {} : { cause: booted.cause }),
          },
          { status: booted.kind === "refused" ? 422 : 503 },
        );
    }
  }

  /** The body, for this object's own name and whoever it was first booted for. */
  private bootOf(body: unknown): AgentGithost.MachineOf {
    const of = this.namedOf(body);
    const before = this.ctx.storage.kv.get<ContainerLife.Record>(RECORD)?.of;
    if (before !== undefined && !sameMachine(before, of))
      throw new HttpError({
        status: 400,
        type: "contract",
        message: "This container is another's",
      });
    return of;
  }

  private namedOf(body: unknown): AgentGithost.MachineOf {
    const part = (name: string): unknown => Reflect.get(Object(body), name);
    const [kind, runnerId, ownerId, agentId, codespace] = [
      part("kind"),
      part("runnerId"),
      part("ownerId"),
      part("agentId"),
      part("codespace"),
    ];
    if (
      typeof runnerId === "string" &&
      isNamed(this.env.ContainerDomain, this.ctx.id, runnerId) &&
      isId(ownerId)
    ) {
      if (kind === "agent" && isId(agentId) && codespace === undefined)
        return { runnerId, ownerId, agentId };
      if (
        kind === "codespace" &&
        typeof codespace === "string" &&
        codespace !== "" &&
        agentId === undefined
      )
        return { runnerId, ownerId, codespace };
    }
    throw new HttpError({
      status: 400,
      type: "contract",
      message:
        "A boot is {kind: agent, runnerId, ownerId, agentId} or {kind: codespace, runnerId, ownerId, codespace}, for this container",
    });
  }
}

/** Whether both name one agent's container, or one person's codespace. */
const sameMachine = (
  a: AgentGithost.MachineOf,
  b: AgentGithost.MachineOf,
): boolean =>
  a.ownerId === b.ownerId &&
  ("agentId" in a
    ? "agentId" in b && a.agentId === b.agentId
    : !("agentId" in b) && a.codespace === b.codespace);

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(ContainerDomain, [
  "owe",
  "saveDisk",
  "kept",
  "hold",
  "give",
  "readyTools",
]);

export { ContainerDomain, STAND_IN_EGRESS, githostOf };
