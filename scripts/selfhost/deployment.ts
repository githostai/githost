// Each deploy recorded as a deployment on a repository (githost#268), where people already look: its
// Deployments page, `gh api`, GitHub's clients. Off unless both settings are given, and never the reason
// a deploy fails: each call has a short timeout, and anything that goes wrong is a warning.
//
//   GITHOST_DEPLOYMENTS_REPO   the repository's address, https://githost.ai/githost/githost or a GitHub one
//   GITHOST_DEPLOYMENTS_TOKEN  a token that may write deployments there, and need do nothing else
//   GITHOST_DEPLOY_LABEL       optional: what whoever deploys calls this one ("43"), said in the record
//
// A deploy only goes forward, so going back is a deploy of an earlier commit, recorded like any other; its
// success marks the one before inactive. The end is recorded synchronously (`endDeployment`), since a deploy
// stops with process.exit, which waits for nothing.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const REPO_VAR = "GITHOST_DEPLOYMENTS_REPO";
export const TOKEN_VAR = "GITHOST_DEPLOYMENTS_TOKEN";
export const LABEL_VAR = "GITHOST_DEPLOY_LABEL";

/** GitHub's limit on a status's description. */
export const DESCRIPTION_MAX = 140;
const TIMEOUT_MS = 10_000;

/** Where deploys are recorded, and with what. */
export interface Recording {
  /** The REST API's base: `<origin>/api/v3`, or GitHub's own. */
  readonly api: string;
  /** `owner/name`. */
  readonly repo: string;
  /** The repository's page, for links. */
  readonly page: string;
  readonly token: string;
  /** What whoever deploys calls this one, or "" for nothing. */
  readonly label: string;
}

/** A deployment made at the start, to record the end on. */
export interface Started {
  readonly statuses: string;
}

/**
 * The recording the environment asks for: undefined when it asks for none, a sentence when it asks
 * for one it can't have.
 */
export function recordingFrom(
  env: Readonly<Record<string, string | undefined>>,
): Recording | string | undefined {
  const address = env[REPO_VAR] ?? "";
  const token = env[TOKEN_VAR] ?? "";
  if (address === "" && token === "") return undefined;
  if (address === "" || token === "")
    return `${address === "" ? REPO_VAR : TOKEN_VAR} isn't set, and ${address === "" ? TOKEN_VAR : REPO_VAR} is`;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return `${REPO_VAR} isn't an address: ${address}`;
  }
  const parts = url.pathname.split("/").filter((p) => p !== "");
  // http only where nothing on the way could read the token: this machine.
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (
    !(url.protocol === "https:" || (loopback && url.protocol === "http:")) ||
    parts.length !== 2
  )
    return `${REPO_VAR} is a repository's https address, such as https://githost.ai/githost/githost: ${address}`;
  const repo = `${parts[0]}/${parts[1]}`;
  return {
    api:
      url.host === "github.com"
        ? "https://api.github.com"
        : `${url.origin}/api/v3`,
    repo,
    page: `${url.origin}/${repo}`,
    token,
    label: env[LABEL_VAR] ?? "",
  };
}

/** A description within GitHub's limit. */
export function described(text: string): string {
  return text.length <= DESCRIPTION_MAX
    ? text
    : `${text.slice(0, DESCRIPTION_MAX - 1)}…`;
}

/** What one deploy is called in its record: its label, or its commit. */
export function deployName(recording: Recording, commit: string): string {
  return recording.label !== ""
    ? `Deploy ${recording.label}`
    : `Deploy of ${commit.slice(0, 12)}`;
}

/** The deployment a deploy starts with, as POST …/deployments takes it. */
export function deploymentBody(
  recording: Recording,
  {
    sha,
    host,
    dirty,
    workers,
  }: { sha: string; host: string; dirty: boolean; workers: readonly string[] },
): Record<string, unknown> {
  return {
    ref: sha,
    environment: host,
    production_environment: true,
    // The checks on a commit say nothing about whether it may be deployed here; the deploy decides.
    required_contexts: [],
    description: described(
      `${deployName(recording, sha)}${dirty ? ", with changes not committed" : ""}`,
    ),
    payload: {
      label: recording.label,
      dirty,
      workers,
    },
  };
}

/** A status, as POST …/statuses takes it. */
export function statusBody(
  recording: Recording,
  {
    state,
    sha,
    host,
    description,
  }: {
    state: "in_progress" | "success" | "failure";
    sha: string;
    host: string;
    description: string;
  },
): Record<string, unknown> {
  return {
    state,
    log_url: `${recording.page}/commit/${sha}`,
    environment_url: `https://${host}`,
    description: described(description),
  };
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/** POST `body` to `url`; a sentence on what went wrong, or the answer's JSON. */
async function post(
  recording: Recording,
  url: string,
  body: Record<string, unknown>,
  fetcher: Fetch,
): Promise<{ ok: true; json: unknown } | { ok: false; why: string }> {
  try {
    const r = await fetcher(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${recording.token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "githost-selfhost",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await r.text();
    if (!r.ok)
      return { ok: false, why: `${r.status} ${text.slice(0, 200).trim()}` };
    return { ok: true, json: JSON.parse(text) as unknown };
  } catch (e) {
    return { ok: false, why: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Record the start: the deployment, and its in_progress status. A sentence on what went wrong, or the
 * deployment to end on.
 */
export async function startDeployment(
  recording: Recording,
  deploy: {
    sha: string;
    host: string;
    dirty: boolean;
    workers: readonly string[];
  },
  fetcher: Fetch = fetch,
): Promise<Started | string> {
  const made = await post(
    recording,
    `${recording.api}/repos/${recording.repo}/deployments`,
    deploymentBody(recording, deploy),
    fetcher,
  );
  if (!made.ok) return `the deployment wasn't made: ${made.why}`;
  const statuses =
    typeof made.json === "object" &&
    made.json !== null &&
    "statuses_url" in made.json &&
    typeof made.json.statuses_url === "string"
      ? made.json.statuses_url
      : undefined;
  if (statuses === undefined)
    return "the deployment was made, but its answer has no statuses_url";
  const status = await post(
    recording,
    statuses,
    statusBody(recording, {
      state: "in_progress",
      sha: deploy.sha,
      host: deploy.host,
      description: `${deployName(recording, deploy.sha)}: started`,
    }),
    fetcher,
  );
  if (!status.ok)
    return `the deployment was made, but not its in_progress status: ${status.why}`;
  return { statuses };
}

/** Record how it ended, as a status; a sentence on what went wrong, or undefined. */
export async function endStatus(
  recording: Recording,
  started: Started,
  end: {
    state: "success" | "failure";
    sha: string;
    host: string;
    description: string;
  },
  fetcher: Fetch = fetch,
): Promise<string | undefined> {
  const r = await post(
    recording,
    started.statuses,
    statusBody(recording, end),
    fetcher,
  );
  return r.ok ? undefined : `how it ended wasn't recorded: ${r.why}`;
}

/**
 * `endStatus`, waited for in another process, so it can run in a deploy that's about to exit. A
 * sentence on what went wrong, or undefined.
 */
export function endDeployment(
  recording: Recording,
  started: Started,
  end: {
    state: "success" | "failure";
    sha: string;
    host: string;
    description: string;
  },
): string | undefined {
  const r = spawnSync(
    process.execPath,
    [fileURLToPath(import.meta.url), JSON.stringify({ started, end })],
    {
      env: {
        ...process.env,
        [REPO_VAR]: recording.page,
        [TOKEN_VAR]: recording.token,
        [LABEL_VAR]: recording.label,
      },
      encoding: "utf8",
      timeout: TIMEOUT_MS + 5_000,
    },
  );
  if (r.error !== undefined)
    return `how it ended wasn't recorded: ${r.error.message}`;
  const said = r.stdout.trim();
  return said === "" ? undefined : said;
}

// The other process endDeployment starts: it prints only what went wrong.
if (import.meta.main) {
  const recording = recordingFrom(process.env);
  const arg = process.argv[2] ?? "";
  if (typeof recording !== "object") {
    process.stdout.write("how it ended wasn't recorded: no recording here");
  } else {
    const { started, end } = JSON.parse(arg) as {
      started: Started;
      end: Parameters<typeof endStatus>[2];
    };
    const problem = await endStatus(recording, started, end);
    if (problem !== undefined) process.stdout.write(problem);
  }
}
