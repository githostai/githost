// A port grant (program#474): auth's word, for a minute, that one person may see one port of one
// machine now. The ports Worker asks for it at the machine's Account (an agent's, or the person whose
// codespace it is) and presents it at the machine's ContainerDomain with every request of a page, so a
// page of hundreds of requests asks the accounts once a minute, and someone who may no longer open the
// machine stops seeing it within that minute.
//
// `ghp1.<payload>.<signature>`: base64url JSON `{v, a | c, r, b, p, e, k}`, signed with auth's SERVICE_KEYS
// key over a context of its own, so no claims seal or tunnel token verifies as one, nor one as those.
import type { AppMachine } from "./app-address.ts";
import { isCodespaceName } from "./app-address.ts";
import { b64url, unb64url } from "./bytes.ts";
import type { Key } from "./claims.ts";

/** What a grant says: the machine, as its address names it, and who may look. */
type PortGrant = AppMachine & {
  /** The machine's runner: its ContainerDomain's name. */
  readonly runnerId: string;
  /** The person looking. */
  readonly by: number;
  readonly port: number;
  readonly exp: number;
};

const PORT_GRANT_MS = 60_000;
/** Clock skew allowed between the two Workers. */
const SKEW_MS = 5_000;
const PREFIX = "ghp1.";
const CONTEXT = "githost port grant v1\n";
const MAX_GRANT = 640;
const encoder = new TextEncoder();

/** A grant, signed now with auth's service key. */
async function signPortGrant(
  key: { readonly kid: string; readonly key: Key },
  grant: AppMachine & {
    readonly runnerId: string;
    readonly by: number;
    readonly port: number;
  },
  now: number,
): Promise<{ readonly grant: string; readonly exp: number }> {
  const exp = now + PORT_GRANT_MS;
  const payload = b64url(
    encoder.encode(
      JSON.stringify({
        v: 1,
        ...("agentId" in grant ? { a: grant.agentId } : { c: grant.codespace }),
        r: grant.runnerId,
        b: grant.by,
        p: grant.port,
        e: exp,
        k: key.kid,
      }),
    ),
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "Ed25519" },
      key.key,
      encoder.encode(CONTEXT + payload),
    ),
  );
  return { grant: PREFIX + payload + "." + b64url(signature), exp };
}

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** A grant opened with auth's public service keys, by kid; undefined whatever is wrong with it. */
async function openPortGrant(
  keys: ReadonlyMap<string, Key>,
  text: string,
  now: number,
): Promise<PortGrant | undefined> {
  if (text.length > MAX_GRANT || !text.startsWith(PREFIX)) return undefined;
  const [payload, signature, ...more] = text.slice(PREFIX.length).split(".");
  if (payload === undefined || signature === undefined || more.length > 0)
    return undefined;
  const sig = unb64url(signature);
  const bytes = unb64url(payload);
  if (sig === undefined || bytes === undefined) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (typeof body !== "object" || body === null) return undefined;
  const { v, a, c, r, b, p, e, k } = body as Record<string, unknown>;
  const machine: AppMachine | undefined =
    isId(a) && c === undefined
      ? { agentId: a }
      : a === undefined && isCodespaceName(c)
        ? { codespace: c }
        : undefined;
  if (
    v !== 1 ||
    machine === undefined ||
    typeof r !== "string" ||
    !isId(b) ||
    !isId(p) ||
    typeof e !== "number" ||
    typeof k !== "string" ||
    e + SKEW_MS < now ||
    e > now + PORT_GRANT_MS + SKEW_MS
  )
    return undefined;
  const key = keys.get(k);
  if (key === undefined) return undefined;
  const ok = await crypto.subtle.verify(
    { name: "Ed25519" },
    key,
    sig,
    encoder.encode(CONTEXT + payload),
  );
  return ok ? { ...machine, runnerId: r, by: b, port: p, exp: e } : undefined;
}

export type { PortGrant };
export { openPortGrant, PORT_GRANT_MS, signPortGrant };
