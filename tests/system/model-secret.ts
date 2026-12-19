// What a walk's agents run on in githost's containers: their person's Codespaces secret ANTHROPIC_API_KEY, a made-up
// key that scripts/claude-key-stand-in.ts takes, sealed to the person's public key as gh seals it.
import { sealValue } from "../../apps/repo/src/ci/secret-seal.ts";

const SECRETS = "/user/codespaces/secrets";

/** Keep it for every agent of the person's. `rest` calls their /api/v3, signed in as them, and throws on a refusal. */
export async function keepModelSecret(
  rest: (
    method: "GET" | "PUT",
    path: string,
    body?: unknown,
  ) => Promise<unknown>,
): Promise<void> {
  const key = Object(await rest("GET", SECRETS + "/public-key"));
  const value = "sk-ant-stand-in-" + "w".repeat(40);
  const encrypted = sealValue(value, String(Reflect.get(key, "key")));
  if (encrypted === undefined) throw new Error(SECRETS + ": no public key");
  await rest("PUT", SECRETS + "/ANTHROPIC_API_KEY", {
    encrypted_value: encrypted,
    key_id: Reflect.get(key, "key_id"),
    agents: "all",
  });
}
