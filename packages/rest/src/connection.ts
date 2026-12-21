// gh's `connection` for a codespace (program#394), an agent's or a person's own: where its Dev Tunnels
// management API and relay are, and the tokens its Account minted for the reader.
import type * as Session from "@githost/auth/session";

/**
 * How gh reaches a codespace (`?internal=true`: `gh codespace ssh`, `cp`, `ports`), GitHub's
 * `connection.tunnelProperties`: the Dev Tunnels management API on this instance's own origin, its
 * tunnel named as the codespace is, and the two tokens its Account minted for the reader. gh's SDK puts
 * the cluster in front of the host unless the host already starts with it, so the cluster is the host's
 * first label and the calls stay on this origin (runner-tunnel tried it with gh 2.108).
 */
export interface CodespaceConnection {
  readonly tunnelProperties: {
    readonly connectAccessToken: string;
    readonly managePortsAccessToken: string;
    readonly serviceUri: string;
    readonly tunnelId: string;
    readonly clusterId: string;
    readonly domain: string;
  };
}

/** The cluster and domain gh's SDK takes for this origin: its host's first label, and its host. */
export function tunnelClusterOf(origin: string): {
  readonly clusterId: string;
  readonly domain: string;
} {
  const url = new URL(origin);
  return { clusterId: url.hostname.split(".")[0] ?? "", domain: url.host };
}

/** gh's `connection` for codespace `name`, from the tokens its Account minted for the reader. */
export function connectionOf(
  origin: string,
  name: string,
  tunnel: Session.CodespaceTunnel,
): CodespaceConnection {
  return {
    tunnelProperties: {
      connectAccessToken: tunnel.connect,
      managePortsAccessToken: tunnel.ports,
      serviceUri: new URL("/", origin).href,
      tunnelId: name,
      ...tunnelClusterOf(origin),
    },
  };
}
