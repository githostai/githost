// The address of what listens on a port in a machine (program#474): `https://<machine>-<port>.<apps domain>`.
// One label, so one wildcard certificate covers them all, and each port is an origin of its own, on a domain
// that isn't githost's: a page served there reads neither githost's cookies nor another port's.
//
// `<machine>` is an agent's machine as `m<agent id, base 36>`: short enough that a port always fits in DNS's
// 63 characters, where an agent's own name may not. Or it's a person's own codespace by its name, as GitHub
// writes one (`<name>-<port>.app.github.dev`), which always has a hyphen and ends in 16 random characters, so
// neither is taken for the other; a name is 57 characters at most, so its port fits too.

/** A machine, as an address names it: an agent's, or a person's own codespace. */
type AppMachine =
  /** The agent whose machine it is. */
  | { readonly agentId: number }
  /** A codespace of a person's own, by its name. */
  | { readonly codespace: string };

/** A port of a machine, as an address names it. */
type AppAddress = AppMachine & { readonly port: number };

const LABEL = /^m([1-9a-z][0-9a-z]{0,10})-([1-9]\d{0,4})$/;
/** A codespace's name: words of its display name, then 16 random characters (auth's codespace.ts nameOf). */
const CODESPACE = /^(?:[a-z0-9]+-)+[0-9a-z]{16}$/;
const CODESPACE_LABEL = /^((?:[a-z0-9]+-)+[0-9a-z]{16})-([1-9]\d{0,4})$/;
/** The longest name a codespace has: a slug of 40, a hyphen and 16. */
const MAX_CODESPACE = 57;
const MAX_PORT = 65_535;

/** Whether a name could be a codespace of a person's own, so any other asks nothing. */
function isCodespaceName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_CODESPACE &&
    CODESPACE.test(value)
  );
}

/** Whether `port` is one an app can listen on. */
function isPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= MAX_PORT;
}

/** A machine as an address writes it: `m<agent id, base 36>`, or a codespace's name. */
function formatAppMachine(at: AppMachine): string {
  return "agentId" in at ? "m" + at.agentId.toString(36) : at.codespace;
}

/** An address's first label, `<machine>-<port>`. */
function formatAppLabel(at: AppAddress): string {
  return formatAppMachine(at) + "-" + String(at.port);
}

/** What a label names; undefined when it's no address of a port. */
function parseAppLabel(label: string): AppAddress | undefined {
  const agent = LABEL.exec(label);
  if (agent !== null) {
    const agentId = Number.parseInt(agent[1] ?? "", 36);
    const port = Number(agent[2]);
    return Number.isSafeInteger(agentId) && isPort(port)
      ? { agentId, port }
      : undefined;
  }
  const own = CODESPACE_LABEL.exec(label);
  const codespace = own?.[1] ?? "";
  const port = Number(own?.[2]);
  return isCodespaceName(codespace) && isPort(port)
    ? { codespace, port }
    : undefined;
}

/**
 * The origin of a port's page. `apps` is the instance's setting: the domain, with its port where it's
 * served on one of its own, as a local githost is (`localhost:8787`, over http).
 */
function appOrigin(at: AppAddress, apps: string): string {
  return (
    (isLocalApps(apps) ? "http://" : "https://") +
    formatAppLabel(at) +
    "." +
    apps
  );
}

/** Whether `apps` is a githost on this computer, which browsers reach over http. */
function isLocalApps(apps: string): boolean {
  return /^localhost(:\d+)?$/.test(apps);
}

/**
 * The domain a githost at `githost` serves apps under: its setting, or "", none, where that's githost's own domain,
 * one above or below it, or beside it (`apps.example.com` for `git.example.com`). Everything that keeps an app's
 * page off githost rests on the two being different sites: beside it, the page could set githost's cookies, and its
 * requests would count as githost's own. Beside means the same last two labels, so two names under `co.uk` are refused
 * though they'd do: a wrong yes is the one that costs. A githost on this computer is let be, since browsers take no
 * cookie for `localhost` from a name under it.
 */
function appsApart(apps: string, githost: string): string {
  if (isLocalApps(apps)) return apps;
  const site = (host: string): string => host.split(".").slice(-2).join(".");
  const name = apps.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  return name.includes(".") && site(name) !== site(new URL(githost).hostname)
    ? apps
    : "";
}

/** The port a `Host` names under `apps`; undefined for any other host. */
function parseAppHost(host: string, apps: string): AppAddress | undefined {
  const suffix = "." + apps;
  const lower = host.toLowerCase();
  if (apps === "" || !lower.endsWith(suffix)) return undefined;
  return parseAppLabel(lower.slice(0, -suffix.length));
}

/**
 * `path` as a place on an app's own address, to go back to after signing in: one leading slash, since
 * `//host` and `/\host` name another site; `/` for anything else.
 */
function appPath(path: string): string {
  return /^\/(?![/\\])[\x21-\x7e]*$/.test(path) && path.length <= 2048
    ? path
    : "/";
}

export type { AppAddress, AppMachine };
export {
  appOrigin,
  formatAppMachine,
  isCodespaceName,
  appPath,
  appsApart,
  formatAppLabel,
  isLocalApps,
  isPort,
  parseAppHost,
  parseAppLabel,
};
