// `.githost/config`'s settings for a session's start, read at the default branch's tip when a start
// asks (the engine's config action parses it, config.rs): one engine call, never a stored copy.
import type { CodeActions, CodeConfig } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
import type * as Repo from "../repo/repo.ts";

/** The engine's parse of `.githost/config`: its keys and what it ignored, or why it failed. */
type Parsed = CodeConfig;

/** No `.githost/config`: every setting is githost's default. */
const NONE: Parsed = { keys: {}, warnings: [] };

/**
 * `.githost/config` at `commit`, as the engine parses it, read for `forId` (the engine's config, 1).
 * 503 when the engine doesn't answer: a start isn't made on a setting nobody could read.
 */
async function configAt(
  context: Repo.Context,
  forId: number | null,
  commit: string,
): Promise<Parsed> {
  const r = await context.ports.engine.code<CodeActions["config"]["answer"]>(
    await codeGrant(context, forId),
    "config",
    { commit },
  );
  if (!r.ok)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "engine: " + r.message,
    });
  return r.value.config ?? NONE;
}

/** The longest `transcripts_days` counts (main's cap): ten years. */
const MAX_TRANSCRIPT_DAYS = 3650;

/** `transcripts:` as written: kept, not kept, or neither. Any case, since off is easily `Off`. */
function keeps(v: unknown): boolean | undefined {
  if (v === undefined) return true;
  const said = typeof v === "string" ? v.toLowerCase() : "";
  if (said === "off" || said === "false") return false;
  return said === "keep" || said === "on" || said === "true" ? true : undefined;
}

/** `transcripts_days:` as written (the engine's parse keeps every value a string), or undefined. */
function daysOf(v: unknown): number | undefined {
  return typeof v === "string" && /^0*[1-9]\d*$/.test(v)
    ? Math.min(Number(v), MAX_TRANSCRIPT_DAYS)
    : undefined;
}

/**
 * How its sessions' transcripts are kept: `transcripts: off` (or false) keeps none (0 days),
 * `transcripts_days: <n>` keeps them n days, and neither is githost's default (null), as is a value
 * that says neither. A config that doesn't parse is null too, and its error goes with it
 * (StartsHttp's transcripts): the start is refused.
 */
function transcriptDaysOf(p: Parsed): number | null {
  if ("error" in p) return null;
  if (keeps(p.keys["transcripts"]) === false) return 0;
  return daysOf(p.keys["transcripts_days"]) ?? null;
}

/**
 * The folder its roles are in (`roles: <folder>`), each `<role>.md`; null without one, or with one
 * that isn't a plain relative folder, which is the convention's `roles`.
 */
function rolesOf(p: Parsed): string | null {
  if ("error" in p) return null;
  const v = p.keys["roles"];
  if (typeof v !== "string") return null;
  const dir = v.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  return /^[\w.-]+(\/[\w.-]+)*$/.test(dir) && !dir.split("/").includes("..")
    ? dir
    : null;
}

export type { Parsed };
export { configAt, rolesOf, transcriptDaysOf };
