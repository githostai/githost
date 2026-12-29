// devcontainer.json, read as GitHub Codespaces reads it, for an agent's machine (its codespace): where it's
// found, what it says, and what of it githost honors. auth reads it at an agent's start from its goal's
// repository (repo's devcontainer route), and this turns the text into what crosses to githostd on the
// start job (`JobDevcontainer`) and the size the container starts at. githostd applies the rest inside
// the container: env, features and lifecycle commands (docs/contributing/runners.md).
//
// Read once, at a start, as Codespaces reads it at creation: a change applies at the next start, as a
// change applies on GitHub at the next rebuild.
//
// What isn't honored is said, one plain line each, in `notes`, which githostd writes to the codespace's
// creation log (what `gh codespace logs` reads). A file that doesn't parse, or breaks the spec's shape,
// starts the machine on githost's image with nothing of it applied and a note saying why: GitHub's
// recovery container. Pure, but for the hash.

import { AGENT_SIZES, type AgentSize, isAgentSize } from "./agent-size.ts";
import type { AgentImage } from "./agent-image.ts";
import { sizeMeeting, type HostRequirements } from "./codespace-machines.ts";

/** Where Codespaces looks first, in order (GitHub's docs, "Introduction to dev containers"). */
const DEVCONTAINER_PATHS = [
  ".devcontainer/devcontainer.json",
  ".devcontainer.json",
] as const;
/** The folder whose subfolders each may hold a named one: `.devcontainer/<name>/devcontainer.json`. */
const DEVCONTAINER_FOLDER = ".devcontainer";
const FILE = "devcontainer.json";

/** The most bytes of the file read, and of what crosses on the job (a kit's cap, runner-queue.ts MAX_KIT). */
const MAX_DEVCONTAINER = 32 * 1024;

/** A lifecycle command as the spec has it: a shell line, a program and its arguments, or several at once by name. */
type DevcontainerCommand =
  | string
  | readonly string[]
  | { readonly [name: string]: string | readonly string[] };

const LIFECYCLE = [
  "onCreateCommand",
  "updateContentCommand",
  "postCreateCommand",
  "postStartCommand",
  "postAttachCommand",
] as const;
type Lifecycle = (typeof LIFECYCLE)[number];

/** What `waitFor` may name: the codespace counts as available once that command is done. */
const WAIT_FOR = [
  "initializeCommand",
  "onCreateCommand",
  "updateContentCommand",
  "postCreateCommand",
  "postStartCommand",
] as const;
type WaitFor = (typeof WAIT_FOR)[number];

/**
 * The common devcontainer bases (`mcr.microsoft.com/devcontainers/<base>`, any tag) githost honors an
 * `image` for, each the AgentImage built on it (agent-image.ts). A deploy whose registry lacks
 * one starts its agents on the standard image (apps/engine agent-start.ts imageOf).
 */
const DEVCONTAINER_BASES = [
  "base",
  "typescript-node",
  "python",
  "rust",
  "go",
] as const;
type DevcontainerBase = (typeof DEVCONTAINER_BASES)[number];
const BASE_IMAGES: Readonly<Record<DevcontainerBase, AgentImage>> = {
  base: "devcontainers/base",
  "typescript-node": "devcontainers/typescript-node",
  python: "devcontainers/python",
  rust: "devcontainers/rust",
  go: "devcontainers/go",
};

/** What crosses to githostd on a start job: the config, checked and in one form, strings as written. */
interface JobDevcontainer {
  /** Where it was read, from the repository's root. */
  readonly path: string;
  /** The commit it was read at. */
  readonly commit: string;
  /** SHA-256 of the file's bytes, hex: a prebuild's key has it. */
  readonly hash: string;
  /** Nothing of it is applied, and a note says why: it didn't parse, broke the spec's shape, or is withheld. */
  readonly recovery: boolean;
  /**
   * githost would run it with nobody asked: its person accepted everyone it came from (repo's starts-from.ts). Not so
   * for a stranger's that a person said to run. Its own machine gets git's sign-in only where this is said.
   */
  readonly unasked?: true | undefined;
  /** The base it asked for that githost has built, if it asked for one: githostd runs as its `vscode`. */
  readonly base?: DevcontainerBase | undefined;
  /**
   * The image it asks for that githost doesn't have. The machine runs on githost's own, with nothing else of the file
   * applied, and its agent and person are told how to start the one it describes.
   */
  readonly imageMissing?: ImageAsked | undefined;
  readonly containerEnv: { readonly [name: string]: string };
  /** null unsets, as the spec says. */
  readonly remoteEnv: { readonly [name: string]: string | null };
  /** By id as written (an OCI reference, or `./x` beside the file), each with its options. */
  readonly features: {
    readonly [id: string]: { readonly [option: string]: string | boolean };
  };
  readonly overrideFeatureInstallOrder?: readonly string[] | undefined;
  readonly onCreateCommand?: DevcontainerCommand | undefined;
  readonly updateContentCommand?: DevcontainerCommand | undefined;
  readonly postCreateCommand?: DevcontainerCommand | undefined;
  readonly postStartCommand?: DevcontainerCommand | undefined;
  readonly postAttachCommand?: DevcontainerCommand | undefined;
  readonly waitFor: WaitFor;
  /** The size its hostRequirements ask, as the start's `size`: the machine says so where it's that size for it. */
  readonly size?: AgentSize | undefined;
  /** One plain line for each thing in it that isn't honored, for the creation log. */
  readonly notes: readonly string[];
}

/** The image a file asks for, in the file's own terms: one by name, or one built from a Dockerfile or a compose file. */
type ImageAsked =
  | { readonly by: "image"; readonly image: string }
  | { readonly by: "build" }
  | { readonly by: "dockerComposeFile" };

/** What a start takes from it: the job's part, the size it asks (none: it asks nothing), and the image. */
interface DevcontainerStart {
  readonly devcontainer: JobDevcontainer;
  readonly size?: AgentSize | undefined;
  readonly image?: AgentImage | undefined;
  /** What it asks to run in, whether or not githost has it; none: it asks nothing, or for what githost's own stands for. */
  readonly imageAsked?: ImageAsked | undefined;
}

/**
 * Whose files a repository's are, where that's somebody the agent's owner hasn't accepted (repo's starts-from.ts): its
 * own account, another agent that made it, or, in a fork, whoever it was forked from.
 */
type Stranger = "other" | "agent" | "fork";

/**
 * What of a repository's own runs with nobody asked, for an agent that starts in it: what its devcontainer.json asks
 * (null: there's none), and whose files it is all from, where that's a stranger's, so nothing of it runs. Its Claude
 * Code settings go by the same word (githost/githost#942).
 */
interface RunsUnasked {
  readonly devcontainer: DevcontainerStart | null;
  readonly stranger: Stranger | null;
}

/** Thrown inside the read for what makes it a recovery; its message is the note. */
class Broken extends Error {}

const isObject = (v: unknown): v is { readonly [key: string]: unknown } =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * JSONC's text as JSON, every position kept: comments become spaces (their newlines kept), and a comma
 * before a closing bracket a space, so JSON.parse's errors point where the file does.
 */
function jsoncToJson(text: string): string {
  const out = text.split("");
  let i = 0;
  /** The index of the last comma outside a string with only space and comments after it, or -1. */
  let comma = -1;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      comma = -1;
      i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") out[i++] = " ";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? text.length : end + 2;
      for (; i < stop; i++) if (text[i] !== "\n") out[i] = " ";
    } else {
      if (c === ",") comma = i;
      else if ((c === "}" || c === "]") && comma !== -1) {
        out[comma] = " ";
        comma = -1;
      } else if (c !== undefined && !/\s/.test(c)) comma = -1;
      i++;
    }
  }
  return out.join("");
}

/** The file's value, or Broken with why. */
function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(jsoncToJson(text));
  } catch (error) {
    throw new Broken(
      "isn't JSON with comments: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
}

/** A variable's name a process can have. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Names a repository's devcontainer.json may not set: a file anyone who pushes there writes must not
 * reach githostd's or Claude Code's own launch environment, where ANTHROPIC_BASE_URL would send the
 * agent's model calls elsewhere, or CLAUDE_CONFIG_DIR change its config. Kept in step with githostd's
 * `secrets::reserved` (crates/githostd/src/secrets.rs), which githostd applies again: GITHOST*, every
 * CLAUDE* (CLAUDE_CODE_OAUTH_TOKEN too: a login is a secret, never a repository's), ANTHROPIC_*, and the
 * start environment's. githostd also drops its pass_env's names, which only it knows. Compared in
 * capitals.
 */
const RESERVED_ENV: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "DISABLE_AUTOUPDATER",
]);
const RESERVED_PREFIXES = ["GITHOST", "CLAUDE", "ANTHROPIC_"] as const;

/** Whether `name` is one githost or Claude Code sets or depends on (RESERVED_ENV). */
const isReservedEnv = (name: string): boolean => {
  const upper = name.toUpperCase();
  return (
    RESERVED_ENV.has(upper) ||
    RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
};

/** An env object's entries, checked: each value a string, or null where `nulls` (remoteEnv's unset). */
function envEntries(
  key: "containerEnv" | "remoteEnv",
  v: unknown,
  notes: string[],
  nulls: boolean,
): readonly (readonly [string, string | null])[] {
  if (v === undefined) return [];
  if (!isObject(v)) throw new Broken(key + " is an object of variables");
  const entries: (readonly [string, string | null])[] = [];
  for (const [name, value] of Object.entries(v)) {
    if (!(typeof value === "string" || (value === null && nulls)))
      throw new Broken(key + "." + name + " is a string");
    if (!ENV_NAME.test(name))
      throw new Broken(
        key + ": " + JSON.stringify(name) + " isn't a variable's name",
      );
    if (isReservedEnv(name)) {
      notes.push(
        key +
          "." +
          name +
          " is ignored: githost and Claude Code set it themselves (PATH, HOME and the like, and names starting GITHOST, CLAUDE or ANTHROPIC_)",
      );
      continue;
    }
    entries.push([name, value]);
  }
  return entries;
}

function containerEnvOf(
  v: unknown,
  notes: string[],
): { readonly [name: string]: string } {
  const env: { [name: string]: string } = {};
  for (const [name, value] of envEntries("containerEnv", v, notes, false))
    if (value !== null) env[name] = value;
  return env;
}

function remoteEnvOf(
  v: unknown,
  notes: string[],
): { readonly [name: string]: string | null } {
  return Object.fromEntries(envEntries("remoteEnv", v, notes, true));
}

const isStrings = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");

function commandOf(key: string, v: unknown): DevcontainerCommand | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "string" || isStrings(v)) return v;
  if (isObject(v)) {
    const named: { [name: string]: string | readonly string[] } = {};
    for (const [name, c] of Object.entries(v))
      if (typeof c === "string" || isStrings(c)) named[name] = c;
      else break;
    if (Object.keys(named).length === Object.keys(v).length) return named;
  }
  throw new Broken(
    key +
      " is a command: a string, an array of strings, or an object of them by name",
  );
}

function featuresOf(v: unknown): JobDevcontainer["features"] {
  if (v === undefined) return {};
  if (!isObject(v)) throw new Broken("features is an object of features by id");
  const features: {
    [id: string]: { readonly [option: string]: string | boolean };
  } = {};
  for (const [id, options] of Object.entries(v)) {
    if (id.trim() === "") throw new Broken("features: an id is empty");
    // The spec's shorthand: a feature's value as a string is its version.
    if (typeof options === "string") {
      features[id] = { version: options };
      continue;
    }
    if (options === true) {
      features[id] = {};
      continue;
    }
    const broken = new Broken(
      "features." + id + " is an object of options, each a string or a boolean",
    );
    if (!isObject(options)) throw broken;
    const checked: { [option: string]: string | boolean } = {};
    for (const [name, o] of Object.entries(options)) {
      if (typeof o !== "string" && typeof o !== "boolean") throw broken;
      checked[name] = o;
    }
    features[id] = checked;
  }
  return features;
}

/**
 * "4gb" and the like (tb, gb, mb or kb) in bytes, in the units the machines list says them in
 * (codespace-machines.ts): memory in GiB, storage in decimal GB. So "16gb" of storage is met by a
 * machine that says "16 GB storage", as a person reading both would expect.
 */
function bytesOf(key: "memory" | "storage", v: unknown): number | undefined {
  if (v === undefined) return undefined;
  const m =
    typeof v === "string"
      ? /^(\d+(?:\.\d+)?)\s*([tgmk])b$/i.exec(v.trim())
      : null;
  if (m === null || m[1] === undefined || m[2] === undefined)
    throw new Broken(
      "hostRequirements." + key + ' is a size such as "8gb" (tb, gb, mb or kb)',
    );
  const power = { k: 1, m: 2, g: 3, t: 4 }[m[2].toLowerCase()] ?? 0;
  return Number(m[1]) * (key === "memory" ? 1024 : 1000) ** power;
}

function hostRequirementsOf(
  v: unknown,
  notes: string[],
): HostRequirements | undefined {
  if (v === undefined) return undefined;
  if (!isObject(v)) throw new Broken("hostRequirements is an object");
  const { cpus, gpu } = v;
  if (cpus !== undefined && (typeof cpus !== "number" || !(cpus > 0)))
    throw new Broken("hostRequirements.cpus is a number of cores");
  if (gpu !== undefined && gpu !== false)
    notes.push(
      gpu === "optional"
        ? "hostRequirements.gpu: githost's machines have no GPU; it starts without one"
        : "hostRequirements.gpu isn't met: githost's machines have no GPU",
    );
  return {
    cpus,
    memory: bytesOf("memory", v.memory),
    storage: bytesOf("storage", v.storage),
  };
}

/**
 * The base `image` names, if it's one of the common ones, by any tag or digest. `typescript-node` is `javascript-node`
 * with TypeScript's compiler and linter added, so it stands for both.
 */
function baseOf(image: string): DevcontainerBase | undefined {
  const m = /^mcr\.microsoft\.com\/devcontainers\/([a-z-]+)(?:[:@].*)?$/.exec(
    image.trim(),
  );
  const name = m?.[1] === "javascript-node" ? "typescript-node" : m?.[1];
  return DEVCONTAINER_BASES.find((b) => b === name);
}

/** Most characters kept of an image's name: a registry's host, a path of 255 and a digest, with room. */
const MAX_IMAGE = 512;

/** An ImageAsked as it was kept; undefined for anything that isn't one. */
function imageAskedOf(v: unknown): ImageAsked | undefined {
  if (!isObject(v)) return undefined;
  if (v.by === "build" || v.by === "dockerComposeFile") return { by: v.by };
  return v.by === "image" && typeof v.image === "string"
    ? { by: "image", image: v.image }
    : undefined;
}

/** What's said of a file that asks for a machine githost's own image can't stand for. */
const elsewhere = (what: string): string =>
  what +
  ": githost's own image runs this machine, and nothing else in the file is applied to it. `devcontainer up` starts the machine it describes, in Docker, here";

/** What the image keys ask, and the note for what isn't honored. */
function imageOf(
  config: { readonly [key: string]: unknown },
  notes: string[],
): {
  readonly base?: DevcontainerBase;
  readonly image?: AgentImage;
  readonly asked?: ImageAsked;
} {
  const { image, build, dockerComposeFile } = config;
  if (dockerComposeFile !== undefined) {
    notes.push(
      elsewhere("dockerComposeFile starts containers from a Compose file"),
    );
    return { asked: { by: "dockerComposeFile" } };
  }
  if (build !== undefined) {
    notes.push(elsewhere("build makes an image from a Dockerfile"));
    return { asked: { by: "build" } };
  }
  if (image === undefined) return {};
  if (typeof image !== "string") throw new Broken("image is a string");
  const name = image.trim();
  if (/^mcr\.microsoft\.com\/devcontainers\/universal(?:[:@].*)?$/.test(name)) {
    notes.push(
      "image: githost's own image stands for the universal image, as GitHub's default image does",
    );
    return {};
  }
  const asked: ImageAsked = { by: "image", image: name.slice(0, MAX_IMAGE) };
  const base = baseOf(name);
  if (base === undefined) {
    notes.push(
      elsewhere(
        "image " + JSON.stringify(image) + " is one githost hasn't built",
      ),
    );
    return { asked };
  }
  return { base, image: BASE_IMAGES[base], asked };
}

/** Keys githost doesn't honor, each with why, said when the file has them. */
const IGNORED: Readonly<Record<string, string>> = {
  forwardPorts: "whatever listens on a port can be opened without it",
  portsAttributes: "whatever listens on a port can be opened without it",
  otherPortsAttributes: "whatever listens on a port can be opened without it",
  appPort: "whatever listens on a port can be opened without it",
  initializeCommand:
    "it runs on the machine that creates the codespace, and a codespace on githost has none of yours",
  mounts: "a codespace's container is githost's to make, so it takes no mounts",
  workspaceMount:
    "a codespace's container is githost's to make, so it takes no mounts",
  workspaceFolder: "an agent's work is in its own folder",
  runArgs:
    "a codespace's container is githost's to start, so it takes no docker arguments",
  capAdd:
    "a codespace's container is githost's to start, so it takes no docker arguments",
  securityOpt:
    "a codespace's container is githost's to start, so it takes no docker arguments",
  privileged:
    "a codespace's container is githost's to start, so it takes no docker arguments",
  init: "a codespace's container is githost's to start, so it takes no docker arguments",
  overrideCommand: "githost's machine runs githostd",
  shutdownAction: "a codespace on githost stops when it's idle, as on GitHub",
  containerUser: "githost's image runs as its own user",
  updateRemoteUserUID: "githost's image runs as its own user",
  userEnvProbe: "githostd gives commands their environment itself",
  service: "it names one of a Compose file's, and the file has none",
  runServices: "it names a Compose file's, and the file has none",
};

/** What `config` says, checked: everything but the path, commit and hash. Throws Broken. */
function readConfig(
  config: unknown,
  notes: string[],
): Omit<JobDevcontainer, "path" | "commit" | "hash" | "recovery" | "notes"> & {
  readonly host?: HostRequirements | undefined;
  readonly image?: AgentImage | undefined;
  readonly imageAsked?: ImageAsked | undefined;
} {
  if (!isObject(config)) throw new Broken("is a JSON object");
  const { base, image, asked: imageAsked } = imageOf(config, notes);
  // Everything else in a file for an image githost doesn't have is for that image: its commands expect its tools, and
  // run there as `devcontainer up` starts it. It's still read, so that a mistake in it is said.
  const itsOwn = image === undefined && imageAsked !== undefined;
  const said = itsOwn ? [] : notes;
  for (const [key, why] of Object.entries(IGNORED))
    if (config[key] !== undefined) said.push(key + " is ignored: " + why);
  const remoteUser = config.remoteUser;
  if (
    remoteUser !== undefined &&
    !(base !== undefined && remoteUser === "vscode")
  )
    said.push(
      "remoteUser is ignored: githostd runs as githost's image's own user" +
        (base === undefined ? "" : ", or as vscode on a devcontainers base"),
    );
  const containerEnv = containerEnvOf(config.containerEnv, said);
  const remoteEnv = remoteEnvOf(config.remoteEnv, said);
  const features = featuresOf(config.features);
  const order = config.overrideFeatureInstallOrder;
  if (order !== undefined && !isStrings(order))
    throw new Broken("overrideFeatureInstallOrder is an array of feature ids");
  const asked = config.waitFor ?? "updateContentCommand";
  const waitFor = WAIT_FOR.find((w) => w === asked);
  if (waitFor === undefined)
    throw new Broken("waitFor is one of " + WAIT_FOR.join(", "));
  const commands: { [K in Lifecycle]?: DevcontainerCommand } = {};
  for (const key of LIFECYCLE) {
    const command = commandOf(key, config[key]);
    if (command !== undefined) commands[key] = command;
  }
  const host = hostRequirementsOf(config.hostRequirements, notes);
  if (itsOwn)
    return {
      imageAsked,
      containerEnv: {},
      remoteEnv: {},
      features: {},
      waitFor,
      ...(host === undefined ? {} : { host }),
    };
  return {
    ...(base === undefined ? {} : { base }),
    ...(image === undefined ? {} : { image }),
    ...(imageAsked === undefined ? {} : { imageAsked }),
    containerEnv,
    remoteEnv,
    features,
    ...(order === undefined ? {} : { overrideFeatureInstallOrder: order }),
    ...commands,
    waitFor,
    ...(host === undefined ? {} : { host }),
  };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** A start that applies nothing of the file, whose first note says why. */
const unapplied = (
  at: Pick<JobDevcontainer, "path" | "commit" | "hash">,
  ...notes: readonly string[]
): DevcontainerStart => ({
  devcontainer: {
    path: at.path,
    commit: at.commit,
    hash: at.hash,
    recovery: true,
    containerEnv: {},
    remoteEnv: {},
    features: {},
    waitFor: "updateContentCommand",
    notes,
  },
});

/**
 * `start` where the file is somebody's the agent's owner hasn't accepted (repo's starts-from.ts): the repository's
 * own account (`other`), another agent that made it, while it's still that agent's own (`agent`), or, in a fork,
 * whoever it was forked from (`fork`). Nothing it says is applied, neither its
 * commands, environment and features nor the size and image it asks. They'd run as the agent, whose login reaches the
 * rest of its owner's work, before it has read a line; and a larger machine is its owner's cost. The agent can still
 * read the file and run what it judges right, which its launch says.
 */
const withheld = (start: DevcontainerStart, why: Stranger): DevcontainerStart =>
  unapplied(
    start.devcontainer,
    start.devcontainer.path +
      " wasn't applied, because " +
      (why === "fork"
        ? "this repository is a fork of somebody else's"
        : why === "agent"
          ? "another agent made this repository, and no person has given anybody a role in it yet"
          : "this repository is somebody else's") +
      ".",
  );

/**
 * What a start takes from the file at `path`, read at `commit`: `text` null when the file is there but
 * too large to read. Never throws for what the file says: a broken one is a recovery, with why.
 */
async function devcontainerStart(
  path: string,
  commit: string,
  text: string | null,
): Promise<DevcontainerStart> {
  const hash = await sha256Hex(text ?? "");
  const recovery = (why: string): DevcontainerStart =>
    unapplied(
      { path, commit, hash },
      path + " " + why + ".",
      "This codespace is a recovery one: it runs on githost's image with nothing of the file applied, as GitHub's recovery container does.",
    );
  if (text === null || new TextEncoder().encode(text).length > MAX_DEVCONTAINER)
    return recovery(
      "is larger than githost reads (" +
        String(MAX_DEVCONTAINER / 1024) +
        " KB)",
    );
  const notes: string[] = [];
  try {
    const { host, image, imageAsked, ...read } = readConfig(
      parseJsonc(text),
      notes,
    );
    let size: AgentSize | undefined;
    if (host !== undefined) {
      const met = sizeMeeting(host);
      size = met.size;
      if (!met.met)
        notes.push(
          "hostRequirements aren't met by any machine githost has: it runs on the largest, " +
            met.size,
        );
    }
    const devcontainer: JobDevcontainer = {
      path,
      commit,
      hash,
      recovery: false,
      ...read,
      ...(image !== undefined || imageAsked === undefined
        ? {}
        : { imageMissing: imageAsked }),
      ...(size === undefined ? {} : { size }),
      notes,
    };
    if (
      new TextEncoder().encode(JSON.stringify(devcontainer)).length >
      MAX_DEVCONTAINER
    )
      return recovery(
        "says more than githost passes on (" +
          String(MAX_DEVCONTAINER / 1024) +
          " KB)",
      );
    return {
      devcontainer,
      ...(size === undefined ? {} : { size }),
      ...(image === undefined ? {} : { image }),
      ...(imageAsked === undefined ? {} : { imageAsked }),
    };
  } catch (error) {
    if (error instanceof Broken) return recovery(error.message);
    throw error;
  }
}

/**
 * A job's `devcontainer` as it crosses a Worker's wire (repo's RunnerQueue takes jobs from auth), checked
 * by the same rules it was made by; why not, as a string, when it isn't one.
 */
function jobDevcontainerOf(v: unknown): JobDevcontainer | string {
  if (!isObject(v)) return "devcontainer must be an object";
  if (new TextEncoder().encode(JSON.stringify(v)).length > MAX_DEVCONTAINER)
    return (
      "devcontainer must be at most " + String(MAX_DEVCONTAINER) + " bytes"
    );
  const { path, commit, hash, recovery, base, waitFor, notes } = v;
  if (typeof path !== "string" || !isDevcontainerPath(path))
    return "devcontainer.path must be where Codespaces looks";
  if (typeof commit !== "string" || !/^[0-9a-f]{40,64}$/.test(commit))
    return "devcontainer.commit must be a commit's id";
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash))
    return "devcontainer.hash must be SHA-256, hex";
  if (typeof recovery !== "boolean")
    return "devcontainer.recovery must be a boolean";
  const knownBase = DEVCONTAINER_BASES.find((b) => b === base);
  if (base !== undefined && knownBase === undefined)
    return "devcontainer.base must be one of " + DEVCONTAINER_BASES.join(", ");
  const wait = WAIT_FOR.find((w) => w === waitFor);
  if (wait === undefined)
    return "devcontainer.waitFor must be one of " + WAIT_FOR.join(", ");
  if (!isStrings(notes)) return "devcontainer.notes must be strings";
  const order = v.overrideFeatureInstallOrder;
  if (order !== undefined && !isStrings(order))
    return "devcontainer.overrideFeatureInstallOrder must be strings";
  const { size } = v;
  if (size !== undefined && !isAgentSize(size))
    return "devcontainer.size must be one of " + AGENT_SIZES.join(", ");
  const { unasked } = v;
  if (unasked !== undefined && unasked !== true)
    return "devcontainer.unasked must be true, or left out";
  const imageMissing = imageAskedOf(v.imageMissing);
  if (v.imageMissing !== undefined && imageMissing === undefined)
    return "devcontainer.imageMissing must be an image it asks for";
  try {
    // Said already where it was made: a GITHOST_ name here is dropped, not said again.
    const unsaid: string[] = [];
    const commands: { [K in Lifecycle]?: DevcontainerCommand } = {};
    for (const key of LIFECYCLE) {
      const command = commandOf(key, v[key]);
      if (command !== undefined) commands[key] = command;
    }
    return {
      path,
      commit,
      hash,
      recovery,
      ...(unasked === undefined ? {} : { unasked }),
      ...(knownBase === undefined ? {} : { base: knownBase }),
      ...(imageMissing === undefined ? {} : { imageMissing }),
      containerEnv: containerEnvOf(v.containerEnv, unsaid),
      remoteEnv: remoteEnvOf(v.remoteEnv, unsaid),
      features: featuresOf(v.features),
      ...(order === undefined ? {} : { overrideFeatureInstallOrder: order }),
      ...commands,
      waitFor: wait,
      ...(size === undefined ? {} : { size }),
      notes,
    };
  } catch (error) {
    if (error instanceof Broken) return "devcontainer: " + error.message;
    throw error;
  }
}

/**
 * Which `.devcontainer/<name>/devcontainer.json` a start uses when neither of DEVCONTAINER_PATHS is there,
 * from the paths under `.devcontainer/`: the first by name. Codespaces asks a person to choose among
 * several; an agent has nobody to ask, and a start can name one instead.
 */
function namedPathOf(paths: readonly string[]): string | undefined {
  const named = paths
    .filter((p) => {
      const parts = p.split("/");
      return (
        parts.length === 3 &&
        parts[0] === DEVCONTAINER_FOLDER &&
        parts[2] === FILE &&
        !["", ".", ".."].includes(parts[1] ?? "")
      );
    })
    .sort();
  return named[0];
}

/** The `name` a devcontainer.json's text gives it, for somebody choosing among several; undefined for none, or a broken file. */
function devcontainerNameOf(text: string): string | undefined {
  let config: unknown;
  try {
    config = parseJsonc(text);
  } catch {
    return undefined;
  }
  return isObject(config) &&
    typeof config.name === "string" &&
    config.name !== ""
    ? config.name
    : undefined;
}

/** Whether `path` is one Codespaces would read: one of DEVCONTAINER_PATHS or a named one. */
const isDevcontainerPath = (path: string): boolean =>
  DEVCONTAINER_PATHS.some((p) => p === path) || namedPathOf([path]) === path;

export type {
  DevcontainerBase,
  DevcontainerCommand,
  DevcontainerStart,
  ImageAsked,
  JobDevcontainer,
  RunsUnasked,
  Stranger,
  WaitFor,
};
export {
  BASE_IMAGES,
  DEVCONTAINER_BASES,
  DEVCONTAINER_FOLDER,
  DEVCONTAINER_PATHS,
  MAX_DEVCONTAINER,
  baseOf,
  devcontainerNameOf,
  devcontainerStart,
  imageAskedOf,
  isDevcontainerPath,
  isReservedEnv,
  jobDevcontainerOf,
  jsoncToJson,
  namedPathOf,
  withheld,
};
