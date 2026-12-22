// githost's own programs in a person's codespace, kept current (githost/program#474). A codespace wakes from its
// saved disk and never from its image again, so what a deploy changed in the image wouldn't reach it: it would
// run the githostd of the day it was made, for ever. So the engine starts it with a command of its own (START),
// given at each start and kept nowhere on the disk, which puts the current ones in place before it runs them.
//
// Where they come from: the machine image this deploy starts. A cron (index.ts `scheduled`) sees, every other
// minute, whether this image's have been read out. Where they haven't, a container is started from the image, with
// no internet and nothing of anyone's in it, and what TOOLS names is read out of it once and kept in the folders
// bucket under the image's digest. No other container can write there, as each reaches its own runner's folder
// alone (agent-egress.ts prefixOf), and no runner's id can be MAKER: auth makes each from 16 hex digits
// (runner-ops.ts). So what's put in place is what the image holds, and no deploy has a step for this. The swap
// itself runs on the disk's own shell, curl, tar and sudo: whoever has root there can change what runs, and the
// disk is its person's.
//
// The set goes in together, since each part talks to the others, and only once its hash is right and its
// githost-runner runs there. When any of it can't be done, the codespace runs what it has. Claude Code and
// everything else on the disk are its person's to change.
/** What's githost's in a machine image (crates/githostd/Dockerfile), from the root. */
const TOOLS = [
  "usr/local/bin/githost-runner",
  "usr/local/bin/githost-trust-intercept",
  "usr/local/bin/gh",
  "etc/profile.d/githost-ssh-env.sh",
  "opt/githost/plugin",
] as const;

/** The ContainerDomain whose container the set is read out of. No runner's id is this: theirs are hex. */
const MAKER = "machine-tools";
const PREFIX = "machine-tools/";
/** Where a codespace gets them, at gateway.internal: `/machine-tools/<image digest>`. */
const TOOLS_PATH = /^\/machine-tools\/([0-9a-f]{64})$/;

/** The set of one image. */
interface MachineTools {
  /** The image's digest, hex. */
  readonly of: string;
  /** Of the archive, hex. */
  readonly sha256: string;
}

/** What this uses of the folders bucket: reading what one was kept with, and keeping one. */
interface Folders {
  head(key: string): Promise<{
    readonly checksums: { readonly sha256?: ArrayBuffer };
  } | null>;
  put(
    key: string,
    value: ArrayBuffer,
    options: { sha256: ArrayBuffer },
  ): Promise<unknown>;
}

/** The digest an image is pinned by, or undefined for one that isn't (local development). */
const digestOf = (image: string | undefined): string | undefined =>
  /@sha256:([0-9a-f]{64})$/.exec(image ?? "")?.[1];

const keyOf = (digest: string): string => PREFIX + digest + ".tar.gz";

const hex = (b: ArrayBuffer): string =>
  Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join(
    "",
  );

/** The set of `digest`'s image, when it has been read out. One R2 call. */
async function toolsOf(
  folders: Pick<Folders, "head">,
  digest: string,
): Promise<MachineTools | undefined> {
  const sha256 = (await folders.head(keyOf(digest)))?.checksums.sha256;
  return sha256 === undefined ? undefined : { of: digest, sha256: hex(sha256) };
}

/** What making the set uses of a Container. */
interface MakerContainer {
  readonly running: boolean;
  start(options: {
    image: string;
    entrypoint: string[];
    instance: "standard-1";
    enableInternet: false;
  }): void;
  exec(
    cmd: string[],
    options: { stdout: "pipe"; stderr: "ignore" },
  ): Promise<{
    output(): Promise<{
      readonly stdout: ArrayBuffer;
      readonly exitCode: number;
    }>;
  }>;
  destroy(): Promise<void>;
}

/** How long the image has to come up: a cold pull takes tens of seconds. */
const MAKE_MS = 3 * 60_000;

/**
 * How long between asks of an image that isn't up, and how many: a fixed number, since each may count toward the
 * Worker's limit. Half a second apart, as they were, a slow pull took 360, over twice what the engine may make.
 */
const MAKE_ASK_MS = 2_000;
const MAKE_ASKS = MAKE_MS / MAKE_ASK_MS;

/** Read the set out of `image` and keep it. */
async function makeTools(
  container: MakerContainer,
  folders: Pick<Folders, "put">,
  image: string,
  digest: string,
  wait: (ms: number) => Promise<void> = (ms) =>
    new Promise((ok) => setTimeout(ok, ms)),
): Promise<void> {
  if (container.running) await container.destroy();
  container.start({
    image,
    entrypoint: ["/bin/sleep", String(MAKE_MS / 1000)],
    instance: "standard-1",
    enableInternet: false,
  });
  try {
    const archive = await read(container, wait);
    const sha256 = await crypto.subtle.digest("SHA-256", archive);
    await folders.put(keyOf(digest), archive, { sha256 });
  } finally {
    await container.destroy();
  }
}

async function read(
  container: MakerContainer,
  wait: (ms: number) => Promise<void>,
): Promise<ArrayBuffer> {
  for (let ask = 1; ; ask++) {
    let ran: { readonly stdout: ArrayBuffer; readonly exitCode: number };
    try {
      const tar = await container.exec(["tar", "-czC", "/", ...TOOLS], {
        stdout: "pipe",
        stderr: "ignore",
      });
      ran = await tar.output();
    } catch (error) {
      // Not up yet.
      if (ask >= MAKE_ASKS) throw error;
      await wait(MAKE_ASK_MS);
      continue;
    }
    if (ran.exitCode !== 0)
      throw new Error("machine tools: tar exited " + String(ran.exitCode));
    return ran.stdout;
  }
}

/**
 * What a codespace woken from its disk runs, as its machine's own user, who may become root. Everything it needs of
 * the machine is tried, and its failure said, before anything there is changed. The marker holds which set is in place.
 */
const START = `
if [ -n "\${GITHOST_TOOLS:-}" ] && [ "$(cat /opt/githost/tools 2>/dev/null)" != "$GITHOST_TOOLS" ]; then
  new=$(mktemp -d) &&
    curl -fsS --retry 3 --max-time 120 -o "$new/set" "$GITHOST_GATEWAY/machine-tools/$GITHOST_TOOLS" &&
    echo "$GITHOST_TOOLS_SHA256  $new/set" | sha256sum -c --status &&
    mkdir "$new/r" && tar -xzf "$new/set" -C "$new/r" &&
    "$new/r/usr/local/bin/githost-runner" --version >/dev/null &&
    sudo -n sh -ec '
      cd "$1"
      chown -R 0:0 .
      for p in ${TOOLS.join(" ")}; do
        mkdir -p "/\${p%/*}"
        rm -rf "/$p.new"
        cp -a "$p" "/$p.new"
      done
      rm -f /opt/githost/tools
      for p in ${TOOLS.join(" ")}; do
        rm -rf "/$p"
        mv "/$p.new" "/$p"
      done
      echo "$2" > /opt/githost/tools
    ' sh "$new/r" "$GITHOST_TOOLS" ||
    echo "githost: couldn't bring in the current githost-runner, so this machine runs the one it has" >&2
  rm -rf "$new" 2>/dev/null || sudo -n rm -rf "$new"
fi
exec /usr/local/bin/githost-trust-intercept /usr/local/bin/githost-runner container
`;

/** How a codespace is started from its disk, with the current set when there is one. */
const startCommand = (
  tools: MachineTools | undefined,
): {
  readonly entrypoint: string[];
  readonly env: Readonly<Record<string, string>>;
} => ({
  // Capabilities cleared before anything runs, as the image's own entrypoint does (crates/githostd/Dockerfile).
  entrypoint: [
    "/usr/bin/tini",
    "--",
    "/usr/bin/setpriv",
    "--ambient-caps=-all",
    "--inh-caps=-all",
    "/bin/sh",
    "-c",
    START,
    "githost-start",
  ],
  env:
    tools === undefined
      ? {}
      : { GITHOST_TOOLS: tools.of, GITHOST_TOOLS_SHA256: tools.sha256 },
});

export {
  MAKER,
  START,
  TOOLS,
  TOOLS_PATH,
  digestOf,
  keyOf,
  MAKE_ASKS,
  makeTools,
  startCommand,
  toolsOf,
  type MachineTools,
  type MakerContainer,
};
