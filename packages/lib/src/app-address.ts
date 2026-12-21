// The address of what listens on a port in an agent's machine (program#474):
// `https://<machine>-<port>.<apps domain>`. One label, so one wildcard certificate covers them all, and
// each port is an origin of its own, on a domain that isn't githost's: a page served there reads
// neither githost's cookies nor another port's.
//
// `<machine>` is `m<agent id, base 36>`: short enough that a port always fits in DNS's 63 characters,
// where an agent's own name may not. It never has a hyphen, so a codespace with a name of its own, which
// always has one, can have that name here without being taken for an agent.

/** A port of a machine, as an address names it. */
interface AppAddress {
  /** The agent whose machine it is. */
  readonly agentId: number;
  readonly port: number;
}

const LABEL = /^m([1-9a-z][0-9a-z]{0,10})-([1-9]\d{0,4})$/;
const MAX_PORT = 65_535;

/** Whether `port` is one an app can listen on. */
function isPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= MAX_PORT;
}

/** An address's first label, `<machine>-<port>`. */
function formatAppLabel(at: AppAddress): string {
  return "m" + at.agentId.toString(36) + "-" + String(at.port);
}

/** What a label names; undefined when it's no address of a port. */
function parseAppLabel(label: string): AppAddress | undefined {
  const match = LABEL.exec(label);
  if (match === null) return undefined;
  const agentId = Number.parseInt(match[1] ?? "", 36);
  const port = Number(match[2]);
  return Number.isSafeInteger(agentId) && isPort(port)
    ? { agentId, port }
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

export type { AppAddress };
export {
  appOrigin,
  appPath,
  formatAppLabel,
  isLocalApps,
  isPort,
  parseAppHost,
  parseAppLabel,
};
