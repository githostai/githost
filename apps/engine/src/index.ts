// The engine Worker (config/workers.ts): EngineDomain, which fronts
// each repository's Container; JobDomain, each CI job's Container; ContainerDomain, each agent's;
// EngineEgress, JobEgress, ContainerEgress and KeyDoor, what those Containers' calls out reach; and the default entry,
// EngineService, which repo calls for streams and storage. It binds nothing in the platform.
//
// Unasked calls: after an agent's answer from Claude ends, what it used is told to the container's object, twice at
// most; after it's given its sign-in, Claude's API is asked whose that is, and the answer kept (agent-login.ts learn).
import { checkedBody } from "@githost/lib/checked-body";
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { codeVersionOf } from "@githost/lib/code-version";
import { type InstanceStatus } from "@githost/lib/instance-status";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { agentEgress, codespaceEgress } from "./agent-egress.ts";
import * as AgentKeys from "./agent-keys.ts";
import type * as AgentGithost from "./agent-githost.ts";
import { readCalled } from "./called-files.ts";
import type { EngineEnv } from "./cloudflare.ts";
import { STAND_IN_EGRESS, githostOf } from "./container-domain.ts";
import { SERVICE_ROUTES, takenAt } from "./routes.ts";
import { SECRET_HEADER } from "./agent-container-stand-in.ts";
import { egress, type EgressProps } from "./egress.ts";
import { engineSecrets } from "./engine-domain.ts";
import {
  logDeleteRoute,
  logGetRoute,
  logPartsRoute,
  logRangeRoute,
} from "./logs.ts";
import { planRoute } from "./plan-route.ts";
import { MAKER } from "./machine-tools.ts";
import { mintReportClaims } from "./report-claims.ts";
import { type EgressJob, jobEgress } from "./runner-egress.ts";
import * as GithubDoor from "./github-door.ts";
import { egressSend, keyEgress } from "./key-egress.ts";
import { logPutRoute, packsRoute, putRoute } from "./service.ts";
import workflowWasm from "../build/workflow.wasm";

export { EngineDomain } from "./engine-domain.ts";
export { EngineReader } from "./engine-reader.ts";
export { ContainerDomain } from "./container-domain.ts";
export { JobDomain } from "./job-domain.ts";

/** The Container's egress (egress.ts): at most three calls per request, under the call's egress token. */
export class EngineEgress extends WorkerEntrypoint<EngineEnv, EgressProps> {
  override fetch(req: Request): Promise<Response> {
    return egress(req, {
      packs: this.env.packs,
      secrets: engineSecrets(this.env.SERVICE_KEYS),
      repo: this.ctx.props.repo,
      readOnly: this.ctx.props.reader === true,
      uploads: {
        own: (repo, key, uploadId, until) =>
          this.env.EngineDomain.getByName(repo).ownUpload(key, uploadId, until),
        ended: (repo, uploadId) =>
          this.env.EngineDomain.getByName(repo).uploadEnded(uploadId),
      },
      now: Date.now(),
    });
  }
}

/** What a job's object gives its Container's start: the job it has to itself. */
interface JobEgressProps {
  readonly job?: EgressJob | undefined;
}

/** A job's Container's egress (runner-egress.ts): per request, one call to the public origin, and one to say the job was heard. */
export class JobEgress extends WorkerEntrypoint<EngineEnv, JobEgressProps> {
  override fetch(req: Request): Promise<Response> {
    return jobEgress(req, {
      job: this.ctx.props.job,
      gateway: this.env.RUNNER_GATEWAY,
      mint: (job) => mintReportClaims(this.env.SERVICE_KEYS, job),
      heard: async (job) => {
        await this.env.JobDomain.getByName(
          String(job.repoId) + "-" + String(job.jobId),
        ).heard();
      },
      send: (r) => fetch(r),
      check: checkedBody,
    });
  }
}

/** What ContainerDomain gives each Container start: whose it is. */
interface ContainerEgressProps {
  readonly of?: AgentGithost.MachineOf | undefined;
  /** This start of the container (ContainerDomain's), which the sign-in is given to once (agent-login.ts). */
  readonly boot?: string | undefined;
}

/** An agent's Container's calls to gateway.internal, or a codespace's (agent-egress.ts). */
export class ContainerEgress extends WorkerEntrypoint<
  EngineEnv,
  ContainerEgressProps
> {
  override async fetch(req: Request): Promise<Response> {
    try {
      // Whose container this is, as its start said. A container's intercept outlives a deploy with the
      // props it was given, so a field added here is absent for every container started before it
      // (07:30Z 17 Dec: `boot` refused every running agent's calls until each was ended as silent):
      // only `of` is required, and each use of a later field says what its absence means.
      const { of, boot } = this.ctx.props;
      if (of === undefined)
        throw new HttpError({
          status: 403,
          message: "No container calls this",
        });
      if (!("agentId" in of))
        return await codespaceEgress(req, {
          of,
          githost: githostOf(this.env),
          folders: this.env.folders,
          saveDisk: () =>
            this.env.ContainerDomain.getByName(of.runnerId).saveDisk(),
          sleep: () => this.env.ContainerDomain.getByName(of.runnerId).kept(),
          elsewhere: AgentKeys.answeredElsewhere(this.env, this.env.CLAUDE_API),
          hold: (session, held, plain, repoId) =>
            this.env.ContainerDomain.getByName(of.runnerId).hold(
              session,
              held,
              plain,
              repoId,
            ),
          give: (session, key) =>
            this.env.ContainerDomain.getByName(of.runnerId).give(session, key),
        });
      return await agentEgress(req, {
        of,
        boot,
        githost: githostOf(this.env),
        holdsLoginOf: (person) =>
          this.env.ContainerDomain.getByName(of.runnerId).holdsLoginOf(person),
        loginOf: () =>
          this.env.ContainerDomain.getByName(of.runnerId).loginOf(),
        folders: this.env.folders,
        afterwards: (work) => {
          this.ctx.waitUntil(work);
        },
        owe: async (used) => {
          await this.env.ContainerDomain.getByName(of.runnerId).owe(of, used);
        },
        launch: () =>
          this.env.ContainerDomain.getByName(of.runnerId).launch(of),
        give: (session, key) =>
          this.env.ContainerDomain.getByName(of.runnerId).give(session, key),
      });
    } catch (e) {
      return toHttpErrorResponse(e);
    }
  }
}

/**
 * Local development only: the agent container host's way back in (scripts/agent-container-host.ts).
 * `/<container name>/<host><path>`, behind AGENT_CONTAINER_SECRET, handed to that ContainerDomain, whose
 * stand-in answers it with what it intercepted for the host (agent-container-stand-in.ts). serve:system
 * puts it on a direct socket only when GITHOST_AGENT_CONTAINERS=1; with no secret it refuses everything.
 */
export class AgentContainerDoor extends WorkerEntrypoint<EngineEnv> {
  override async fetch(req: Request): Promise<Response> {
    const secret = this.env.AGENT_CONTAINER_SECRET;
    if (secret === "" || req.headers.get(SECRET_HEADER) !== secret)
      return new Response("Not found", { status: 404 });
    const url = new URL(req.url);
    const [, name = "", ...rest] = url.pathname.split("/");
    if (name === "") return new Response("Not found", { status: 404 });
    const ns = this.env.ContainerDomain;
    const stub = ns.get(ns.idFromName(decodeURIComponent(name)));
    return await stub.fetch(
      new Request(
        "http://container" + STAND_IN_EGRESS + rest.join("/") + url.search,
        req,
      ),
    );
  }
}

/** repo's seal on a planning call: what the routes' own rows take. */
const PLAN = takenAt(
  SERVICE_ROUTES,
  "/plan/start",
  "/plan/step",
  "/plan/called",
);
/** api's claim for the instance's line (lib's instance-status.ts): api asked auth first. */
const INSTANCE_STATUS = takenAt(SERVICE_ROUTES, "/instance");

/**
 * An agent's or a CI job's Container's HTTPS calls to one host its saved keys go to (key-egress.ts): a
 * stand-in becomes the key if githost says so now, and the key is starred out of the answer. Registered by
 * ContainerDomain or JobDomain for each such host as the Container starts; the props are theirs, never
 * anything the Container says.
 */
/** `req` to `url` made HTTPS, on the default port. */
function https(url: URL, req: Request): Request {
  const to = new URL(url);
  to.protocol = "https:";
  to.port = "";
  return new Request(to, req);
}

export class KeyDoor extends WorkerEntrypoint<
  EngineEnv,
  Partial<AgentKeys.KeyDoorProps>
> {
  override async fetch(req: Request): Promise<Response> {
    // As the start that registered this intercept said. An intercept outlives a deploy with the props it
    // was given (githost#87), so a field added here is absent for
    // every container, CI job or mirror push already running: only the three fields every door has had are
    // required, and each later one says what its absence means (`upgrade`: not upgraded).
    const { caller, host, standIns, upgrade } = this.ctx.props;
    const opens = this.env.KEYS_PRIVATE_KEYS;
    if (
      caller === undefined ||
      host === undefined ||
      standIns === undefined ||
      opens === undefined
    ) {
      await req.body?.cancel();
      return new Response("githost: no container calls this", { status: 403 });
    }
    // A door closed (a mirror's, after its push): the host is refused, since an intercept can't be removed.
    if (standIns.length === 0) {
      await req.body?.cancel();
      return new Response(
        `githost: this container's calls to ${host} are closed`,
        { status: 403 },
      );
    }
    const githost = githostOf(this.env);
    // The mirror's plain HTTP, on the same machine, goes on as HTTPS; nothing else is upgraded.
    const url = new URL(req.url);
    const sent =
      upgrade === true && url.protocol === "http:" ? https(url, req) : req;
    return await keyEgress(sent, {
      who: AgentKeys.whoOf(caller),
      host,
      standIns,
      opens,
      ask: (question) =>
        AgentKeys.askUse(
          githost,
          caller,
          question,
          standIns.find((s) => s.key === question.key)?.repoId ?? null,
        ),
      send: egressSend,
      sized: (bytes) => new FixedLengthStream(bytes),
    });
  }
}

/** An engine's Container's calls to github.com while it fetches a project's code (github-door.ts); no fetch, and none goes. */
export class GithubFetchDoor extends WorkerEntrypoint<
  EngineEnv,
  Partial<GithubDoor.Props>
> {
  override async fetch(req: Request): Promise<Response> {
    const { repoId, jobId } = this.ctx.props;
    if (repoId === undefined || jobId === undefined) {
      await req.body?.cancel();
      return new Response("githost: nothing is being fetched here", {
        status: 403,
      });
    }
    const githost = githostOf(this.env);
    return await GithubDoor.githubDoor(req, {
      repoId,
      jobId,
      ask: () => GithubDoor.ask(githost, { repoId, jobId }),
      opens: this.env.KEYS_PRIVATE_KEYS,
      send: egressSend,
    });
  }
}

/** EngineService: planning for repo (plan-route.ts), and streams and storage (service.ts: concat, tmp, delete, list, put; logs.ts: a CI log's put, range and get, and expired logs' delete. Imports' uploads are repo's, read back through EngineEgress). */
export default class EngineService extends WorkerEntrypoint<EngineEnv> {
  // resources.ts `crons`: a deploy may land with no machine running, and the first codespace woken after it should
  // find githost's new programs ready (machine-tools.ts). So nobody has to ask for them.
  override async scheduled(): Promise<void> {
    await this.env.ContainerDomain.getByName(MAKER).readyTools();
  }

  override async fetch(req: Request): Promise<Response> {
    try {
      const url = new URL(req.url);
      const [, first, route] = url.pathname.split("/");
      if (first === "instance") return await this.instance(req, route);
      if (
        (first !== "packs" && first !== "logs" && first !== "plan") ||
        route === undefined
      )
        throw new HttpError({ status: 404, message: "Not found" });
      if (req.method !== "POST")
        throw new HttpError({ status: 405, message: "POST only" });
      const keys = await importIssuerKeys(
        this.env.PRINCIPAL_PUBLIC_KEYS,
        this.env.SERVICE_PUBLIC_KEYS,
      );
      if (first === "plan") {
        requireService(
          await getAuthClaims(req, { keys, self: "engine" }),
          PLAN,
        );
        if (route === "called")
          return Response.json(
            await readCalled(await req.json(), (url, init) => fetch(url, init)),
          );
        return await planRoute(route, req, workflowWasm);
      }
      if (first === "logs") {
        if (route === "put") {
          if (req.body === null)
            throw new HttpError({ status: 400, message: "No log" });
          return await logPutRoute(req.body, { packs: this.env.packs, keys });
        }
        if (route === "get")
          return await logGetRoute(await req.json(), {
            packs: this.env.packs,
            keys,
          });
        if (route === "range")
          return await logRangeRoute(await req.json(), {
            packs: this.env.packs,
            keys,
          });
        if (route === "parts")
          return await logPartsRoute(await req.json(), {
            packs: this.env.packs,
            keys,
          });
        if (route === "delete")
          return await logDeleteRoute(await req.json(), {
            packs: this.env.packs,
            keys,
          });
        throw new HttpError({ status: 404, message: "Not found" });
      }
      if (route === "put") {
        if (req.body === null)
          throw new HttpError({ status: 400, message: "No pack" });
        return await putRoute(req.body, { packs: this.env.packs, keys });
      }
      return await packsRoute(route, await req.json(), {
        packs: this.env.packs,
        keys,
        EngineDomain: this.env.EngineDomain,
      });
    } catch (e) {
      return toHttpErrorResponse(e);
    }
  }

  /**
   * The instance's line for a site administrator, on api's S(api, instance-status) (program#393):
   * `GET /instance`, this engine's version and when it was uploaded. No subrequest.
   */
  private async instance(
    req: Request,
    route: string | undefined,
  ): Promise<Response> {
    if (route !== undefined || req.method !== "GET") {
      await req.body?.cancel();
      throw new HttpError({ status: 404, message: "Not found" });
    }
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    requireService(
      await getAuthClaims(req, { keys, self: "engine" }),
      INSTANCE_STATUS,
    );
    const version = this.env.VERSION;
    const uploaded =
      version === undefined ? Number.NaN : Date.parse(version.timestamp);
    return Response.json({
      version: codeVersionOf(version, this.env.GITHOST_COMMIT).tag,
      deployed_at: Number.isFinite(uploaded) ? uploaded : null,
    } satisfies InstanceStatus);
  }
}
