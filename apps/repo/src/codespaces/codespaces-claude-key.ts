// Whether Anthropic takes a Claude API key, asked once as it's saved (codespaces-ops.ts putSecret), so a
// mistyped or withdrawn key is known there and not when an agent first can't run. GET /v1/models costs nothing.
//
// - Only Anthropic's refusal of the key (401) stops a save. When Anthropic is away, slow, or answers anything
//   else, that says nothing about the key, and it's saved.
// - Asked only of a key that may make this call: kept for it, or in machines and in the form of Anthropic's keys.
//   A gateway's key kept under the same name is never sent to Anthropic, and one limited to messages isn't sent
//   here: the first message an agent sends finds a bad one.
// - CLAUDE_API names a stand-in on a test instance, which is sent made-up keys only, as the engine's is
//   (apps/engine/src/agent-githost.ts maySend).
import { HttpError } from "@githost/lib/http-error";
import type * as KeyPlace from "@githost/lib/key-place";
import { mayCallClaude } from "@githost/lib/secret-names";
import type { Env } from "../cloudflare.ts";

const API_KEY_NAME = "ANTHROPIC_API_KEY";
const ANTHROPIC = "https://api.anthropic.com";
/** A key nobody could take for a real one. */
const MADE_UP = /^sk-ant-stand-in-/;
/** How long a save waits for Anthropic. */
const WAIT_MS = 5_000;
/** The most of Anthropic's words a person is shown. */
const MAX_WORDS = 300;

/** Whether a secret of this name, value and place is a key Anthropic may be asked about. */
function isForAnthropic(
  name: string,
  key: string,
  place: KeyPlace.Place | null,
): boolean {
  if (name !== API_KEY_NAME) return false;
  return place === null
    ? key.startsWith("sk-ant-")
    : mayCallClaude(place, "GET", "/v1/models");
}

const refused = (message: string): HttpError =>
  new HttpError({ status: 422, type: "key-refused", message });

/** What Anthropic said in its error's body, without the key should it ever repeat it. */
async function wordsOf(response: Response, key: string): Promise<string> {
  const body: unknown = await response.json().catch(() => undefined);
  const error: unknown = Reflect.get(Object(body), "error");
  const message: unknown = Reflect.get(Object(error), "message");
  return typeof message === "string" && message !== ""
    ? message.replaceAll(key, "…").slice(0, MAX_WORDS)
    : "it isn't a valid key";
}

/** Throws 422 `key-refused`, in Anthropic's words, when Anthropic refuses this key. One subrequest at most. */
async function requireTaken(
  env: Pick<Env, "CLAUDE_API">,
  name: string,
  value: string,
  place: KeyPlace.Place | null,
): Promise<void> {
  // A value pasted with a trailing newline is the same key, as the engine reads it.
  const key = value.trim();
  if (!isForAnthropic(name, key, place)) return;
  // No header can carry anything else, so no request with it would arrive.
  if (!/^[\x21-\x7e]+$/.test(key))
    throw refused(
      "That isn't a Claude API key: a key is letters, digits and dashes, with no spaces",
    );
  if (env.CLAUDE_API !== ANTHROPIC && !MADE_UP.test(key)) return;
  let words: string;
  try {
    const response = await fetch(env.CLAUDE_API + "/v1/models?limit=1", {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      redirect: "manual",
      signal: AbortSignal.timeout(WAIT_MS),
    });
    if (response.status !== 401) {
      await response.body?.cancel();
      return;
    }
    words = await wordsOf(response, key);
  } catch (e) {
    console.warn(
      JSON.stringify({
        event: "claude-key-unasked",
        message: e instanceof Error ? e.name : "unknown",
      }),
    );
    return;
  }
  throw refused("Anthropic refused this key: " + words);
}

export { requireTaken };
