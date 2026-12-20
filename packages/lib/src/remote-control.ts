// Whether an agent's Remote Control link is live, as its runner says it: the fact a person is told by,
// so a closed list of causes rather than anything the runner's log has in it. The runner's half is
// crates/githostd/src/harness.rs, whose test holds its causes to this list.

/**
 * Why a link isn't live. The first four are a link that was up; the rest, one that never came up.
 * `other` is a reason the runner didn't recognize.
 */
const LINK_CAUSES = [
  "disconnected",
  "signed-out",
  "other-account",
  "refused",
  "asked-consent",
  "refused-settings",
  "no-login",
  "not-a-subscription",
  "org-policy",
  "base-url",
  "nonessential-traffic",
  "unreachable",
  "did-not-start",
  "other",
] as const;

/** The latest time a Date holds. */
const LATEST = 8_640_000_000_000_000;

type RemoteControlCause = (typeof LINK_CAUSES)[number];

/** A link's state. `since` is when its runner saw it become so (ms, on that computer's clock). */
type RemoteControlLink =
  | { readonly live: true; readonly since: number }
  | {
      readonly live: false;
      readonly since: number;
      readonly cause: RemoteControlCause;
    };

/**
 * A link's state as a runner says it or a row keeps it; undefined for anything that isn't one
 * (dropped, never refused). A cause from a newer runner reads as `other`.
 */
function remoteControlLinkOf(v: unknown): RemoteControlLink | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const live: unknown = Reflect.get(v, "live");
  const since: unknown = Reflect.get(v, "since");
  if (
    typeof since !== "number" ||
    !Number.isSafeInteger(since) ||
    since <= 0 ||
    since > LATEST
  )
    return undefined;
  if (live === true) return { live, since };
  if (live !== false) return undefined;
  const cause: unknown = Reflect.get(v, "cause");
  return {
    live,
    since,
    cause: LINK_CAUSES.find((c) => c === cause) ?? "other",
  };
}

export type { RemoteControlCause, RemoteControlLink };
export { LINK_CAUSES, remoteControlLinkOf };
