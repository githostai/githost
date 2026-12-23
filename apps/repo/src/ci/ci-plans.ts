// What a run goes on with and where each of its jobs is (migrations/ci). The
// planner's own shapes are the engine's (@githost/engine/plan).
import type * as Plan from "@githost/engine/plan";

type PlansPhase =
  | "waiting"
  | "group"
  | "place"
  | "starting"
  | "running"
  | "stopping"
  | "over";

/** An unfinished run's plan. */
interface PlansRun {
  readonly runId: number;
  readonly attempt: number;
  readonly path: string;
  readonly source: string;
  /** The `github` context its jobs get, the run's id, number and attempt in it. */
  readonly github: Plan.JsonObject;
  readonly inputs: Plan.Json;
  /** Its organization's variables as they were when it was planned; the repository's own go over them. */
  readonly orgVars: Readonly<Record<string, string>>;
  /** The branch a checkout puts HEAD on; null leaves it detached. */
  readonly branch: string | null;
  /** Whether its jobs may have the repository's secrets. */
  readonly trusted: boolean;
  /** It waits for its concurrency group. */
  readonly held: boolean;
  readonly tries: number;
}

interface PlansJobDef {
  readonly jobId: number;
  readonly runId: number;
  /** Its id in its file: a matrix's jobs share one. */
  readonly fileId: string;
  /** The call of a reusable workflow it's part of, whose file it's in; undefined for the run's own file's. */
  readonly call: Plan.Call | undefined;
  readonly matrix: Plan.JsonObject;
  readonly strategy: Plan.JsonObject;
  /** It stands for a matrix that waits for an earlier job's outputs, or for a call. */
  readonly late: boolean;
  readonly phase: PlansPhase;
  readonly continues: boolean;
  readonly outputs: PlansOutputs;
}

/** The environment whose rules a job met, and the secrets it names there; "all" as `secrets`. */
interface PlansEnvironment {
  readonly name: string;
  /** Undefined where there was none of the name, and so no rules. */
  readonly id: number | undefined;
  /** The rules it met, as JSON; undefined with the id. */
  readonly rules: string | undefined;
  readonly secrets: readonly string[] | "all";
}

interface PlansJob extends PlansJobDef {
  /** The environment it deploys to, once it's ready; undefined for none. */
  readonly environment: PlansEnvironment | undefined;
  readonly needs: Plan.JsonObject;
  /** The secrets it names; "all" when its file doesn't say which, so it gets every one its run may have. */
  readonly secrets: readonly string[] | "all";
  readonly placedAt: number | null;
  readonly sentAt: number | null;
  readonly nextAt: number | null;
  readonly seenAt: number | null;
  /** When its machine was first heard from, by githost's clock; null until then. */
  readonly ranAt: number | null;
  readonly cancelAt: number | null;
  readonly tries: number;
  readonly error: string | null;
  /** The Container size its `runs-on` names, once it's ready; undefined for the default. */
  readonly instance: Plan.Instance | undefined;
  /** `runs-on: self-hosted`: what it asks of a computer, once it's ready; undefined for a Container. */
  readonly computerAsks: Plan.Computer | undefined;
  /** The computer it was last sent to, which alone may take it, and its name then; undefined for none. */
  readonly computer: { readonly id: string; readonly name: string } | undefined;
}

type PlansOutputs = { readonly [name: string]: string };

export type {
  PlansEnvironment as Environment,
  PlansPhase as Phase,
  PlansRun as Run,
  PlansJobDef as JobDef,
  PlansJob as Job,
  PlansOutputs as Outputs,
};
