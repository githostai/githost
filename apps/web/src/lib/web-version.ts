// Which githost answers, as an open page compares it (lib/newer.ts): the version's own id, since one commit can be
// deployed twice with different settings. The commit where there's no id, and undefined where there's neither.
import { codeVersionOf } from "@githost/lib/code-version";
import type { Env } from "../cloudflare";

export function webVersion(
  env: Pick<Env, "VERSION" | "GITHOST_COMMIT">,
): string | undefined {
  const { id, tag } = codeVersionOf(env.VERSION, env.GITHOST_COMMIT);
  return id ?? tag ?? undefined;
}
