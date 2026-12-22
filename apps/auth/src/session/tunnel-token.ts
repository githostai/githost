// A codespace's tunnel tokens (program#394: `gh codespace ssh` and `cp`), as gh carries them in
// `connection.tunnelProperties` and sends them back as `Authorization: Tunnel <token>`:
// - `connect` (connectAccessToken): accepted only where the relay socket to the agent's machine opens;
// - `ports` (managePortsAccessToken): accepted only by the Dev Tunnels management routes for that tunnel
//   (`GET /tunnels/{id}` and its ports; gh's GetTunnel reads with this one, as the SDK's scope order picks it).
//
// Minted at the Account that holds the codespace, in an answer to one who may open it, and never stored:
// an agent's, for one who passed requireMachineOpener, or a person's own (program#474), for its person.
// Each binds one person (`b`), who must pass its rule again wherever it's used, and the Account (`a`),
// whose codespace must be the tunnel the path names; for a person's own codespace, also that codespace's
// id (`c`), absent from an agent's, so neither kind opens the other. And it names the credential it was asked
// with (`o`), a token's id at that person's Account, which must still stand wherever it's used. It lives TUNNEL_TOKEN_MS. It's no claims seal: those
// live a minute and name no person beside whom they act for; nor a credential anywhere else, since only
// the two checks above open it, each for its own purpose (#394).
//
// `ght1.<payload>.<signature>`: the payload base64url JSON `{v, p, a, c?, b, o, e, k}`, the signature auth's
// SERVICE_KEYS Ed25519 key's over TUNNEL_CONTEXT and the payload text, so no seal of another kind
// verifies as one, nor one of these as a seal. Verified against the ring's entry its `k` names, so a
// rotation's older key still opens what it signed until it's dropped.
import { b64url, unb64url } from "@githost/lib/bytes";
import { importSigningKey, readPrivateRing } from "@githost/lib/claims-sign";

/** What a tunnel token is for. */
type TunnelPurpose = "connect" | "ports";

/** How long one lives: a connect re-reads the codespace, and so gets a fresh one, each time. */
const TUNNEL_TOKEN_MS = 2 * 60_000;
/** Clock skew allowed on its expiry. */
const SKEW_MS = 30_000;
const PREFIX = "ght1.";
/** What the signature is over, ahead of the payload: no other signed thing starts so. */
const TUNNEL_CONTEXT = "githost tunnel token v1\n";
/** Longest a token may be: a payload of a few ids, and a signature. */
const MAX_TOKEN = 512;

/** What a token says, opened. */
interface TunnelToken {
  readonly purpose: TunnelPurpose;
  /** The Account that holds the codespace: an agent's, or the person's whose own it is. */
  readonly accountId: number;
  /** A person's own codespace's id; undefined for an agent's machine. */
  readonly codespace: string | undefined;
  readonly by: number;
  /** The id of the credential of theirs it was asked with, at their Account. */
  readonly openedWith: string;
  readonly exp: number;
}

const encoder = new TextEncoder();

/** A token for `purpose` on the codespace `t` names, for person `by`, signed now. */
async function mintTunnelToken(
  keys: string,
  t: Omit<TunnelToken, "exp">,
  now: number,
): Promise<{ readonly token: string; readonly exp: number }> {
  const key = await importSigningKey(keys, { iss: "auth", ring: "service" });
  const exp = now + TUNNEL_TOKEN_MS;
  const payload = b64url(
    encoder.encode(
      JSON.stringify({
        v: 1,
        p: t.purpose,
        a: t.accountId,
        ...(t.codespace === undefined ? {} : { c: t.codespace }),
        b: t.by,
        o: t.openedWith,
        e: exp,
        k: key.kid,
      }),
    ),
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "Ed25519" },
      key.key,
      encoder.encode(TUNNEL_CONTEXT + payload),
    ),
  );
  return { token: PREFIX + payload + "." + b64url(signature), exp };
}

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/**
 * The Account a token says holds its codespace, unverified: only where to ask, since that Account
 * verifies it (verifyTunnelToken) before anything is done. Undefined for anything that can't be one.
 */
function tunnelAccountOf(token: string): number | undefined {
  const body = payloadOf(token);
  const a = body === undefined ? undefined : body["a"];
  return isId(a) ? a : undefined;
}

/** A token's payload, parsed but unverified; undefined for anything that can't be one. */
function payloadOf(token: string): Record<string, unknown> | undefined {
  if (token.length > MAX_TOKEN || !token.startsWith(PREFIX)) return undefined;
  const [payload] = token.slice(PREFIX.length).split(".");
  const text = unb64url(payload ?? "");
  if (text === undefined) return undefined;
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(text));
    return typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `token` opened, if it's one auth signed, for `want.purpose` on `want.accountId`'s codespace, and on
 * `want.codespace` exactly (a person's own codespace's id; undefined for an agent's machine, whose token
 * carries none), unexpired at `now`:
 * else undefined, whatever is wrong with it (a caller answers 401 or 404, never why). Pure: no calls.
 */
async function verifyTunnelToken(
  keys: string,
  token: string,
  want: {
    readonly purpose: TunnelPurpose;
    readonly accountId: number;
    readonly codespace: string | undefined;
  },
  now: number,
): Promise<TunnelToken | undefined> {
  const body = payloadOf(token);
  const [payload, signature, ...more] = token.slice(PREFIX.length).split(".");
  if (
    body === undefined ||
    payload === undefined ||
    signature === undefined ||
    more.length > 0
  )
    return undefined;
  const sig = unb64url(signature);
  if (sig === undefined) return undefined;
  const { v, p, a, c, b, o, e, k } = body;
  if (
    v !== 1 ||
    p !== want.purpose ||
    a !== want.accountId ||
    c !== want.codespace ||
    !isId(a) ||
    !isId(b) ||
    typeof o !== "string" ||
    o === "" ||
    typeof e !== "number" ||
    typeof k !== "string" ||
    e + SKEW_MS < now ||
    e > now + TUNNEL_TOKEN_MS + SKEW_MS
  )
    return undefined;
  const entry = readPrivateRing("SERVICE_KEYS", keys).find((x) => x.kid === k);
  if (entry === undefined) return undefined;
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: entry.x },
    { name: "Ed25519" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify(
    { name: "Ed25519" },
    publicKey,
    sig,
    encoder.encode(TUNNEL_CONTEXT + payload),
  );
  return ok
    ? {
        purpose: want.purpose,
        accountId: a,
        codespace: want.codespace,
        by: b,
        openedWith: o,
        exp: e,
      }
    : undefined;
}

export type { TunnelPurpose, TunnelToken };
export { TUNNEL_TOKEN_MS, mintTunnelToken, tunnelAccountOf, verifyTunnelToken };
