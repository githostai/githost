import { type AgentSize, isAgentSize } from "./agent-size.ts";
import { type ImageAsked, imageAskedOf } from "./devcontainer.ts";

/**
 * How the setup its repository asks for (`devcontainer.json`, and its Claude Code settings) went on an agent's machine, as githostd says it
 * (`setup`, beside the session in POST /api/runner/report). Said only where there's something to say: a setup
 * that's under way, or that went as it should at the size the agent has anyway, says nothing.
 */
interface SessionSetup {
  /** Nothing of the file was applied, and this says why, in sentences (lib's devcontainer.ts notes). */
  readonly skipped?: string | undefined;
  /** The file asks for this image, which githost doesn't have: the machine runs on githost's own. */
  readonly image?: ImageAsked | undefined;
  /** It stopped partway, at this: `postCreateCommand failed`. A new machine sets it up again. */
  readonly failed?: string | undefined;
  /** The machine is this size, and the file asked for at least it (`hostRequirements`). */
  readonly size?: AgentSize | undefined;
  /** Its start is waiting for the repository's newest files, which its session begins in (githost/githost#942). */
  readonly getting?: true | undefined;
  /** The repository's Claude Code settings aren't used, and this says why, in sentences. */
  readonly settings?: string | undefined;
}

/** Where its machine keeps what the setup printed. */
const SETUP_LOG = "/workspaces/.codespaces/.persistedshare/creation.log";

const MAX_WORDS = 500;

const wordsOf = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v.slice(0, MAX_WORDS) : undefined;

/** What `v` says of a setup; undefined for nothing, which is never refused. */
function sessionSetupOf(v: unknown): SessionSetup | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const skipped = wordsOf(Reflect.get(v, "skipped"));
  const failed = wordsOf(Reflect.get(v, "failed"));
  const settings = wordsOf(Reflect.get(v, "settings"));
  const size: unknown = Reflect.get(v, "size");
  const image = imageAskedOf(Reflect.get(v, "image"));
  const said: SessionSetup = {
    ...(skipped === undefined ? {} : { skipped }),
    ...(image === undefined ? {} : { image }),
    ...(failed === undefined ? {} : { failed }),
    ...(isAgentSize(size) ? { size } : {}),
    ...(Reflect.get(v, "getting") === true ? { getting: true } : {}),
    ...(settings === undefined ? {} : { settings }),
  };
  return Object.keys(said).length === 0 ? undefined : said;
}

/** It as a row keeps it, its JSON; null for nothing, or for what doesn't read. */
function sessionSetupOfRow(text: string | null): SessionSetup | null {
  return text === null ? null : (sessionSetupOf(JSON.parse(text)) ?? null);
}

export { SETUP_LOG, type SessionSetup, sessionSetupOf, sessionSetupOfRow };
